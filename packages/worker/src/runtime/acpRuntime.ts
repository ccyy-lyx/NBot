/**
 * 持久 ACP 运行时（packages/worker）
 * 职责：为 agy / dsh / Claude Code（claude-agent-acp）提供标准 ACP v1 JSON-RPC 2.0 持久通道。
 *
 * 进程模型：每个 open/resume 的会话独占一个子进程（会话隔离优先；一个 Provider 崩溃或
 * 被回收不会波及其它会话）。关闭会话即结束该进程；Worker 重启后按 externalRef 重新
 * resume/load，绝不静默新建会话。
 *
 * 安全底线：
 * - 不自动批准：session/request_permission 必须等到 TurnInput.requestApproval 或
 *   respondApproval 的真实决定；无回调且无外部决定时保持挂起，取消/关闭时回 cancelled。
 * - 不越权写盘：仅声明 fs/terminal 能力，但工具代理请求一律 fail-closed（S9 才实现代理）。
 * - 不使用 shell:true；仅 Windows 的 .cmd/.bat 经 cmd.exe 显式转发；退出时杀进程树。
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type {
  CodeAgentActionDto,
  CodeAgentCapabilitiesDto,
  CodeAgentId,
  CodeAgentModelDto,
  CodeModelOptionDescriptorDto,
  CodeModelOptionSelection,
  RuntimeKind,
} from '@nbot/shared';
import type {
  AgentEvent,
  AgentRuntime,
  AgentSession,
  ApprovalDecisionInput,
  NativeApprovalRequest,
  NativeQuestionRequest,
  QuestionAnswerInput,
  RuntimeStatus,
  SessionOptions,
  TurnInput,
} from './types.js';
import { RuntimeError, buildDefaultCapabilities } from './types.js';
import { createEventId, normalizeAgentEvent } from './eventNormalizer.js';
import {
  buildAcpElicitationResponse,
  hasRequiredElicitationAnswers,
  normalizeAcpElicitationRequest,
  normalizeAcpPermissionRequest,
  normalizeAcpSessionUpdate,
  type AcpNormalizeContext,
} from './acpEventNormalizer.js';

const execFileAsync = promisify(execFile);

/** stderr 只保留末尾片段，避免无限增长 */
const STDERR_LIMIT = 8 * 1024;

/** ACP 初始化参数（v1 握手） */
function buildInitializeParams(): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
      // ACP v1 结构化问答能力；WorkBuddy/CodeBuddy ACP 服务握手必需
      elicitation: { form: {}, url: {} },
    },
    clientInfo: { name: 'nbot-worker', version: '0.1.0' },
  };
}

function firstLine(value: string | undefined): string | undefined {
  const line = (value ?? '').trim().split(/\r?\n/)[0]?.trim();
  return line ? line.slice(0, 128) : undefined;
}

/** 解析本机可执行文件路径（不使用 shell） */
async function resolveExecutable(command: string): Promise<string | null> {
  if (path.isAbsolute(command) || /[\\/]/.test(command)) {
    try {
      await fs.access(command);
      return command;
    } catch {
      return null;
    }
  }
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  try {
    const { stdout } = await execFileAsync(lookup, [command], { timeout: 3000 });
    const candidates = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (candidates.length === 0) return null;
    if (process.platform !== 'win32') return candidates[0];
    // Windows：where 会把无扩展名的 sh 脚本排在 .cmd 前；CreateProcess 无法直接执行无扩展名/ps1
    const rank = (candidate: string): number => {
      if (/\.(exe|com)$/i.test(candidate)) return 0;
      if (/\.(cmd|bat)$/i.test(candidate)) return 1;
      if (/\.ps1$/i.test(candidate)) return 4;
      return 2;
    };
    const executable = [...candidates].sort((a, b) => rank(a) - rank(b))[0];
    return rank(executable) < 4 ? executable : null;
  } catch {
    return null;
  }
}

/** Windows cmd.exe 参数：含空格/引号的路径必须整体引号，否则 Program Files 会被截断 */
function quoteCmdArg(value: string): string {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function buildCmdCommandLine(command: string, args: string[]): string {
  const tail = args.map(quoteCmdArg).join(' ');
  // cmd.exe /c 需要外层再包一层引号；配合 windowsVerbatimArguments 使用
  return `""${command}"${tail ? ` ${tail}` : ''}"`;
}

/** 运行 `<command> --version` 等探测命令；.cmd/.bat 通过 cmd.exe 转发 */
async function runVersionCommand(
  command: string,
  args: string[]
): Promise<{ version?: string }> {
  const isWinCmd =
    process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  try {
    const { stdout, stderr } = isWinCmd
      ? await execFileAsync(
          'cmd.exe',
          ['/d', '/s', '/c', buildCmdCommandLine(command, args)],
          {
            timeout: 5000,
            windowsHide: true,
            windowsVerbatimArguments: true,
          }
        )
      : await execFileAsync(command, args, {
          timeout: 5000,
          windowsHide: true,
        });
    return { version: firstLine(stdout || stderr) ?? 'installed' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new RuntimeError(
        'ACP_COMMAND_UNAVAILABLE',
        `无法启动 ACP 可执行文件：${command}`
      );
    }
    // 命令存在但 --version 失败（例如需要登录）仍视为已安装
    return { version: 'installed' };
  }
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

class AcpRpcError extends Error {
  public readonly code: number;
  public readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
    this.data = data;
  }
}

interface AcpConnectionSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd: string;
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  method: string;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * ACP v1 JSON-RPC 2.0 over stdio 连接。
 * stdout 严格按行解析协议；stderr 只保留末尾片段；进程退出时拒绝全部挂起请求。
 */
class AcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number | string, PendingRpc>();
  private readonly stderrChunks: string[] = [];
  private stderrLength = 0;
  private spawnError: string | null = null;
  private exitResolve: (() => void) | null = null;
  public exited = false;
  public exitCode: number | null = null;
  public onNotification:
    | ((method: string, params: Record<string, unknown>) => void)
    | null = null;
  public onRequest:
    | ((
        method: string,
        params: Record<string, unknown>,
        id: number | string
      ) => Promise<unknown> | unknown)
    | null = null;

  constructor(spec: AcpConnectionSpec) {
    const isWinCmd =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(spec.command);
    const options = {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    };
    this.child = isWinCmd
      ? spawn(
          'cmd.exe',
          ['/d', '/s', '/c', buildCmdCommandLine(spec.command, spec.args)],
          { ...options, windowsVerbatimArguments: true }
        )
      : spawn(spec.command, spec.args, {
          ...options,
          // POSIX 下建立独立进程组，便于关闭时整组回收
          detached: process.platform !== 'win32',
        });
    this.attach();
  }

  public get pid(): number | null {
    return this.child.pid ?? null;
  }

  public get stderrTail(): string {
    return this.stderrChunks.join('').trim().slice(-STDERR_LIMIT);
  }

  private attach(): void {
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      this.drainLines();
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrChunks.push(chunk);
      this.stderrLength += chunk.length;
      while (this.stderrLength > STDERR_LIMIT && this.stderrChunks.length > 1) {
        const removed = this.stderrChunks.shift();
        this.stderrLength -= removed?.length ?? 0;
      }
    });
    // 子进程提前退出时 stdin 可能 EPIPE，忽略但由 exit 统一清理
    this.child.stdin.on('error', () => undefined);
    this.child.on('error', (err) => {
      this.spawnError = err.message;
      this.markExited(null);
    });
    this.child.on('exit', (code) => {
      this.markExited(code);
    });
  }

  /** 发送 JSON-RPC 请求；timeoutMs=0 表示不设超时（长轮次） */
  public request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 15000
  ): Promise<Record<string, unknown>> {
    if (this.exited) {
      return Promise.reject(
        new RuntimeError(
          'ACP_PROCESS_EXITED',
          `ACP 子进程已退出，无法发送 ${method}${this.exitDetail()}`
        )
      );
    }
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!this.pending.has(id)) return;
              this.pending.delete(id);
              reject(
                new RuntimeError(
                  'ACP_RPC_TIMEOUT',
                  `ACP 请求超时：${method}（${timeoutMs}ms）`
                )
              );
            }, timeoutMs)
          : null;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, method, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  public notify(method: string, params: Record<string, unknown>): void {
    if (this.exited) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  public respond(id: number | string, result: Record<string, unknown>): void {
    if (this.exited) return;
    this.write({ jsonrpc: '2.0', id, result });
  }

  public respondError(
    id: number | string,
    code: number,
    message: string
  ): void {
    if (this.exited) return;
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(payload: Record<string, unknown>): void {
    try {
      if (!this.child.stdin.writable || this.child.killed) return;
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // stdin 已关闭时由 exit 统一清理挂起请求
    }
  }

  private drainLines(): void {
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.handleLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      // stdout 只应承载协议帧；非 JSON 行丢弃，避免污染事件流
      return;
    }
    if (!message || typeof message !== 'object') return;

    if (message.method && message.id !== undefined) {
      void this.handleServerRequest(message);
      return;
    }
    if (message.method) {
      try {
        this.onNotification?.(message.method, message.params ?? {});
      } catch {
        // 通知处理失败不影响后续协议帧
      }
      return;
    }
    if (message.id === undefined) return;

    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(
        new AcpRpcError(
          typeof message.error.code === 'number'
            ? message.error.code
            : -32000,
          message.error.message || 'ACP RPC error',
          message.error.data
        )
      );
    } else {
      pending.resolve(message.result ?? {});
    }
  }

  private async handleServerRequest(message: JsonRpcMessage): Promise<void> {
    const id = message.id as number | string;
    const method = message.method as string;
    try {
      if (!this.onRequest) {
        throw new Error('未注册 ACP 客户端请求处理器');
      }
      const result = await this.onRequest(
        method,
        message.params ?? {},
        id
      );
      this.respond(id, (result ?? {}) as Record<string, unknown>);
    } catch (err) {
      // 未实现的客户端请求一律显式报错（fail-closed），不伪造成功
      this.respondError(
        id,
        -32603,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private markExited(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    const error = new RuntimeError(
      'ACP_PROCESS_EXITED',
      `ACP 子进程已退出${this.exitDetail()}`
    );
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.exitResolve?.();
    this.exitResolve = null;
  }

  private exitDetail(): string {
    if (this.spawnError) return `：${this.spawnError}`;
    if (this.exitCode !== null) return `（退出码 ${this.exitCode}）`;
    return '';
  }

  public waitForExit(timeoutMs: number): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.exitResolve = null;
        resolve();
      }, timeoutMs);
      timer.unref?.();
      this.exitResolve = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** 杀进程树：Windows 用 taskkill /T /F，POSIX 杀独立进程组 */
  public async killTree(): Promise<void> {
    if (this.exited) return;
    const pid = this.child.pid;
    if (pid && process.platform === 'win32') {
      try {
        await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F'], {
          timeout: 5000,
          windowsHide: true,
        });
      } catch {
        // taskkill 失败时回退到直接 kill
      }
    } else if (pid) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // 进程组不存在时回退到单进程 kill
      }
    }
    if (!this.exited) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // 忽略已退出子进程
      }
    }
    await this.waitForExit(2000);
  }
}

/** 判断 RPC 错误是否属于「方法未实现」 */
function isMethodUnsupported(err: unknown): boolean {
  if (err instanceof AcpRpcError) {
    if (err.code === -32601) return true;
    return /method not found|not supported|unsupported|未知方法/i.test(
      err.message
    );
  }
  return false;
}

/** 判断 RPC 错误是否属于「会话不存在/已失效」 */
function isSessionNotFound(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof AcpRpcError && (err.code === -32002 || err.code === -32001)) {
    return true;
  }
  return /session .*not found|unknown session|会话不存在|会话已失效|not found/i.test(
    message
  );
}

interface TurnState {
  input: TurnInput;
  queue: AgentEvent[];
  wake: (() => void) | null;
  finished: boolean;
  cancelled: boolean;
}

interface PendingPermission {
  request: NativeApprovalRequest;
  settle: (decision: ApprovalDecisionInput) => void;
}

interface PendingQuestion {
  request: NativeQuestionRequest;
  settle: (answer: QuestionAnswerInput | null) => void;
}

interface AcpSessionInit {
  runtime: AcpRuntime;
  connection: AcpConnection;
  sessionId: string;
  cwd: string;
  options: SessionOptions;
  initResult: Record<string, unknown>;
  sessionResult: Record<string, unknown>;
  resumeMethod?: 'new' | 'resume' | 'load';
  initialCommands?: Array<{ name?: string; description?: string }>;
  toolProxy?: AcpToolProxy;
}

/** 单个持久 ACP 会话（独占一个子进程） */
class AcpSession implements AgentSession {
  public readonly externalRef: string;
  public readonly runtimeKind: RuntimeKind;
  public readonly implementation: string;

  private readonly runtime: AcpRuntime;
  private readonly connection: AcpConnection;
  private readonly cwd: string;
  private options: SessionOptions;
  private readonly initResult: Record<string, unknown>;
  private sessionResult: Record<string, unknown>;
  private readonly resumeMethod: 'new' | 'resume' | 'load';
  private readonly toolProxy?: AcpToolProxy;
  private commands: Array<{ name?: string; description?: string }> = [];
  private closed = false;
  private activeTurn: TurnState | null = null;
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingPermissionToolCalls = new Map<
    string,
    { reqId: string; workerReqId: string }
  >();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly earlyNotifications: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];

  constructor(spec: AcpSessionInit) {
    this.runtime = spec.runtime;
    this.connection = spec.connection;
    this.externalRef = spec.sessionId;
    this.runtimeKind = spec.runtime.runtimeKind;
    this.implementation = spec.runtime.implementation;
    this.cwd = spec.cwd;
    this.options = spec.options;
    this.initResult = spec.initResult;
    this.sessionResult = spec.sessionResult;
    this.resumeMethod = spec.resumeMethod ?? 'new';
    this.toolProxy = spec.toolProxy;
    this.commands = spec.initialCommands ?? [];
    this.refreshCapabilities();
  }

  /** 会话内改模型/档位：ACP 走 session/set_config_option；不支持时交给管理器续接/重建 */
  public async setOptions(input: {
    model?: string | null;
    reasoningEffort?: string | null;
    modelOptions?: CodeModelOptionSelection[];
  }): Promise<void> {
    await this.applyOptionsInternal(input, true);
  }

  /**
   * 打开/续接会话后应用初始模型与档位。
   * 初始选择来自用户草稿，必须真实透传；个别档位当前会话未声明时跳过，
   * 不让整个会话打开失败（能力目录仍按 provider 返回展示）。
   */
  public async applyInitialOptions(): Promise<void> {
    const options = this.options;
    if (
      options.model === undefined &&
      options.reasoningEffort === undefined &&
      (options.modelOptions?.length ?? 0) === 0
    ) {
      return;
    }
    await this.applyOptionsInternal(
      {
        model: options.model ?? null,
        reasoningEffort: options.reasoningEffort ?? null,
        modelOptions: options.modelOptions ?? [],
      },
      false
    );
  }

  private buildOptionRequests(input: {
    model?: string | null;
    reasoningEffort?: string | null;
    modelOptions?: CodeModelOptionSelection[];
  }): {
    model?: string;
    requests: Array<{ configId: string; value: string | boolean }>;
  } {
    const modelOptions = input.modelOptions ?? [];
    const model =
      input.model !== undefined && input.model !== null
        ? this.runtime.encodeModelValue(input.model, modelOptions)
        : undefined;
    const byId = new Map<string, string | boolean>();
    if (input.reasoningEffort !== undefined && input.reasoningEffort !== null) {
      byId.set('effort', input.reasoningEffort);
    }
    for (const option of modelOptions) {
      if (option.id === 'maxMode' || option.id === 'model') continue;
      if (this.runtime.isModelEncodedOption(option.id)) continue;
      byId.set(normalizeAcpConfigId(option.id), option.value);
    }
    return {
      model,
      requests: [...byId.entries()].map(([configId, value]) => ({
        configId,
        value,
      })),
    };
  }

  private async applyOptionsInternal(
    input: {
      model?: string | null;
      reasoningEffort?: string | null;
      modelOptions?: CodeModelOptionSelection[];
    },
    strict: boolean
  ): Promise<void> {
    const { model, requests } = this.buildOptionRequests(input);
    const snapshots = readAcpConfigOptions(this.sessionResult);
    const all: Array<{ configId: string; value: string | boolean }> = [
      ...(model ? [{ configId: 'model', value: model }] : []),
      ...requests,
    ];
    if (all.length === 0) return;

    // 先做声明与取值校验，避免“改了一半才发现不支持”
    for (const request of all) {
      const snapshot = snapshots.get(request.configId);
      if (!snapshot) {
        if (!strict) continue;
        throw new RuntimeError(
          'OPTIONS_UNSUPPORTED',
          `该 ACP 助手当前会话未声明 ${request.configId} 档位，无法原地切换`
        );
      }
      if (request.configId === 'model' || snapshot.values.size === 0) {
        // 模型允许 provider 的编码值（如 opus[1m]）；布尔档位无枚举
        continue;
      }
      const coerced = coerceAcpOptionValue(
        request.configId,
        request.value,
        snapshot
      );
      if (typeof coerced === 'boolean') continue;
      if (!snapshot.values.has(coerced) && strict) {
        throw new RuntimeError(
          'OPTIONS_UNSUPPORTED',
          `该 ACP 助手不接受 ${request.configId}=${coerced}；可选值：${[
            ...snapshot.values,
          ].join(' / ')}`
        );
      }
    }

    for (const request of all) {
      const snapshot = snapshots.get(request.configId);
      if (!snapshot) continue;
      const value = coerceAcpOptionValue(
        request.configId,
        request.value,
        snapshot
      );
      try {
        const result = await this.connection.request(
          'session/set_config_option',
          {
            sessionId: this.sessionId,
            configId: request.configId,
            value,
          },
          8000
        );
        if (Array.isArray(result.configOptions)) {
          this.sessionResult = {
            ...this.sessionResult,
            configOptions: result.configOptions,
          };
        }
      } catch (error) {
        if (!strict) continue;
        throw new RuntimeError(
          'OPTIONS_UNSUPPORTED',
          `该 ACP 助手不支持原地切换 ${request.configId}：${errorText(error)}`
        );
      }
    }
    this.options = {
      ...this.options,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.reasoningEffort !== undefined
        ? { reasoningEffort: input.reasoningEffort }
        : {}),
      ...(input.modelOptions !== undefined
        ? { modelOptions: input.modelOptions }
        : {}),
    };
    this.refreshCapabilities();
  }

  /** 供测试/诊断确认子进程是否仍在运行 */
  public get processId(): number | null {
    return this.connection.pid;
  }

  private get sessionId(): string {
    return this.externalRef;
  }

  private get normalizeContext(): AcpNormalizeContext {
    return {
      runId: this.activeTurn?.input.runId ?? undefined,
      cwd: this.cwd,
      permissionMode: this.options.permissionMode,
      sessionId: this.sessionId,
    };
  }

  // ---------- 通知与客户端请求 ----------

  public handleNotification(
    method: string,
    params: Record<string, unknown>
  ): void {
    if (this.closed) return;
    if (method !== 'session/update') {
      // 未知通知降级为 status，便于协议升级排障
      this.pushEvent(
        normalizeAgentEvent(
          {
            eventId: createEventId('acp'),
            kind: 'status',
            content: `未识别的 ACP 通知：${method}`,
            payload: { method, params },
          },
          { runId: this.activeTurn?.input.runId ?? undefined }
        )
      );
      return;
    }

    const update =
      params.update && typeof params.update === 'object'
        ? (params.update as Record<string, unknown>)
        : params;
    if (update.sessionUpdate === 'available_commands_update') {
      this.commands = Array.isArray(update.commands)
        ? (update.commands as Array<{ name?: string; description?: string }>)
        : [];
      this.refreshCapabilities();
    } else if (
      update.sessionUpdate === 'config_option_update' ||
      update.sessionUpdate === 'current_mode_update'
    ) {
      const next = { ...this.sessionResult };
      if (Array.isArray(update.configOptions)) {
        next.configOptions = update.configOptions;
      }
      if (update.modeId || update.currentModeId) {
        next.currentModeId = update.modeId ?? update.currentModeId;
      }
      this.sessionResult = next;
      this.refreshCapabilities();
    }

    const event = normalizeAcpSessionUpdate(params, this.normalizeContext);
    if (event) {
      this.pushEvent(event);
      // M1 S6：provider 撤回/取消工具调用时，关闭对应待决审批，避免旧卡继续可点。
      const toolStatus =
        event.kind === 'tool_call' || event.kind === 'diff'
          ? event.payload?.status
          : undefined;
      if (
        event.providerItemId &&
        typeof toolStatus === 'string' &&
        (toolStatus === 'cancelled' || toolStatus === 'failed')
      ) {
        this.withdrawPermissionForToolCall(event.providerItemId);
      }
    }
  }

  /** 处理 ACP 服务端发起的客户端请求（权限、提问、fs/terminal 代理） */
  public async handleServerRequest(
    method: string,
    params: Record<string, unknown>,
    id: number | string
  ): Promise<Record<string, unknown>> {
    if (method === 'session/request_permission') {
      return this.handlePermissionRequest(id, params);
    }
    if (method === 'elicitation/create') {
      return this.handleElicitationRequest(id, params);
    }
    if (method.startsWith('fs/') || method.startsWith('terminal/')) {
      if (!this.toolProxy) {
        // 本层不提供工具代理；声明能力后仍需显式拒绝，绝不静默写盘/执行
        throw new Error(
          `nbot-worker 当前未启用 ${method} 工具代理，已拒绝执行`
        );
      }
      return this.toolProxy.handle(method, params, {
        cwd: this.cwd,
        requestApproval: this.activeTurn?.input.requestApproval,
      });
    }
    throw new Error(`不支持的 ACP 客户端请求：${method}`);
  }

  private async handlePermissionRequest(
    rpcId: number | string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const reqId = String(rpcId);
    const { event, request } = normalizeAcpPermissionRequest(params, {
      ...this.normalizeContext,
      reqId,
    });
    this.pushEvent(event);
    try {
      this.options.onApprovalRequest?.(request);
    } catch {
      // 外部通知失败不影响挂起等待，审批仍由运行时返回
    }

    const decision = await new Promise<ApprovalDecisionInput>((resolve) => {
      this.pendingPermissions.set(reqId, { request, settle: resolve });
      if (request.toolCallId) {
        this.pendingPermissionToolCalls.set(request.toolCallId, {
          reqId,
          workerReqId: request.workerReqId,
        });
      }
      const callback = this.activeTurn?.input.requestApproval;
      if (callback) {
        callback(request)
          .then((value) => this.settlePermission(reqId, value))
          .catch(() =>
            this.settlePermission(reqId, {
              decision: 'reject',
              feedback: '审批回调异常，按拒绝处理',
            })
          );
      }
      // 没有回调时保持挂起，等待 respondApproval / cancel / close，绝不自动批准
    });

    if (this.closed) return cancelledPermissionOutcome();
    return buildPermissionOutcome(request.options, decision);
  }

  private async handleElicitationRequest(
    rpcId: number | string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const reqId = String(rpcId);
    const { event, request } = normalizeAcpElicitationRequest(params, {
      ...this.normalizeContext,
      reqId,
    });
    this.pushEvent(event);
    try {
      this.options.onQuestionRequest?.(request);
    } catch {
      // 通知失败不影响后续回答路径
    }

    const callback = this.activeTurn?.input.requestQuestion;
    if (!callback) {
      // 任务约定：无提问回调时回 cancelled 并给出明确原因，绝不伪造答案
      return {
        action: 'cancel',
        reason: '当前通道未启用结构化提问（缺少 requestQuestion 回调）',
      };
    }

    const answer = await new Promise<QuestionAnswerInput | null>((resolve) => {
      this.pendingQuestions.set(reqId, { request, settle: resolve });
      callback(request)
        .then((value) => this.settleQuestion(reqId, value))
        .catch(() => this.settleQuestion(reqId, null));
    });

    if (!answer || this.closed) {
      return {
        action: 'cancel',
        reason: answer
          ? '会话已关闭，提问按取消处理'
          : '用户未回答问题，已取消',
      };
    }
    if (!hasRequiredElicitationAnswers(answer, request.questions)) {
      return {
        action: 'cancel',
        reason: '必答问题未回答完整，已按取消处理',
      };
    }
    return buildAcpElicitationResponse(answer, request.questions);
  }

  /** M1 S6：provider 撤回工具调用时，关闭对应待决审批并通知 Hub */
  private withdrawPermissionForToolCall(toolCallId: string): boolean {
    const mapping = this.pendingPermissionToolCalls.get(toolCallId);
    if (!mapping) return false;
    this.pendingPermissionToolCalls.delete(toolCallId);
    const settled = this.settlePermission(mapping.reqId, {
      decision: 'abort',
      feedback: '工具调用已撤回',
    });
    if (settled) {
      this.activeTurn?.input.withdrawApproval?.(
        mapping.workerReqId,
        '工具调用已撤回'
      );
    }
    return settled;
  }

  private settlePermission(
    reqId: string,
    decision: ApprovalDecisionInput
  ): boolean {
    const pending = this.pendingPermissions.get(reqId);
    if (!pending) return false;
    this.pendingPermissions.delete(reqId);
    for (const [toolCallId, mapping] of this.pendingPermissionToolCalls) {
      if (mapping.reqId === reqId) {
        this.pendingPermissionToolCalls.delete(toolCallId);
        break;
      }
    }
    pending.settle(decision);
    return true;
  }

  private settleQuestion(
    reqId: string,
    answer: QuestionAnswerInput | null
  ): boolean {
    const pending = this.pendingQuestions.get(reqId);
    if (!pending) return false;
    this.pendingQuestions.delete(reqId);
    pending.settle(answer);
    return true;
  }

  // ---------- 事件队列 ----------

  private pushEvent(event: AgentEvent): void {
    const turn = this.activeTurn;
    if (!turn || turn.finished) return;
    if (!event.runId && turn.input.runId) event.runId = turn.input.runId;
    turn.queue.push(event);
    const wake = turn.wake;
    turn.wake = null;
    wake?.();
  }

  /** 创建后补投递 session/new 阶段提前到达的通知（如 available_commands_update） */
  public flushEarlyNotifications(): void {
    const queued = this.earlyNotifications.splice(0);
    for (const item of queued) {
      this.handleNotification(item.method, item.params);
    }
  }

  public stashEarlyNotification(
    method: string,
    params: Record<string, unknown>
  ): void {
    this.earlyNotifications.push({ method, params });
  }

  // ---------- AgentSession 契约 ----------

  public async *send(input: TurnInput): AsyncIterable<AgentEvent> {
    if (this.closed) {
      throw new RuntimeError(
        'ACP_SESSION_CLOSED',
        'ACP 会话已关闭，请重新打开或按 externalRef 恢复'
      );
    }
    if (this.connection.exited) {
      throw new RuntimeError(
        'ACP_PROCESS_EXITED',
        'ACP 子进程已退出，请按 externalRef 恢复会话'
      );
    }
    if (this.activeTurn) {
      throw new RuntimeError(
        'ACP_SESSION_BUSY',
        '该 ACP 会话已有任务在运行，请先停止或等待完成'
      );
    }

    const turn: TurnState = {
      input,
      queue: [],
      wake: null,
      finished: false,
      cancelled: false,
    };
    this.activeTurn = turn;
    const onAbort = () => {
      void this.cancel();
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    const promptPromise = (async () => {
      try {
        const prompt = await buildPromptBlocks(input);
        const result = await this.connection.request(
          'session/prompt',
          { sessionId: this.sessionId, prompt },
          0
        );
        // session/prompt 成功且请求体绑定本轮输入；回执回调失败只保留 unknown，不影响本轮收尾。
        if (!turn.finished) {
          try {
            await input.onAccepted?.();
          } catch {
            // 保持未确认送达，按原派发身份对账补证。
          }
        }
        if (!turn.finished) {
          this.pushEvent(
            normalizeAgentEvent(
              {
                eventId: createEventId('acp'),
                kind: 'done',
                content:
                  typeof result.text === 'string' ? result.text : undefined,
                payload: { stopReason: result.stopReason ?? 'end_turn' },
              },
              { runId: input.runId }
            )
          );
        }
      } catch (err) {
        if (!turn.finished) {
          this.pushEvent(
            normalizeAgentEvent(
              {
                eventId: createEventId('acp'),
                kind: 'error',
                content:
                  err instanceof Error ? err.message : String(err),
                payload: {
                  code:
                    err instanceof RuntimeError || err instanceof AcpRpcError
                      ? err.code
                      : undefined,
                },
              },
              { runId: input.runId }
            )
          );
        }
      } finally {
        turn.finished = true;
        const wake = turn.wake;
        turn.wake = null;
        wake?.();
        if (this.activeTurn === turn) this.activeTurn = null;
      }
    })();
    // 主动持有 Promise，错误已在内部转成事件
    void promptPromise;

    try {
      while (!turn.finished || turn.queue.length > 0) {
        if (turn.queue.length === 0) {
          await new Promise<void>((resolve) => {
            turn.wake = resolve;
          });
          continue;
        }
        const next = turn.queue.shift();
        if (next) yield next;
      }
      await promptPromise;
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      // 消费方提前退出时不擅自结束 provider 轮次：activeTurn 保留到响应收尾
      if (!turn.finished) {
        turn.wake = null;
      }
    }
  }

  public async respondApproval(
    reqId: string,
    decision: ApprovalDecisionInput
  ): Promise<void> {
    if (!this.settlePermission(reqId, decision)) {
      throw new RuntimeError(
        'ACP_APPROVAL_NOT_FOUND',
        '审批请求已失效或不属于当前会话（可能已取消/关闭）'
      );
    }
  }

  public async respondQuestion(
    reqId: string,
    answer: QuestionAnswerInput
  ): Promise<void> {
    if (!this.settleQuestion(reqId, answer)) {
      throw new RuntimeError(
        'ACP_QUESTION_NOT_FOUND',
        '提问请求已失效或不属于当前会话（可能已取消/关闭）'
      );
    }
  }

  /** 只停止当前轮次，保留进程与会话上下文 */
  public async cancel(): Promise<void> {
    if (this.closed) return;
    const turn = this.activeTurn;
    if (!turn) return;
    turn.cancelled = true;
    this.connection.notify('session/cancel', { sessionId: this.sessionId });
    // 挂起请求必须给出明确取消结果，避免 Provider 永久等待
    for (const [reqId] of [...this.pendingPermissions]) {
      this.settlePermission(reqId, {
        decision: 'abort',
        feedback: '用户停止本轮任务',
      });
    }
    for (const [reqId] of [...this.pendingQuestions]) {
      this.settleQuestion(reqId, null);
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // 先解除挂起请求（回 cancelled），再尝试优雅关闭
    for (const [reqId] of [...this.pendingPermissions]) {
      this.settlePermission(reqId, {
        decision: 'abort',
        feedback: '会话已关闭',
      });
    }
    for (const [reqId] of [...this.pendingQuestions]) {
      this.settleQuestion(reqId, null);
    }
    if (!this.connection.exited) {
      try {
        await this.connection.request(
          'session/close',
          { sessionId: this.sessionId },
          2000
        );
      } catch {
        // 对端可能不支持 session/close 或已主动退出；直接进入进程回收
      }
    }
    await this.connection.killTree();
    const turn = this.activeTurn;
    if (turn && !turn.finished) {
      turn.queue.push(
        normalizeAgentEvent(
          {
            eventId: createEventId('acp'),
            kind: 'status',
            content: '会话已关闭',
            payload: { closed: true },
          },
          { runId: turn.input.runId }
        )
      );
      turn.finished = true;
      const wake = turn.wake;
      turn.wake = null;
      wake?.();
    }
  }

  public async listCapabilities(): Promise<CodeAgentCapabilitiesDto> {
    const capabilities = buildAcpCapabilities({
      agentId: this.runtime.id,
      runtimeKind: this.runtime.runtimeKind,
      implementation: this.runtime.implementation,
      providerLabel: this.runtime.providerLabel,
      initResult: this.initResult,
      sessionResult: this.sessionResult,
      commands: this.commands,
      resumeMethod: this.resumeMethod,
    });
    this.runtime.rememberCapabilities(capabilities);
    return capabilities;
  }

  private refreshCapabilities(): void {
    const capabilities = buildAcpCapabilities({
      agentId: this.runtime.id,
      runtimeKind: this.runtime.runtimeKind,
      implementation: this.runtime.implementation,
      providerLabel: this.runtime.providerLabel,
      initResult: this.initResult,
      sessionResult: this.sessionResult,
      commands: this.commands,
      resumeMethod: this.resumeMethod,
    });
    this.runtime.rememberCapabilities(capabilities);
  }
}

// ---------- 权限结果映射 ----------

function cancelledPermissionOutcome(): Record<string, unknown> {
  return { outcome: { outcome: 'cancelled' }, granted: false };
}

/** 把 NBot 决议映射回 provider 原生 optionId；绝不伪造不存在的选项 */
function buildPermissionOutcome(
  options: Array<{ kind: string; label: string; optionId: string }>,
  decision: ApprovalDecisionInput
): Record<string, unknown> {
  let selected = decision.optionId
    ? options.find((option) => option.optionId === decision.optionId)
    : undefined;

  if (!selected) {
    const wantedKinds: string[] =
      decision.decision === 'approve' || decision.decision === 'allow_once'
        ? ['allow_once', 'allow_always']
        : decision.decision === 'always_allow'
          ? ['allow_always', 'allow_once']
          : decision.decision === 'abort'
            ? []
            : ['reject_once', 'reject_always'];
    for (const kind of wantedKinds) {
      selected = options.find((option) => option.kind === kind);
      if (selected) break;
    }
  }

  if (!selected) {
    // 没有匹配的原生选项时回 cancelled；拒绝路径不会误放行
    return cancelledPermissionOutcome();
  }
  const granted =
    selected.kind === 'allow_once' || selected.kind === 'allow_always';
  const outcome: Record<string, unknown> = {
    outcome: { outcome: 'selected', optionId: selected.optionId },
    granted,
  };
  if (decision.feedback) outcome.reason = decision.feedback;
  return outcome;
}

// ---------- Prompt 内容块 ----------

function toResourceUri(value: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  return pathToFileURL(value).href;
}

/**
 * 构造 session/prompt 的 ContentBlock[]：
 * - 文本：可选 systemContext + 用户文本；
 * - 图片：读取本地附件为 base64 原生 image 块（S11 负责来源校验）；
 * - 其他文件：resource_link 指向原路径，绝不复制进项目目录。
 */
async function buildPromptBlocks(
  input: TurnInput
): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (input.systemContext?.trim()) {
    blocks.push({ type: 'text', text: input.systemContext });
  }
  blocks.push({ type: 'text', text: input.text });

  for (const attachment of input.attachments ?? []) {
    if (attachment.mime.startsWith('image/') && attachment.localPath) {
      try {
        const data = await fs.readFile(attachment.localPath);
        blocks.push({
          type: 'image',
          data: data.toString('base64'),
          mimeType: attachment.mime,
        });
        continue;
      } catch {
        // 读取失败回退为 resource_link 路径，不复制文件、不中断本轮
      }
    }
    const local = attachment.localPath ?? attachment.remoteRef;
    if (!local) continue;
    blocks.push({
      type: 'resource_link',
      uri: toResourceUri(local),
      name: attachment.name,
      mimeType: attachment.mime,
      size: attachment.size,
    });
  }
  return blocks;
}

// ---------- 能力目录 ----------

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 读取非空字符串；与 Codex/Cursor 运行时保持同一宽松口径 */
function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** 规范化 ACP 配置 id：T3/清单语义与 ACP 原生 id 的桥接 */
function normalizeAcpConfigId(id: string): string {
  if (id === 'fastMode') return 'fast';
  if (id === 'reasoningEffort') return 'effort';
  return id;
}

/** 读取当前会话声明的 configOptions，供 setOptions 做真实性与取值校验 */
interface AcpConfigOptionSnapshot {
  id: string;
  type?: string;
  values: Set<string>;
}

function readAcpConfigOptions(
  sessionResult: Record<string, unknown>
): Map<string, AcpConfigOptionSnapshot> {
  const map = new Map<string, AcpConfigOptionSnapshot>();
  const list = Array.isArray(sessionResult.configOptions)
    ? sessionResult.configOptions
    : [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    const id = asString(record.id);
    if (!id) continue;
    const values = new Set<string>();
    if (Array.isArray(record.options)) {
      for (const value of record.options) {
        const valueRecord = asRecord(value);
        const valueId = valueRecord
          ? asString(valueRecord.value) ?? asString(valueRecord.id)
          : asString(value);
        if (valueId) values.add(valueId);
      }
    }
    map.set(id, {
      id,
      type: asString(record.type) ?? undefined,
      values,
    });
  }
  return map;
}

/** 把清单/布尔语义映射成 ACP 实际接受的取值 */
function coerceAcpOptionValue(
  optionId: string,
  raw: string | boolean,
  snapshot: AcpConfigOptionSnapshot | undefined
): string | boolean {
  if (optionId === 'fast') {
    const enabled =
      raw === true ||
      raw === 'true' ||
      raw === 'on' ||
      raw === 'fast' ||
      raw === '快速';
    if (snapshot?.type === 'boolean' || (!snapshot && typeof raw === 'boolean')) {
      return enabled;
    }
    return enabled ? 'on' : 'off';
  }
  if (typeof raw === 'boolean' && snapshot?.type === 'select') {
    return raw ? 'on' : 'off';
  }
  return raw;
}

/** 从握手与会话结果中提取模型列表（兼容 models / configOptions 两种声明） */
function extractModels(
  initResult: Record<string, unknown>,
  sessionResult: Record<string, unknown>
): CodeAgentModelDto[] {
  const models: CodeAgentModelDto[] = [];
  const seen = new Set<string>();
  const push = (id: unknown, name: unknown): void => {
    const modelId = typeof id === 'string' ? id.trim() : '';
    if (!modelId || seen.has(modelId)) return;
    seen.add(modelId);
    models.push({
      id: modelId,
      name:
        typeof name === 'string' && name.trim() ? name.trim() : modelId,
      // CodeBuddy 的 fast-model 等独立快速版模型按普通模型展示并加 Fast 标签
      ...(/fast[\s_-]?model|fast/i.test(`${modelId} ${name ?? ''}`)
        ? { tag: 'Fast' }
        : {}),
    });
  };

  const modelsRecord = asRecord(sessionResult.models);
  const available = Array.isArray(modelsRecord?.availableModels)
    ? modelsRecord.availableModels
    : Array.isArray(sessionResult.availableModels)
      ? sessionResult.availableModels
      : [];
  for (const entry of available) {
    const record = asRecord(entry);
    if (!record) continue;
    push(
      record.modelId ?? record.id ?? record.value,
      record.name ?? record.label ?? record.modelId ?? record.id
    );
  }

  const configOptions = Array.isArray(sessionResult.configOptions)
    ? sessionResult.configOptions
    : Array.isArray(initResult.configOptions)
      ? initResult.configOptions
      : [];
  for (const entry of configOptions) {
    const record = asRecord(entry);
    if (!record) continue;
    const idTag = String(record.id ?? '').toLowerCase();
    const categoryTag = String(record.category ?? '').toLowerCase();
    if (idTag !== 'model' && categoryTag !== 'model') continue;
    if (!Array.isArray(record.options)) continue;
    const pushOption = (option: unknown): void => {
      const optionRecord = asRecord(option);
      if (!optionRecord) return;
      // dsh 等 ACP 会用 { group, options: [...] } 分组；递归展开，保留叶子值
      if (Array.isArray(optionRecord.options)) {
        for (const nested of optionRecord.options) pushOption(nested);
        return;
      }
      push(
        optionRecord.value ?? optionRecord.id,
        optionRecord.name ?? optionRecord.label ?? optionRecord.value
      );
    };
    for (const option of record.options) pushOption(option);
  }
  return models;
}

/** 从会话结果提取原生模式 ID 列表 */
function extractModes(sessionResult: Record<string, unknown>): string[] {
  const modes: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown): void => {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id || seen.has(id)) return;
    seen.add(id);
    modes.push(id);
  };
  const modesRecord = asRecord(sessionResult.modes);
  const available = Array.isArray(modesRecord?.availableModes)
    ? modesRecord.availableModes
    : [];
  for (const entry of available) {
    const record = asRecord(entry);
    if (!record) continue;
    push(record.id ?? record.value ?? record.name);
  }
  if (Array.isArray(sessionResult.configOptions)) {
    for (const entry of sessionResult.configOptions) {
      const record = asRecord(entry);
      if (!record) continue;
      const idTag = String(record.id ?? '').toLowerCase();
      const categoryTag = String(record.category ?? '').toLowerCase();
      const isMode =
        idTag === 'mode' ||
        categoryTag === 'mode' ||
        idTag.includes('permission_mode') ||
        categoryTag.includes('permission_mode');
      if (!isMode) continue;
      if (!Array.isArray(record.options)) continue;
      for (const option of record.options) {
        const optionRecord = asRecord(option);
        if (!optionRecord) continue;
        push(optionRecord.value ?? optionRecord.id);
      }
    }
  }
  return modes;
}

/** 从会话结果提取思考强度/推理档位 */
function extractEfforts(sessionResult: Record<string, unknown>): string[] {
  const efforts: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown): void => {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id || seen.has(id)) return;
    seen.add(id);
    efforts.push(id);
  };
  if (Array.isArray(sessionResult.reasoningEfforts)) {
    for (const value of sessionResult.reasoningEfforts) push(value);
  }
  if (Array.isArray(sessionResult.configOptions)) {
    for (const entry of sessionResult.configOptions) {
      const record = asRecord(entry);
      if (!record) continue;
      const tag = `${String(record.id ?? '')} ${String(record.category ?? '')} ${String(record.name ?? '')}`.toLowerCase();
      if (!/effort|reasoning|thought/.test(tag)) continue;
      if (!Array.isArray(record.options)) continue;
      for (const option of record.options) {
        const optionRecord = asRecord(option);
        if (!optionRecord) continue;
        push(optionRecord.value ?? optionRecord.id);
      }
    }
  }
  return efforts;
}

/** ACP configOptions -> 模型级档位描述符；模型/模式/权限由其他字段处理 */
function buildAcpOptionDescriptors(
  configOptions: unknown
): CodeModelOptionDescriptorDto[] {
  if (!Array.isArray(configOptions)) return [];
  const options: CodeModelOptionDescriptorDto[] = [];
  for (const entry of configOptions) {
    const record = asRecord(entry);
    if (!record) continue;
    const id = asString(record.id);
    const category = asString(record.category)?.toLowerCase() ?? '';
    const tag = `${id ?? ''} ${category}`.toLowerCase();
    if (!id) continue;
    if (
      tag.includes('model') ||
      tag.includes('mode') ||
      tag.includes('permission') ||
      id === 'agent'
    ) {
      continue;
    }
    const role: CodeModelOptionDescriptorDto['role'] = /context|window|token/.test(tag)
      ? 'context'
      : /fast|speed|service.?tier/.test(tag)
        ? 'speed'
        : /reason|effort|thought/.test(tag)
          ? 'reasoning'
          : 'other';
    const kind: CodeModelOptionDescriptorDto['kind'] =
      record.type === 'boolean' ? 'boolean' : 'select';
    const rawValues = Array.isArray(record.options) ? record.options : [];
    const values = rawValues.flatMap((value) => {
      const valueRecord = asRecord(value);
      const valueId = valueRecord
        ? asString(valueRecord.value) ?? asString(valueRecord.id)
        : asString(value);
      if (!valueId) return [];
      return [
        {
          value: valueId,
          label:
            (valueRecord
              ? asString(valueRecord.name) ?? asString(valueRecord.label)
              : null) ?? valueId,
        },
      ];
    });
    if (kind === 'boolean' && values.length === 0) {
      values.push(
        { value: 'true', label: role === 'speed' ? '快速' : '开' },
        { value: 'false', label: role === 'speed' ? '标准' : '关' }
      );
    }
    if (values.length === 0) continue;
    if (role === 'speed') {
      // 统一「标准 / 快速 / 优先」口径：只改展示，值仍保留 provider 原始枚举
      for (const value of values) {
        if (/^(off|false|standard|default)$/i.test(value.value)) {
          value.label = '标准';
        } else if (/^(on|true|fast|faster)$/i.test(value.value)) {
          value.label = '快速';
        } else if (/^(priority|prioritized)$/i.test(value.value)) {
          value.label = '优先';
        }
      }
    }
    const rawCurrent =
      record.currentValue ?? record.current_value ?? record.value;
    const currentValue =
      kind === 'boolean'
        ? rawCurrent === true || rawCurrent === 'true'
        : asString(rawCurrent) ?? values[0].value;
    const rawDefault =
      record.defaultValue ?? record.default_value ?? rawCurrent;
    const defaultValue =
      kind === 'boolean'
        ? rawDefault === true || rawDefault === 'true'
        : asString(rawDefault) ?? currentValue;
    options.push({
      id,
      label:
        asString(record.name) ??
        asString(record.label) ??
        id,
      kind,
      role,
      values,
      currentValue,
      defaultValue,
      source: 'provider',
      note: `acp configOption: ${id}`,
    });
  }
  return options;
}

/** agy 的 ACP 不返回模型时，用 `agy models` 的 id<TAB>名称 兜底；不从 ID 反推档位 */
async function runAgyCliModels(cwd: string): Promise<CodeAgentModelDto[]> {
  try {
    const { stdout } = await execFileAsync('agy', ['models'], {
      cwd,
      timeout: 8000,
      windowsHide: true,
    });
    const models: CodeAgentModelDto[] = [];
    const seen = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.split('\t');
      const id = parts[0]?.trim();
      if (!id || seen.has(id)) continue;
      if (/fetching|usage|available|error/i.test(id)) continue;
      seen.add(id);
      models.push({
        id,
        name: parts[1]?.trim() || id,
      });
    }
    return models;
  } catch {
    return [];
  }
}

/** 读取 configOptions 里当前选中的模型，用于把选项挂到正确的模型上 */
function extractCurrentModelId(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) return null;
  for (const entry of configOptions) {
    const record = asRecord(entry);
    if (!record) continue;
    const tag = `${asString(record.id) ?? ''} ${asString(record.category) ?? ''}`.toLowerCase();
    if (!tag.includes('model')) continue;
    return (
      asString(record.currentValue) ??
      asString(record.current_value) ??
      asString(record.value) ??
      null
    );
  }
  return null;
}

/** 从 ACP configOptions 解析模型并挂上当前模型的档位；其他模型等切换后刷新 */
function attachAcpModelOptions(
  models: CodeAgentModelDto[],
  configOptions: unknown
): void {
  if (models.length === 0) return;
  const descriptors = buildAcpOptionDescriptors(configOptions);
  if (descriptors.length === 0) return;
  const currentModelId = extractCurrentModelId(configOptions);
  const target =
    (currentModelId
      ? models.find((model) => model.id === currentModelId)
      : undefined) ?? models[0];
  if (!target) return;
  target.options = [...(target.options ?? []), ...descriptors];
}

/** 把 available_commands_update 的 commands 转为类型化动作 */
function extractCommandActions(
  commands: Array<{ name?: string; description?: string }>
): CodeAgentActionDto[] {
  return commands
    .filter((command) => typeof command.name === 'string' && command.name.trim())
    .map((command) => ({
      id: `command:${command.name as string}`,
      label: command.name as string,
      kind: 'command' as const,
      support: 'supported' as const,
      reason:
        typeof command.description === 'string'
          ? command.description
          : undefined,
    }));
}

interface CapabilityInput {
  agentId: CodeAgentId;
  runtimeKind: RuntimeKind;
  implementation: string;
  providerLabel: string;
  initResult: Record<string, unknown>;
  sessionResult: Record<string, unknown>;
  commands: Array<{ name?: string; description?: string }>;
  resumeMethod: 'new' | 'resume' | 'load';
}

/** 依据 ACP 握手/session 响应/命令更新构建统一能力目录 */
function buildAcpCapabilities(
  input: CapabilityInput
): CodeAgentCapabilitiesDto {
  const models = extractModels(input.initResult, input.sessionResult);
  attachAcpModelOptions(models, input.sessionResult.configOptions);
  let modes = extractModes(input.sessionResult);
  const efforts = extractEfforts(input.sessionResult);
  const actions = extractCommandActions(input.commands);
  const agentCapabilities = asRecord(input.initResult.agentCapabilities);
  const supportsQuestions =
    input.agentId === 'dsh'
      ? false
      : agentCapabilities?.elicitation !== false;
  const supportsResume =
    input.resumeMethod !== 'new' ||
    agentCapabilities?.loadSession === true ||
    agentCapabilities?.sessionResume === true ||
    agentCapabilities === null;

  const capabilities = buildDefaultCapabilities({
    agentId: input.agentId,
    runtimeKind: input.runtimeKind,
    implementation: input.implementation,
    providerLabel: input.providerLabel,
    models,
    modes,
    efforts,
    actions,
    supportsQuestions,
    supportsResume,
    supportsFork: false,
  });

  if (input.agentId === 'dsh') {
    // dsh 默认 ACP 只提供模型/思考与审批等 automation 能力：
    // 原生模式选择、结构化提问、历史回放标记不可用，并给出统一原因。
    modes = [];
    capabilities.modes = [];
    capabilities.supportsQuestions = false;
    capabilities.reason = 'automation-only';
    capabilities.actions.push({
      id: 'native-modes',
      label: '原生模式选择',
      kind: 'config',
      support: 'unavailable',
      reason: 'automation-only',
    });
    capabilities.actions.push({
      id: 'structured-questions',
      label: '结构化提问',
      kind: 'question',
      support: 'unavailable',
      reason: 'automation-only',
    });
  }
  capabilities.catalog = {
    source: 'acp-session',
    fetchedAt: capabilities.fetchedAt,
    stale: false,
  };
  return capabilities;
}

// ---------- AcpRuntime ----------

/** AcpRuntime 构造参数 */
export interface AcpRuntimeOptions {
  id: CodeAgentId;
  implementation: string;
  providerLabel: string;
  /** 固定命令名/绝对路径，或异步解析（返回 null 表示不可用） */
  command: string | (() => Promise<string | null>);
  args?: string[];
  env?: Record<string, string>;
  runtimeKind?: RuntimeKind;
  detectVersionArgs?: string[];
  /** 未找到命令时返回的显式原因码（Claude 等通道需要固定代码） */
  unavailableReasonCode?: string;
  /** S9：工具代理（fs/terminal）；未提供时一律 fail-closed */
  toolProxy?: AcpToolProxy;
}

/** S9：ACP 工具代理上下文 */
export interface AcpToolProxyContext {
  cwd: string;
  requestApproval?: TurnInput['requestApproval'];
}

/** S9：工具代理契约：所有读写/终端必须经 PathGuard 与执行前审批 */
export interface AcpToolProxy {
  handle(
    method: string,
    params: Record<string, unknown>,
    context: AcpToolProxyContext
  ): Promise<Record<string, unknown>>;
}

/**
 * 通用持久 ACP 运行时。
 * 同一实例可服务多个会话；每个会话独占一个子进程，隔离会话级崩溃与关闭。
 */
export class AcpRuntime implements AgentRuntime {
  public readonly id: CodeAgentId;
  public readonly runtimeKind: RuntimeKind;
  public readonly implementation: string;
  public readonly providerLabel: string;

  private readonly commandOption: string | (() => Promise<string | null>);
  private readonly args: string[];
  private readonly env: Record<string, string>;
  private readonly detectVersionArgs: string[];
  private readonly unavailableReasonCode?: string;
  private readonly toolProxy?: AcpToolProxy;
  private lastCapabilities: CodeAgentCapabilitiesDto | null = null;
  private lastCapabilitiesAt = 0;

  constructor(options: AcpRuntimeOptions) {
    this.id = options.id;
    this.runtimeKind = options.runtimeKind ?? 'acp';
    this.implementation = options.implementation;
    this.providerLabel = options.providerLabel;
    this.commandOption = options.command;
    this.args = options.args ?? [];
    this.env = options.env ?? {};
    this.detectVersionArgs = options.detectVersionArgs ?? ['--version'];
    this.unavailableReasonCode = options.unavailableReasonCode;
    this.toolProxy = options.toolProxy;
  }

  public rememberCapabilities(capabilities: CodeAgentCapabilitiesDto): void {
    this.lastCapabilities = capabilities;
    this.lastCapabilitiesAt = Date.now();
  }

  /**
   * 子类可把某个档位编码进模型值（如 Claude 的 `[1m]` 后缀）。
   * 默认原样返回；不得凭空改写模型。
   */
  public encodeModelValue(
    model: string,
    _modelOptions: CodeModelOptionSelection[]
  ): string {
    return model;
  }

  /** 子类声明哪些档位已编码进模型值，不再单独发 session/set_config_option */
  public isModelEncodedOption(_id: string): boolean {
    return false;
  }

  private async resolveCommand(): Promise<string | null> {
    const raw =
      typeof this.commandOption === 'function'
        ? await this.commandOption()
        : this.commandOption;
    const command = raw?.trim();
    if (!command) return null;
    return resolveExecutable(command);
  }

  private commandLabel(): string {
    return typeof this.commandOption === 'function'
      ? '动态解析的 ACP 命令'
      : this.commandOption;
  }

  private unavailableReason(): string {
    if (this.unavailableReasonCode) return this.unavailableReasonCode;
    return `本机未找到 ACP 可执行文件（${this.commandLabel()}）`;
  }

  private async requireCommand(): Promise<string> {
    const command = await this.resolveCommand();
    if (!command) {
      throw new RuntimeError('ACP_COMMAND_UNAVAILABLE', this.unavailableReason());
    }
    return command;
  }

  public async detect(): Promise<RuntimeStatus> {
    try {
      const command = await this.resolveCommand();
      if (!command) {
        return { ready: false, reason: this.unavailableReason() };
      }
      const { version } = await runVersionCommand(
        command,
        this.detectVersionArgs
      );
      return { ready: true, version };
    } catch (err) {
      return {
        ready: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async openSession(options: SessionOptions): Promise<AgentSession> {
    return this.createSession(null, options);
  }

  public async resumeSession(
    ref: string,
    options: SessionOptions
  ): Promise<AgentSession> {
    if (!ref.trim()) {
      throw new RuntimeError(
        'SESSION_REF_REQUIRED',
        '缺少原生会话引用，无法续接；请新建会话或确认是否改用摘要交接'
      );
    }
    return this.createSession(ref.trim(), options);
  }

  private async createSession(
    resumeRef: string | null,
    options: SessionOptions
  ): Promise<AgentSession> {
    if (!options.cwd || !path.isAbsolute(options.cwd)) {
      throw new RuntimeError(
        'ACP_CWD_INVALID',
        '会话工作目录必须是绝对路径（PathGuard 由上层校验）'
      );
    }
    const command = await this.requireCommand();
    const connection = new AcpConnection({
      command,
      args: this.args,
      env: this.env,
      cwd: options.cwd,
    });
    let session: AcpSession | null = null;

    // 先声明早到通知缓冲，避免 session/new 的即时通知落在 TDZ 上
    const sessionEarlyStash: Array<{
      method: string;
      params: Record<string, unknown>;
    }> = [];
    connection.onNotification = (method, params) => {
      if (session) session.handleNotification(method, params);
      else sessionEarlyStash.push({ method, params });
    };
    connection.onRequest = async (method, params, id) => {
      if (!session) {
        throw new Error('ACP 会话尚未建立，已拒绝客户端请求');
      }
      return session.handleServerRequest(method, params, id);
    };

    try {
      const initResult = await connection.request(
        'initialize',
        buildInitializeParams(),
        15000
      );

      let sessionResult: Record<string, unknown>;
      let resumeMethod: 'new' | 'resume' | 'load' = 'new';
      if (resumeRef) {
        const resumed = await this.resumeWithFallback(
          connection,
          resumeRef,
          options
        );
        sessionResult = resumed.result;
        resumeMethod = resumed.method;
      } else {
        sessionResult = await connection.request(
          'session/new',
          {
            cwd: options.cwd,
            mcpServers: options.mcpServers ?? [],
          },
          15000
        );
      }

      const sessionId =
        resumeRef ?? String(sessionResult.sessionId ?? '').trim();
      if (!sessionId) {
        throw new RuntimeError(
          'ACP_SESSION_ID_MISSING',
          'ACP 会话未返回有效的 sessionId，无法持久绑定'
        );
      }

      session = new AcpSession({
        runtime: this,
        connection,
        sessionId,
        cwd: options.cwd,
        options,
        initResult,
        sessionResult,
        resumeMethod,
        initialCommands: extractInitialCommands(sessionResult),
        toolProxy: this.toolProxy,
      });
      for (const item of sessionEarlyStash) {
        session.stashEarlyNotification(item.method, item.params);
      }
      session.flushEarlyNotifications();

      // 首轮拿到原生 ID 后尽早回调持久化，避免 Worker 重启后丢失绑定
      if (options.onExternalRef) {
        try {
          await options.onExternalRef(sessionId);
        } catch (err) {
          throw new RuntimeError(
            'EXTERNAL_REF_SAVE_FAILED',
            `原生会话 ID 持久化失败：${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // 草稿里已选的模型/档位必须在首轮前真实透传；未声明的档位跳过并留给目录展示
      await session.applyInitialOptions();
      await session.listCapabilities();
      return session;
    } catch (err) {
      await connection.killTree();
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError(
        'ACP_SESSION_OPEN_FAILED',
        `ACP 会话建立失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /** 先 session/resume，再 session/load；两者都不支持或会话不存在时显式报错 */
  private async resumeWithFallback(
    connection: AcpConnection,
    ref: string,
    options: SessionOptions
  ): Promise<{ result: Record<string, unknown>; method: 'resume' | 'load' }> {
    const params = {
      sessionId: ref,
      cwd: options.cwd,
      mcpServers: options.mcpServers ?? [],
    };
    let resumeError: unknown;
    try {
      const result = await connection.request('session/resume', params, 15000);
      return { result, method: 'resume' };
    } catch (err) {
      resumeError = err;
    }

    let loadError: unknown;
    try {
      const result = await connection.request('session/load', params, 30000);
      return { result, method: 'load' };
    } catch (err) {
      loadError = err;
    }

    const notFound =
      isSessionNotFound(resumeError) || isSessionNotFound(loadError);
    if (notFound) {
      throw new RuntimeError(
        'ACP_SESSION_NOT_FOUND',
        `ACP 原生会话 ${ref} 不存在或已失效，无法恢复；请确认绑定或由用户选择新建会话`
      );
    }
    if (isMethodUnsupported(resumeError) && isMethodUnsupported(loadError)) {
      throw new RuntimeError(
        'ACP_SESSION_RESUME_UNSUPPORTED',
        '当前 ACP 实现不支持 session/resume 或 session/load，无法恢复原会话'
      );
    }
    throw new RuntimeError(
      'ACP_SESSION_RESUME_FAILED',
      `ACP 会话恢复失败：${errorText(loadError) || errorText(resumeError)}`
    );
  }

  public async listCapabilities(options?: {
    cwd?: string;
    refresh?: boolean;
  }): Promise<CodeAgentCapabilitiesDto> {
    if (
      !options?.refresh &&
      this.lastCapabilities &&
      Date.now() - this.lastCapabilitiesAt < 60_000
    ) {
      return this.lastCapabilities;
    }

    const emptyFallback = (reason: string): CodeAgentCapabilitiesDto =>
      buildDefaultCapabilities({
        agentId: this.id,
        runtimeKind: this.runtimeKind,
        implementation: this.implementation,
        providerLabel: this.providerLabel,
        reason,
      });

    let command: string;
    try {
      command = await this.requireCommand();
    } catch (err) {
      return emptyFallback(
        err instanceof Error ? err.message : this.unavailableReason()
      );
    }

    const connection = new AcpConnection({
      command,
      args: this.args,
      env: this.env,
      cwd: options?.cwd ?? process.cwd(),
    });
    let sessionId = '';
    try {
      const initResult = await connection.request(
        'initialize',
        buildInitializeParams(),
        15000
      );
      let sessionResult: Record<string, unknown> = {};
      let commands: Array<{ name?: string; description?: string }> = [];
      try {
        // 模型与 configOptions 通常只在 session/new 返回；必须临时建会话再关闭
        const newResult = await connection.request(
          'session/new',
          { cwd: options?.cwd ?? process.cwd(), mcpServers: [] },
          8000
        );
        sessionResult = asRecord(newResult) ?? {};
        sessionId = asString(sessionResult.sessionId) ?? '';
        commands = extractInitialCommands(sessionResult);
      } catch (error) {
        // session/new 失败时保留 initialize 的声明，并把原因附到能力目录
        sessionResult = {
          configOptions:
            asRecord(initResult)?.configOptions ?? undefined,
          probeError: errorText(error),
        };
      }
      const capabilities = buildAcpCapabilities({
        agentId: this.id,
        runtimeKind: this.runtimeKind,
        implementation: this.implementation,
        providerLabel: this.providerLabel,
        initResult: asRecord(initResult) ?? {},
        sessionResult,
        commands,
        resumeMethod: 'new',
      });
      if (this.id === 'agy' && capabilities.models.length === 0) {
        const agyModels = await runAgyCliModels(
          options?.cwd ?? process.cwd()
        );
        if (agyModels.length > 0) {
          capabilities.models = agyModels;
          capabilities.reason = undefined;
          if (capabilities.catalog) {
            capabilities.catalog.note = 'ACP 未返回模型，回退 agy models';
          }
        }
      }
      if (
        capabilities.models.length === 0 &&
        capabilities.modes.length === 0
      ) {
        capabilities.reason =
          capabilities.reason ??
          asString(sessionResult.probeError) ??
          '会话未声明模型/模式，打开会话后可刷新能力目录';
      }
      this.lastCapabilities = capabilities;
      this.lastCapabilitiesAt = Date.now();
      return capabilities;
    } catch (err) {
      return emptyFallback(
        `ACP 能力探测失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      if (sessionId) {
        await connection
          .request('session/close', { sessionId }, 3000)
          .catch(() => undefined);
      }
      await connection.killTree();
    }
  }
}

function errorText(err: unknown): string {
  if (!err) return '';
  return err instanceof Error ? err.message : String(err);
}

/** session/new 结果里可能直接带 commands（兼容实现），先纳入能力目录 */
function extractInitialCommands(
  sessionResult: Record<string, unknown>
): Array<{ name?: string; description?: string }> {
  if (!Array.isArray(sessionResult.commands)) return [];
  return sessionResult.commands.filter(
    (item): item is { name?: string; description?: string } =>
      item !== null && typeof item === 'object'
  );
}


