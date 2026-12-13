/**
 * JSONL JSON-RPC 2.0 子进程传输（packages/worker）
 * 职责：为 Codex app-server 等原生运行时提供行缓冲收发、请求/响应匹配、
 * 通知与 server 请求分流、stderr 限长、进程树回收与待响应请求上限保护。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { RuntimeError } from './types.js';

/** stderr 最多保留 64KB，既保留排障信息又避免无界增长 */
const STDERR_LIMIT = 64 * 1024;

export interface JsonlRpcClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** 普通请求默认超时；审批等 server 请求不走这里，永不由本层超时 */
  requestTimeoutMs?: number;
  /** 待响应请求上限，防止异常 provider 拖垮内存 */
  maxPendingRequests?: number;
}

/** provider 主动推送的通知（无 id） */
export interface JsonlNotification {
  method: string;
  params: Record<string, unknown>;
}

/** provider 向客户端发起的请求（有 id），例如审批/提问 */
export interface JsonlServerRequest extends JsonlNotification {
  id: number | string;
}

export type JsonlNotificationHandler = (notification: JsonlNotification) => void;
export type JsonlServerRequestHandler = (
  request: JsonlServerRequest
) => unknown | Promise<unknown>;
export type JsonlExitHandler = (reason: string) => void;

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface JsonlRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/** 只接受对象 params；数组或其他形态统一按空对象处理，避免下游类型分叉 */
function asParams(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 通过 stdio 与子进程交换 JSONL JSON-RPC 2.0 消息。
 * - Windows 下 .cmd/.bat 统一经 cmd.exe 启动，避免 shell 注入；
 * - close 时尽力回收整个进程树；
 * - server 请求回调返回即回写结果，抛错则回写错误，绝不静默吞掉。
 */
export class JsonlRpcClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rl: readline.Interface;
  private readonly requestTimeoutMs: number;
  private readonly maxPendingRequests: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly notificationHandlers = new Set<JsonlNotificationHandler>();
  private readonly exitHandlers = new Set<JsonlExitHandler>();
  private readonly exitWaiters = new Set<() => void>();
  private serverRequestHandler: JsonlServerRequestHandler | null = null;
  private stderrBuffer = '';
  private nextId = 1;
  private closed = false;
  private exited = false;

  constructor(options: JsonlRpcClientOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.maxPendingRequests = options.maxPendingRequests ?? 64;

    const args = options.args ?? [];
    const env: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}) };
    const isWinCmd =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(options.command);

    this.child = isWinCmd
      ? spawn('cmd.exe', ['/d', '/s', '/c', options.command, ...args], {
          cwd: options.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn(options.command, args, {
          cwd: options.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          // POSIX 下使用独立进程组，close 时可整组回收
          detached: process.platform !== 'win32',
        });

    this.rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    });
    this.rl.on('line', (line) => this.handleLine(line));

    // 进程退出瞬间管道可能触发 EPIPE，全部吞掉避免击穿 Worker 主进程
    this.child.stdin.on('error', () => {
      // 忽略已关闭管道
    });
    this.child.stdout.on('error', () => {
      // 忽略已关闭管道
    });
    this.child.stderr.on('error', () => {
      // 忽略已关闭管道
    });

    // 持续排空 stderr，既防 64KB 管道阻塞，又只保留前 64KB 供报错
    this.child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (this.stderrBuffer.length < STDERR_LIMIT) {
        const remain = STDERR_LIMIT - this.stderrBuffer.length;
        this.stderrBuffer += text.slice(0, remain);
      }
    });

    this.child.on('error', (err) => {
      this.markExited(`无法启动 JSONL RPC 进程：${err.message}`);
    });
    this.child.on('exit', (code, signal) => {
      this.markExited(
        `JSONL RPC 进程已退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`
      );
    });
    this.child.on('close', (code, signal) => {
      this.markExited(
        `JSONL RPC 进程已关闭（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`
      );
    });
  }

  /** 发送请求并按 id 等待响应；超时/上限/关闭均抛显式 RuntimeError */
  public request<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<T> {
    if (!this.isAlive()) {
      return Promise.reject(
        new RuntimeError('JSONL_RPC_CLOSED', `JSONL RPC 已关闭，无法发送 ${method}`)
      );
    }
    if (this.pending.size >= this.maxPendingRequests) {
      return Promise.reject(
        new RuntimeError(
          'JSONL_RPC_PENDING_LIMIT',
          `JSONL RPC 待响应请求超过上限（${this.maxPendingRequests}），已拒绝 ${method}`
        )
      );
    }

    const id = this.nextId;
    this.nextId += 1;
    const key = String(id);

    return new Promise<T>((resolve, reject) => {
      const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs;
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (effectiveTimeout > 0) {
        timer = setTimeout(() => {
          if (!this.pending.has(key)) return;
          this.pending.delete(key);
          reject(
            new RuntimeError(
              'JSONL_RPC_TIMEOUT',
              `${method} 请求超时（${effectiveTimeout}ms）`
            )
          );
        }, effectiveTimeout);
        timer.unref?.();
      }

      this.pending.set(key, {
        method,
        timer,
        resolve: (value) => resolve(value as T),
        reject,
      });

      const written = this.write({ jsonrpc: '2.0', id, method, params });
      if (!written) {
        const waiter = this.pending.get(key);
        this.pending.delete(key);
        if (waiter?.timer) clearTimeout(waiter.timer);
        reject(
          new RuntimeError('JSONL_RPC_CLOSED', `JSONL RPC 已关闭，${method} 未发送`)
        );
      }
    });
  }

  /** 发送通知（无 id），进程已退出时静默丢弃 */
  public notify(method: string, params: Record<string, unknown> = {}): boolean {
    return this.write({ jsonrpc: '2.0', method, params });
  }

  /** 订阅 provider 通知；返回取消订阅函数 */
  public onNotification(handler: JsonlNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  /** 注册 provider 发起请求的处理器；同一连接只保留一个处理器 */
  public onServerRequest(handler: JsonlServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  /** 订阅进程退出；返回取消订阅函数 */
  public onExit(handler: JsonlExitHandler): () => void {
    this.exitHandlers.add(handler);
    return () => {
      this.exitHandlers.delete(handler);
    };
  }

  /** 进程是否仍可收发协议消息 */
  public isAlive(): boolean {
    return (
      !this.closed &&
      !this.exited &&
      this.child.exitCode === null &&
      !this.child.killed &&
      this.child.stdin.writable
    );
  }

  /** 已采集的 stderr 尾部（最多 64KB） */
  public getStderr(): string {
    return this.stderrBuffer;
  }

  /** B2-4：底层子进程 PID；用于 Worker 进程注册表登记与崩溃对账 */
  public get pid(): number | null {
    return this.child.pid ?? null;
  }

  /** 关闭连接并尽力回收整个进程树；可重复调用 */
  public async close(): Promise<void> {
    if (this.closed) {
      await this.waitForExit(300);
      return;
    }
    this.closed = true;
    this.rejectAllPending(
      new RuntimeError('JSONL_RPC_CLOSED', 'JSONL RPC 客户端已关闭')
    );
    this.rl.close();
    try {
      this.child.stdin.end();
    } catch {
      // 进程可能已退出，忽略
    }
    this.killProcessTree();
    await this.waitForExit(1500);
    this.rl.close();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message: JsonlRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonlRpcMessage;
    } catch {
      // 非 JSON 输出不属于协议，直接忽略并继续读取后续行
      return;
    }
    if (!message || typeof message !== 'object') return;

    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method === 'string') {
      this.dispatchServerRequest(message);
      return;
    }
    if (hasId && typeof message.method !== 'string') {
      this.resolvePending(message);
      return;
    }
    if (typeof message.method === 'string') {
      this.dispatchNotification({
        method: message.method,
        params: asParams(message.params),
      });
    }
  }

  private resolvePending(message: JsonlRpcMessage): void {
    const key = String(message.id);
    const waiter = this.pending.get(key);
    if (!waiter) return;
    this.pending.delete(key);
    if (waiter.timer) clearTimeout(waiter.timer);

    if (message.error) {
      const code = message.error.code ?? -32000;
      waiter.reject(
        new RuntimeError(
          'JSONL_RPC_ERROR',
          `${waiter.method} 失败（${code}）：${message.error.message ?? '未知错误'}`
        )
      );
      return;
    }
    waiter.resolve(message.result ?? {});
  }

  private dispatchNotification(notification: JsonlNotification): void {
    for (const handler of [...this.notificationHandlers]) {
      try {
        handler(notification);
      } catch {
        // 单个通知处理器异常不得击穿协议循环
      }
    }
  }

  private dispatchServerRequest(message: JsonlRpcMessage): void {
    const handler = this.serverRequestHandler;
    const request: JsonlServerRequest = {
      id: message.id as number | string,
      method: message.method as string,
      params: asParams(message.params),
    };

    if (!handler) {
      this.write({
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32601,
          message: `未注册 server 请求处理器：${request.method}`,
        },
      });
      return;
    }

    void (async () => {
      try {
        const result = await handler(request);
        this.write({ jsonrpc: '2.0', id: request.id, result: result ?? null });
      } catch (error) {
        this.write({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32000, message: errorText(error) },
        });
      }
    })();
  }

  private write(payload: Record<string, unknown>): boolean {
    if (!this.isAlive()) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [, waiter] of this.pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }

  private markExited(reason: string): void {
    if (this.exited) return;
    this.exited = true;
    this.rl.close();
    const detail = this.stderrBuffer.trim()
      ? `${reason}；stderr：${this.stderrBuffer.trim().slice(-400)}`
      : reason;
    this.rejectAllPending(new RuntimeError('JSONL_RPC_EXITED', detail));
    for (const handler of [...this.exitHandlers]) {
      try {
        handler(detail);
      } catch {
        // 退出回调异常不得影响清理
      }
    }
    for (const waiter of [...this.exitWaiters]) {
      try {
        waiter();
      } catch {
        // 忽略
      }
    }
    this.exitWaiters.clear();
  }

  private waitForExit(timeoutMs: number): Promise<void> {
    if (this.exited || this.child.exitCode !== null) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.exitWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.exitWaiters.add(finish);
    });
  }

  private killProcessTree(): void {
    const pid = this.child.pid;
    if (!pid || this.child.exitCode !== null) return;

    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => {
          try {
            this.child.kill();
          } catch {
            // 已退出
          }
        });
      } catch {
        try {
          this.child.kill();
        } catch {
          // 已退出
        }
      }
      return;
    }

    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // 非独立进程组时退回普通 kill
    }
    try {
      this.child.kill('SIGKILL');
    } catch {
      // 已退出
    }
  }
}
