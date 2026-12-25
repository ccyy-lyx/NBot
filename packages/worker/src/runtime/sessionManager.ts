/**
 * 会话生命周期管理（packages/worker）
 * 职责：nbotSessionId -> AgentSession 映射、单活动轮次、挂起审批/提问保活、
 * 真正空闲 30 分钟后回收运行时进程，并在断线/停机时安全收尾。
 */
import type { TurnInput, AgentEvent, AgentRuntime, AgentSession, QuestionAnswerInput, ApprovalDecisionInput, SessionOptions } from './types.js';
import { RuntimeError } from './types.js';

export interface SessionManagerOptions {
  /** 真正空闲回收阈值；默认 30 分钟 */
  idleTimeoutMs?: number;
  /** 测试注入时钟 */
  now?: () => number;
  onIdleClose?: (nbotSessionId: string) => void;
}

interface SessionEntry {
  nbotSessionId: string;
  runtime: AgentRuntime;
  session: AgentSession;
  /** 打开/续接时的设置快照；用于判断下一条消息前是否需要应用新模型/档位 */
  options: SessionOptions;
  lastActivityAt: number;
  activeTurn: boolean;
  pendingApprovals: Set<string>;
  pendingQuestions: Set<string>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/** 模型级档位排序后比较，避免数组顺序造成误判 */
function normalizeModelOptions(
  selections: SessionOptions['modelOptions']
): string {
  return JSON.stringify(
    [...(selections ?? [])].sort((a, b) => a.id.localeCompare(b.id))
  );
}

/** 只比较会影响原生会话行为的字段；权限变化必须重建受限运行时 */
function sameSessionOptions(a: SessionOptions, b: SessionOptions): boolean {
  return (
    a.cwd === b.cwd &&
    a.permissionMode === b.permissionMode &&
    a.workflowBundleDir === b.workflowBundleDir &&
    (a.model ?? null) === (b.model ?? null) &&
    (a.reasoningEffort ?? null) === (b.reasoningEffort ?? null) &&
    normalizeModelOptions(a.modelOptions) === normalizeModelOptions(b.modelOptions)
  );
}

async function closeQuietly(session: AgentSession): Promise<void> {
  try {
    await session.close();
  } catch {
    // 回收失败不阻塞其他会话
  }
}

export class SessionManager {
  private readonly entries = new Map<string, SessionEntry>();
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private readonly onIdleClose?: (nbotSessionId: string) => void;
  private closed = false;

  constructor(options: SessionManagerOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.now = options.now ?? (() => Date.now());
    this.onIdleClose = options.onIdleClose;
  }

  public get(nbotSessionId: string): AgentSession | null {
    return this.entries.get(nbotSessionId)?.session ?? null;
  }

  public getRuntime(nbotSessionId: string): AgentRuntime | null {
    return this.entries.get(nbotSessionId)?.runtime ?? null;
  }

  public size(): number {
    return this.entries.size;
  }

  /** 打开新原生会话；同 NBot 会话已有旧实例时先安全关闭 */
  public async open(
    runtime: AgentRuntime,
    options: SessionOptions
  ): Promise<AgentSession> {
    this.assertNotClosed();
    await this.close(options.nbotSessionId);
    const session = await runtime.openSession(options);
    this.register(runtime, session, options.nbotSessionId, options);
    return session;
  }

  /** 按原生引用续接；失败显式上抛，绝不静默新建 */
  public async resume(
    runtime: AgentRuntime,
    ref: string,
    options: SessionOptions
  ): Promise<AgentSession> {
    this.assertNotClosed();
    if (!ref.trim()) {
      throw new RuntimeError(
        'SESSION_REF_REQUIRED',
        '缺少原生会话引用，无法续接；请新建会话或确认是否改用摘要交接'
      );
    }
    await this.close(options.nbotSessionId);
    const session = await runtime.resumeSession(ref, options);
    this.register(runtime, session, options.nbotSessionId, options);
    return session;
  }

  /**
   * 判断下一次 ensure 是否必须续接一个不透明的外部会话。
   * 有排除要求的任务必须在接触外部助手前确认不会走该路径，否则先阻断。
   */
  public wouldUseOpaqueResume(
    nbotSessionId: string,
    runtime: AgentRuntime,
    options: SessionOptions,
    resumeRef?: string | null
  ): boolean {
    const existing = this.entries.get(nbotSessionId);
    if (existing && existing.runtime.id !== runtime.id) return false;
    if (existing && existing.session.runtimeKind === runtime.runtimeKind) {
      if (!existing.activeTurn && !sameSessionOptions(existing.options, options)) {
        const ref = existing.session.externalRef?.trim() || resumeRef?.trim();
        return Boolean(ref);
      }
      return false;
    }
    return Boolean(resumeRef && resumeRef.trim());
  }

  /**
   * 复用同一原生会话；不存在时按 resumeRef 续接或新建。
   * 模型/档位有变化时先尝试原地切，失败再续接，最后才新建（rebuilt=true 供 UI 提示）。
   */
  public async ensure(
    runtime: AgentRuntime,
    options: SessionOptions,
    resumeRef?: string | null
  ): Promise<{ session: AgentSession; rebuilt: boolean }> {
    const existing = this.entries.get(options.nbotSessionId);
    // 跨 Agent 切换时绝不复用旧助手会话：同 runtimeKind（如 Claude/agy/dsh 都是 acp）
    // 不代表同一个 Agent，必须关闭旧会话后按新 Agent 新建。
    if (existing && existing.runtime.id !== runtime.id) {
      await this.close(options.nbotSessionId);
      return { session: await this.open(runtime, options), rebuilt: false };
    }
    if (existing && existing.session.runtimeKind === runtime.runtimeKind) {
      if (!existing.activeTurn && !sameSessionOptions(existing.options, options)) {
        const applied = await this.applyOptions(existing, options);
        return { session: applied.session, rebuilt: applied.rebuilt };
      }
      this.touch(existing);
      return { session: existing.session, rebuilt: false };
    }
    if (resumeRef && resumeRef.trim()) {
      // 续接失败时显式提示，由上层决定摘要交接，不静默新建
      return { session: await this.resume(runtime, resumeRef, options), rebuilt: false };
    }
    return { session: await this.open(runtime, options), rebuilt: false };
  }

  /**
   * 会话内应用新模型/档位：优先调用运行时 setOptions；
   * 不支持或换工作目录时关闭并按原生引用续接，续接失败才新建。
   */
  private async applyOptions(
    entry: SessionEntry,
    options: SessionOptions
  ): Promise<{ session: AgentSession; rebuilt: boolean }> {
    const cwdChanged = entry.options.cwd !== options.cwd;
    const permissionChanged = entry.options.permissionMode !== options.permissionMode;
    // 工作流挂载绑定原生会话。关闭、排除或更新工作流时必须撤下旧目录。
    const workflowChanged = entry.options.workflowBundleDir !== options.workflowBundleDir;
    if (!cwdChanged && !permissionChanged && !workflowChanged && entry.session.setOptions) {
      try {
        await entry.session.setOptions({
          model: options.model ?? null,
          reasoningEffort: options.reasoningEffort ?? null,
          modelOptions: options.modelOptions ?? [],
        });
        entry.options = options;
        this.touch(entry);
        return { session: entry.session, rebuilt: false };
      } catch (error) {
        // 只有明确“不支持原地切”才降级；其他错误保持可见，避免静默吞掉
        if (!(error instanceof RuntimeError) || error.code !== 'OPTIONS_UNSUPPORTED') {
          throw error;
        }
      }
    }

    const ref = entry.session.externalRef;
    const runtime = entry.runtime;
    const nbotSessionId = entry.nbotSessionId;
    await this.close(nbotSessionId);
    if (ref && ref.trim()) {
      try {
        const session = await this.resume(runtime, ref, options);
        return { session, rebuilt: false };
      } catch {
        // 续接失败才新建；保留 NBot 消息由上层负责
      }
    }
    const session = await this.open(runtime, options);
    return { session, rebuilt: true };
  }

  /** 执行一轮；同一会话只允许一个活动轮次 */
  public async *runTurn(
    nbotSessionId: string,
    input: TurnInput
  ): AsyncIterable<AgentEvent> {
    this.assertNotClosed();
    const entry = this.entries.get(nbotSessionId);
    if (!entry) {
      throw new RuntimeError('SESSION_NOT_FOUND', '会话运行时不存在，请重新派活');
    }
    if (entry.activeTurn) {
      throw new RuntimeError('SESSION_BUSY', '该会话已有任务在运行，请先停止或等待完成');
    }
    entry.activeTurn = true;
    this.clearIdleTimer(entry);
    try {
      for await (const ev of entry.session.send(input)) {
        entry.lastActivityAt = this.now();
        yield ev;
      }
    } finally {
      entry.activeTurn = false;
      this.touch(entry);
    }
  }

  public async respondApproval(
    nbotSessionId: string,
    reqId: string,
    decision: ApprovalDecisionInput
  ): Promise<void> {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) {
      throw new RuntimeError('SESSION_NOT_FOUND', '审批对应的会话运行时已失效');
    }
    entry.pendingApprovals.delete(reqId);
    await entry.session.respondApproval(reqId, decision);
    this.touch(entry);
  }

  public markApprovalPending(nbotSessionId: string, reqId: string): void {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) return;
    entry.pendingApprovals.add(reqId);
    this.clearIdleTimer(entry);
  }

  /** 审批已由外部通道解除时清理挂起标记，允许进入空闲回收 */
  public clearApprovalPending(nbotSessionId: string, reqId: string): void {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) return;
    entry.pendingApprovals.delete(reqId);
    this.touch(entry);
  }

  public async respondQuestion(
    nbotSessionId: string,
    reqId: string,
    answer: QuestionAnswerInput
  ): Promise<void> {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) {
      throw new RuntimeError('SESSION_NOT_FOUND', '提问对应的会话运行时已失效');
    }
    if (!entry.session.respondQuestion) {
      throw new RuntimeError('QUESTION_UNSUPPORTED', '该通道不支持结构化提问');
    }
    entry.pendingQuestions.delete(reqId);
    await entry.session.respondQuestion(reqId, answer);
    this.touch(entry);
  }

  public markQuestionPending(nbotSessionId: string, reqId: string): void {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) return;
    entry.pendingQuestions.add(reqId);
    this.clearIdleTimer(entry);
  }

  /** 提问已由外部通道解除时清理挂起标记 */
  public clearQuestionPending(nbotSessionId: string, reqId: string): void {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) return;
    entry.pendingQuestions.delete(reqId);
    this.touch(entry);
  }

  public async cancel(nbotSessionId: string): Promise<void> {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) return;
    try {
      await entry.session.cancel();
    } finally {
      entry.pendingApprovals.clear();
      entry.pendingQuestions.clear();
      this.touch(entry);
    }
  }

  public async close(nbotSessionId: string, confirmClosed = false): Promise<void> {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) return;
    this.entries.delete(nbotSessionId);
    this.clearIdleTimer(entry);
    if (confirmClosed) await entry.session.close();
    else await closeQuietly(entry.session);
  }

  /** 断线/停机：关闭全部运行时并清理挂起请求 */
  public async closeAll(reason: string): Promise<void> {
    this.closed = true;
    await this.teardownAll(reason);
  }

  /**
   * M2/S10：执行许可关闭/到期时立即中断全部在途会话与挂起请求，但**不**永久关闭管理器：
   * 同一进程后续拿到新许可仍可重新打开会话，且旧会话实例绝不残留复用。
   */
  public async interruptAll(reason: string): Promise<void> {
    await this.teardownAll(reason);
  }

  /** M2/S10：当前仍登记在管理器中的会话标识（供执行门关闭与诊断核对）。 */
  public activeSessionIds(): string[] {
    return [...this.entries.keys()];
  }

  private async teardownAll(reason: string): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(
      all.map(async (entry) => {
        this.clearIdleTimer(entry);
        try {
          await entry.session.cancel();
        } catch {
          // 忽略取消失败，继续关闭
        }
        await closeQuietly(entry.session);
      })
    );
    void reason;
  }

  /**
   * 瞬时断线重连后恢复可用：只复位「永久关闭」标记，不改其它生命周期语义。
   * 永久停机不调用本方法，仍保持关闭。
   */
  public reopen(): void {
    this.closed = false;
  }

  /** 立即触发到期的空闲回收（测试用；生产由定时器驱动） */
  public async sweepIdle(): Promise<string[]> {
    const now = this.now();
    const closedIds: string[] = [];
    for (const entry of [...this.entries.values()]) {
      if (
        !entry.activeTurn &&
        entry.pendingApprovals.size === 0 &&
        entry.pendingQuestions.size === 0 &&
        now - entry.lastActivityAt >= this.idleTimeoutMs
      ) {
        closedIds.push(entry.nbotSessionId);
        await this.close(entry.nbotSessionId);
        this.onIdleClose?.(entry.nbotSessionId);
      }
    }
    return closedIds;
  }

  /** 会话是否仍在活动（轮次或挂起请求），供健康检查/回收判断 */
  public hasActiveWork(nbotSessionId: string): boolean {
    const entry = this.entries.get(nbotSessionId);
    if (!entry) return false;
    return (
      entry.activeTurn ||
      entry.pendingApprovals.size > 0 ||
      entry.pendingQuestions.size > 0
    );
  }

  private register(
    runtime: AgentRuntime,
    session: AgentSession,
    nbotSessionId: string,
    options: SessionOptions
  ): void {
    const entry: SessionEntry = {
      nbotSessionId,
      runtime,
      session,
      options,
      lastActivityAt: this.now(),
      activeTurn: false,
      pendingApprovals: new Set(),
      pendingQuestions: new Set(),
      idleTimer: null,
    };
    this.entries.set(nbotSessionId, entry);
    this.touch(entry);
  }

  private touch(entry: SessionEntry): void {
    // closeAll 后旧轮次收尾仍可能持有已作废的 entry；只有当前 map 中的实例
    // 才允许重挂空闲定时器，避免误关同 ID 的重连后新会话。
    if (this.entries.get(entry.nbotSessionId) !== entry) return;
    entry.lastActivityAt = this.now();
    this.clearIdleTimer(entry);
    if (
      this.closed ||
      entry.activeTurn ||
      entry.pendingApprovals.size > 0 ||
      entry.pendingQuestions.size > 0
    ) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (this.entries.get(entry.nbotSessionId) !== entry) return;
      if (
        entry.activeTurn ||
        entry.pendingApprovals.size > 0 ||
        entry.pendingQuestions.size > 0
      ) {
        this.touch(entry);
        return;
      }
      void this.close(entry.nbotSessionId).then(() => {
        this.onIdleClose?.(entry.nbotSessionId);
      });
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: SessionEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new RuntimeError('SESSION_MANAGER_CLOSED', '本地 Worker 已断开，运行时不可用');
    }
  }
}
