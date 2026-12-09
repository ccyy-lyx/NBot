/**
 * 主力电脑反向长连客户端（packages/worker）
 * 职责：主动向外连接云端 Hub（/ws/worker，零公网端口暴露）、15s 定时心跳上报 7 助手实时探测状态、
 * 守住目录白名单（PathGuard）、并发运行同目录多会话、内存中零污染包装 coding_flow 指令、
 * 处理工作流校验刷新与安全接入，并在断线或停机时秒级中止全部在途任务与挂起审批。
 */
import os from 'node:os';
import WebSocket from 'ws';
import type {
  ApprovalDecision,
  CodeAgentId,
  CodeAgentStatusDto,
  CodePermissionMode,
  WorkflowSkillId,
} from '@nbot/shared';
import {
  createAdapterRegistry,
  detectAllAgents,
  type CodingAgentAdapter,
  type SensitiveOpHandler,
} from './adapters/index.js';
import { ApprovalGate } from './approvalGate.js';
import { PathGuard } from './pathGuard.js';
import {
  buildWorkflowWrappedPrompt,
  injectWorkflowSafely,
  resolveBuiltinCodingFlowDir,
  validateAndLoadWorkflowBundle,
  type LoadedWorkflowBundle,
} from './workflowEngine.js';

export interface WorkerClientOptions {
  hubWsUrl: string;
  workerToken: string;
  nodeKey: string;
  authorizedDirs: string[];
  codingFlowSourcePath?: string;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
  /** 可选自定义 7 助手适配器覆写（供自动化集成测试注入 Mock ACP） */
  adapterOverrides?: Partial<Record<CodeAgentId, CodingAgentAdapter>>;
  /** 可选敏感操作审批网关处理器（S10 接入 ApprovalGate） */
  requestApproval?: SensitiveOpHandler;
  /** 可选：收到 Hub 审批决议时的回调（S10 接入 ApprovalGate.resolve） */
  onApprovalDecision?: (payload: {
    sessionId: string;
    workerReqId: string;
    decision: ApprovalDecision;
  }) => void;
  /** 可选：断线或停机时立即清理所有挂起审批回调（S10 接入 ApprovalGate.rejectAllOnDisconnect） */
  onDisconnectCleanup?: () => void;
}

interface HubIncomingMessage {
  type: string;
  reqId?: string;
  method?: string;
  params?: Record<string, unknown>;
  payload?: Record<string, unknown>;
}

export class WorkerClient {
  public readonly pathGuard: PathGuard;
  public readonly approvalGate: ApprovalGate;
  private readonly options: WorkerClientOptions;
  private readonly adapters: Record<CodeAgentId, CodingAgentAdapter>;
  private bundle: LoadedWorkflowBundle;
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private connected = false;
  private readonly activeTurns = new Map<string, AbortController>();
  private lastAgentsStatus: Record<CodeAgentId, CodeAgentStatusDto> | null = null;
  private readonly sessionProjects = new Map<string, string>();
  private readonly sessionPermissionModes = new Map<string, CodePermissionMode>();
  private readonly rulesByProject = new Map<string, Set<string>>();

  constructor(options: WorkerClientOptions) {
    this.options = options;
    this.pathGuard = new PathGuard(options.authorizedDirs);
    this.approvalGate = new ApprovalGate({
      pathGuard: this.pathGuard,
      onEmitRequest: (payload) =>
        this.sendRaw({ type: 'code.approval.requested', payload }),
    });
    this.adapters = createAdapterRegistry(options.adapterOverrides);

    const builtinDir = resolveBuiltinCodingFlowDir();
    const initialLoad = validateAndLoadWorkflowBundle(builtinDir);
    if (!initialLoad.ok) {
      throw new Error(`内置 coding_flow 副本加载失败：${initialLoad.reason}`);
    }
    this.bundle = initialLoad.bundle;
  }

  public isConnected(): boolean {
    return this.connected;
  }

  /** M9：把会话权限模式与当前工作区规则快照同步进本地审批网关 */
  private refreshSessionPolicy(sessionId: string): void {
    const projectId = this.sessionProjects.get(sessionId);
    const permissionMode =
      this.sessionPermissionModes.get(sessionId) ?? 'approval';
    const ruleMatchKeys = projectId
      ? this.rulesByProject.get(projectId) ?? new Set<string>()
      : new Set<string>();
    this.approvalGate.setSessionPolicy(sessionId, {
      permissionMode,
      ruleMatchKeys,
    });
  }

  public getBundle(): LoadedWorkflowBundle {
    return this.bundle;
  }

  public updateAuthorizedDirs(dirs: string[]): void {
    this.pathGuard.setAuthorizedDirs(dirs);
  }

  /** 启动反向长连并在首次连接鉴权成功后 resolve */
  public async start(): Promise<void> {
    this.stopped = false;
    this.lastAgentsStatus = await detectAllAgents(this.adapters);
    await this.connectOnce(true);
  }

  /** 优雅停机：立即中止全部在途任务、拒绝全部挂起审批并断开连接 */
  public async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.abortAllActiveTurns();
    this.approvalGate.rejectAllOnDisconnect();
    this.options.onDisconnectCleanup?.();

    const socket = this.ws;
    this.ws = null;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
        socket.close(1000, 'worker shutdown');
        setTimeout(() => resolve(), 300);
      });
    }
  }

  /** 仅供测试模拟底层网络意外断开（不经 stop() 触发 ws close 兜底） */
  public simulateUnexpectedDisconnectForTest(): void {
    const socket = this.ws;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.terminate();
    }
  }
  public sendRaw(msg: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private abortAllActiveTurns(): void {
    for (const controller of this.activeTurns.values()) {
      controller.abort();
    }
    this.activeTurns.clear();
  }

  private connectOnce(awaitFirstOpen: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.stopped) {
        resolve();
        return;
      }
      let settled = false;
      const ws = new WebSocket(this.options.hubWsUrl, {
        headers: {
          'x-worker-token': this.options.workerToken,
        },
      });
      this.ws = ws;

      ws.once('open', () => {
        this.connected = true;
        this.reconnectAttempt = 0;

        this.sendRaw({
          type: 'worker.hello',
          payload: {
            token: this.options.workerToken,
            nodeKey: this.options.nodeKey,
            hostname: os.hostname(),
            platform: process.platform,
            agents: this.lastAgentsStatus ?? {},
            authorizedDirs: this.pathGuard.getAuthorizedDirs(),
          },
        });

        this.startHeartbeat();
        if (awaitFirstOpen && !settled) {
          settled = true;
          resolve();
        }
      });

      ws.on('message', (data) => {
        try {
          const parsed = JSON.parse(String(data)) as HubIncomingMessage;
          void this.handleHubMessage(parsed);
        } catch {
          // 忽略非 JSON 帧
        }
      });

      ws.once('error', (err) => {
        if (awaitFirstOpen && !settled) {
          settled = true;
          reject(err);
        }
      });

      ws.once('close', () => {
        this.connected = false;
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        // 断线兜底红线：立即中止所有在途助手子进程并拒绝全部未放行本地审批 Promise
        this.abortAllActiveTurns();
        this.approvalGate.rejectAllOnDisconnect();
        this.options.onDisconnectCleanup?.();

        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    const interval = this.options.heartbeatIntervalMs ?? 15000;
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || !this.connected) return;
      void detectAllAgents(this.adapters).then((agents) => {
        this.lastAgentsStatus = agents;
        this.sendRaw({
          type: 'worker.heartbeat',
          payload: {
            nodeKey: this.options.nodeKey,
            agents,
          },
        });
      });
    }, interval);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const base = this.options.reconnectBaseDelayMs ?? 1000;
    const delay = Math.min(base * 2 ** this.reconnectAttempt, 30000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce(false).catch(() => undefined);
    }, delay);
  }

  private async handleHubMessage(msg: HubIncomingMessage): Promise<void> {
    if (msg.type === 'code.run_turn' && msg.payload) {
      await this.handleRunTurn(msg.payload);
      return;
    }

    if (msg.type === 'code.session_settings' && msg.payload) {
      const sessionId = String(msg.payload.sessionId ?? '');
      if (!sessionId) return;
      const projectId = String(msg.payload.projectId ?? '');
      if (projectId) this.sessionProjects.set(sessionId, projectId);
      const mode = msg.payload.permissionMode;
      if (mode === 'full' || mode === 'approval' || mode === 'readonly') {
        this.sessionPermissionModes.set(sessionId, mode);
      }
      this.refreshSessionPolicy(sessionId);
      return;
    }

    if (msg.type === 'code.rules.sync' && msg.payload) {
      const projectId = String(msg.payload.projectId ?? '');
      const rules = Array.isArray(msg.payload.rules)
        ? msg.payload.rules.filter((r): r is string => typeof r === 'string')
        : [];
      if (!projectId) return;
      this.rulesByProject.set(projectId, new Set(rules));
      for (const [sessionId, pid] of this.sessionProjects.entries()) {
        if (pid === projectId) this.refreshSessionPolicy(sessionId);
      }
      return;
    }

    if (msg.type === 'code.abort_session' && msg.payload) {
      const sessionId = String(msg.payload.sessionId ?? '');
      // 同步清理该会话的挂起审批与在途子进程，确保已中止任务绝无可能再被批准改盘
      this.approvalGate.rejectBySession(sessionId);
      this.approvalGate.clearSessionPolicy(sessionId);
      this.sessionProjects.delete(sessionId);
      this.sessionPermissionModes.delete(sessionId);
      const ctrl = this.activeTurns.get(sessionId);
      if (ctrl) {
        ctrl.abort();
        this.activeTurns.delete(sessionId);
      }
      return;
    }

    if (msg.type === 'code.approval_decision' && msg.payload) {
      const sessionId = String(msg.payload.sessionId ?? '');
      const workerReqId = String(msg.payload.workerReqId ?? '');
      const decision = msg.payload.decision as ApprovalDecision;
      this.approvalGate.resolveDecision(workerReqId, decision);
      this.options.onApprovalDecision?.({ sessionId, workerReqId, decision });
      if (decision === 'abort') {
        this.approvalGate.rejectBySession(sessionId);
        this.approvalGate.clearSessionPolicy(sessionId);
        this.sessionProjects.delete(sessionId);
        this.sessionPermissionModes.delete(sessionId);
        const ctrl = this.activeTurns.get(sessionId);
        ctrl?.abort();
        this.activeTurns.delete(sessionId);
      }
      return;
    }

    if (msg.type === 'rpc.request' && msg.reqId && msg.method) {
      await this.handleRpcRequest(msg.reqId, msg.method, msg.params ?? {});
    }
  }

  /** 执行单次 Code 会话派活（按 sessionId 独立运行，允许同目录多会话并行互不阻塞） */
  private async handleRunTurn(payload: Record<string, unknown>): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const agentId = payload.agentId as CodeAgentId;
    const cwd = String(payload.cwd ?? '');
    const userPrompt = String(payload.prompt ?? '');
    const workflowSkill = (payload.workflowSkill as WorkflowSkillId) ?? 'auto';
    const projectId = String(payload.projectId ?? '');
    if (projectId) this.sessionProjects.set(sessionId, projectId);
    const permissionMode = payload.permissionMode;
    if (
      permissionMode === 'full' ||
      permissionMode === 'approval' ||
      permissionMode === 'readonly'
    ) {
      this.sessionPermissionModes.set(sessionId, permissionMode);
    }
    this.refreshSessionPolicy(sessionId);

    // 若同 session 已有旧轮次或旧挂起审批，先彻底中止旧轮次；绝不锁同目录的其他 session
    this.approvalGate.rejectBySession(sessionId);
    const prev = this.activeTurns.get(sessionId);
    if (prev) {
      prev.abort();
    }
    const controller = new AbortController();
    this.activeTurns.set(sessionId, controller);

    try {
      const safeCwd = this.pathGuard.assertAuthorized(cwd);
      const adapter = this.adapters[agentId];
      if (!adapter) {
        throw new Error(`未知的外部代码助手标识：${agentId}`);
      }

      // 内存中包装 coding_flow 规范（红线 4：严禁向目标目录写入任何工作流文件）
      // M9 S4a：Agent 切换后的第一条消息先注入交接摘要，让新助手接上原任务上下文
      const handoffSummary =
        typeof payload.handoffSummary === 'string'
          ? payload.handoffSummary
          : '';
      const promptForAgent = handoffSummary
        ? `${handoffSummary}\n\n用户新消息：\n${userPrompt}`
        : userPrompt;
      const wrapped = buildWorkflowWrappedPrompt({
        cwd: safeCwd,
        userPrompt: promptForAgent,
        workflowSkill,
        bundle: this.bundle,
      });

      let accumulatedText = '';
      let emittedDone = false;

      const effectiveApprovalHandler: SensitiveOpHandler =
        this.options.requestApproval ??
        (async (op) => {
          const result = await this.approvalGate.requestAndApply({
            sessionId: op.sessionId,
            cwd: safeCwd,
            actionType: op.actionType,
            targetPath: op.targetPath,
            newContent: op.newContent,
            commandText: op.commandText,
            applyFileChangeOnApprove: op.applyFileChangeOnApprove,
          });
          return result.decision;
        });

      for await (const ev of adapter.runTurn({
        sessionId,
        cwd: safeCwd,
        prompt: wrapped.finalPrompt,
        rawUserPrompt: userPrompt,
        workflowSkill,
        signal: controller.signal,
        requestApproval: effectiveApprovalHandler,
      })) {
        if (controller.signal.aborted) break;
        if (ev.kind === 'text') {
          accumulatedText += ev.content;
        }
        if (ev.kind === 'done') {
          emittedDone = true;
          this.sendRaw({
            type: 'code.stream',
            payload: {
              sessionId,
              kind: 'done',
              content: ev.content || accumulatedText,
              externalSessionRef: ev.externalSessionRef,
            },
          });
        } else {
          this.sendRaw({
            type: 'code.stream',
            payload: {
              sessionId,
              kind: ev.kind,
              content: ev.content,
              targetPath: ev.targetPath,
              diffText: ev.diffText,
            },
          });
        }
      }

      if (!emittedDone && !controller.signal.aborted) {
        this.sendRaw({
          type: 'code.stream',
          payload: {
            sessionId,
            kind: 'done',
            content: accumulatedText,
          },
        });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        this.sendRaw({
          type: 'code.stream',
          payload: {
            sessionId,
            kind: 'error',
            content: err instanceof Error ? err.message : String(err),
          },
        });
      }
    } finally {
      if (this.activeTurns.get(sessionId) === controller) {
        this.activeTurns.delete(sessionId);
      }
    }
  }

  private async handleRpcRequest(
    reqId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<void> {
    try {
      if (method === 'workflow.refresh') {
        const sourcePath =
          typeof params.sourcePath === 'string' && params.sourcePath.trim()
            ? params.sourcePath.trim()
            : this.options.codingFlowSourcePath ?? resolveBuiltinCodingFlowDir();
        const result = validateAndLoadWorkflowBundle(sourcePath);
        if (!result.ok) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: result.reason,
            data: { missingFiles: result.missingFiles },
          });
          return;
        }
        // 全量必备文件核验通过后才原子切换内存副本
        this.bundle = result.bundle;
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: {
            sourcePath: result.bundle.sourcePath,
            bundleVersion: result.bundle.bundleVersion,
            skills: result.bundle.skills,
          },
        });
        return;
      }

      if (method === 'workflow.inject') {
        const targetDir = String(params.targetDir ?? '');
        const confirmed = params.confirmed === true;
        const injected = injectWorkflowSafely({
          targetDir,
          pathGuard: this.pathGuard,
          sourceDir: this.bundle.sourcePath,
          confirmed,
        });
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: injected,
        });
        return;
      }

      if (method === 'projects.add_dir') {
        const absPath = String(params.absPath ?? '');
        if (absPath.trim()) {
          const next = Array.from(
            new Set([...this.pathGuard.getAuthorizedDirs(), absPath.trim()])
          );
          this.pathGuard.setAuthorizedDirs(next);
        }
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: { authorizedDirs: this.pathGuard.getAuthorizedDirs() },
        });
        return;
      }

      if (method === 'projects.sync_dirs') {
        const dirs = Array.isArray(params.authorizedDirs)
          ? params.authorizedDirs.filter((d): d is string => typeof d === 'string')
          : [];
        this.pathGuard.setAuthorizedDirs(dirs);
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: { authorizedDirs: this.pathGuard.getAuthorizedDirs() },
        });
        return;
      }

      this.sendRaw({
        type: 'rpc.response',
        reqId,
        ok: false,
        error: `不支持的 Worker RPC 方法：${method}`,
      });
    } catch (err) {
      this.sendRaw({
        type: 'rpc.response',
        reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
