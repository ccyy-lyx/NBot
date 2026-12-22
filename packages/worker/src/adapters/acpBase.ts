/**
 * 7 大外部代码助手统一 ProviderAdapter 与标准 ACP v1 JSON-RPC 2.0 传输基座（packages/worker）
 * 职责：
 * 1) 统一 CodingAgentAdapter 契约（detect + runTurn）；
 * 2) 对齐标准 ACP v1 线协议（initialize / session/new(mcpServers:[]) / session/prompt(ContentBlock[]) /
 *    session/update / session/request_permission(outcome) / fs/write_text_file / terminal/create）；
 * 3) 仅对 fs/write_text_file & fs/delete_file 由网关落盘，session/request_permission 仅放行权限绝不空写磁盘；
 * 4) CLI 降级严格锁死只读参数、全部通过 stdin 传递 Prompt（彻底消除 Windows cmd.exe 参数注入）、
 *    排空 stderr、核验退出码并在 spawn error / abort 时安全回收子进程。
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import type {
  ApprovalDecision,
  CodeAgentId,
  CodeAgentStatusDto,
  CodeApprovalActionType,
} from '@nbot/shared';

const execFileAsync = promisify(execFile);

/** 本地 Worker 向上汇报的统一事件流 */
export interface WorkerTurnEvent {
  kind: 'thought' | 'text' | 'tool_call' | 'diff' | 'approval_request' | 'done' | 'error';
  content: string;
  targetPath?: string;
  diffText?: string;
  commandText?: string;
  workerReqId?: string;
  actionType?: CodeApprovalActionType;
  externalSessionRef?: string;
}

/** 敏感操作审批回调：挂起等待主人远程 approve/reject/abort（S10 接入永久等待 ApprovalGate） */
export type SensitiveOpHandler = (op: {
  sessionId: string;
  actionType: CodeApprovalActionType;
  targetPath?: string;
  newContent?: string;
  commandText?: string;
  /** 仅 fs/write_text_file 与 fs/delete_file 为 true；session/request_permission 为 false（仅审批放行，绝不由网关空写磁盘） */
  applyFileChangeOnApprove?: boolean;
}) => Promise<ApprovalDecision>;

export interface AgentTurnContext {
  sessionId: string;
  cwd: string;
  prompt: string;
  rawUserPrompt: string;
  workflowSkill: string;
  signal: AbortSignal;
  /** 适配器确认本轮输入已被外部助手接收时调用；回调失败不得改写本轮结果 */
  onAccepted?: () => void | Promise<void>;
  /** 可选：敏感操作拦截审批网关（未批准前绝不修改磁盘或执行命令） */
  requestApproval?: SensitiveOpHandler;
}

export interface CodingAgentAdapter {
  readonly id: CodeAgentId;
  readonly displayName: string;
  readonly preferredTransport: 'acp' | 'cli';
  detect(): Promise<CodeAgentStatusDto>;
  runTurn(ctx: AgentTurnContext): AsyncIterable<WorkerTurnEvent>;
}

/** 探测本机命令行工具是否存在及版本号（跨 Windows/macOS/Linux，不使用 shell: true） */
export async function detectBinary(
  commands: string[],
  versionArgs: string[] = ['--version']
): Promise<{
  found: boolean;
  command?: string;
  version?: string;
  reason?: string;
  source?: 'path' | 'store' | 'desktop';
}> {
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
  for (const cmd of commands) {
    try {
      const { stdout } = await execFileAsync(lookupCmd, [cmd], { timeout: 3000 });
      const resolvedLines = stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      // Windows 的 where 会同时列出 npm 的无扩展名 shim 与 .cmd 包装；
      // 无扩展名 shim 不能被 spawn，必须优先选择真实可执行文件，否则 Codex app-server 启动即退出。
      const candidates =
        process.platform === 'win32'
          ? rankCommandCandidates(resolvedLines)
          : resolvedLines.slice(0, 1);
      const resolved = candidates[0];
      if (!resolved) continue;

      let version: string | undefined;
      try {
        const isCmdScript =
          process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved);
        const ver = isCmdScript
          ? await execFileAsync('cmd.exe', ['/d', '/s', '/c', resolved, ...versionArgs], {
              timeout: 3000,
            })
          : await execFileAsync(resolved, versionArgs, { timeout: 3000 });
        version = (ver.stdout || ver.stderr || '').trim().split(/\r?\n/)[0]?.slice(0, 64);
      } catch {
        version = 'installed';
      }
      return { found: true, command: resolved, version, source: 'path' };
    } catch {
      // 继续检查下一个候选命令名
    }
  }

  // M1 S25：Windows 桌面安装包/Store 版通常不在 PATH；PATH 失败后补查已知安装路径。
  if (process.platform === 'win32') {
    for (const cmd of commands) {
      for (const candidate of windowsDesktopInstallCandidates(cmd)) {
        if (!fs.existsSync(candidate)) continue;
        let version: string | undefined;
        try {
          const ver = await execFileAsync(candidate, versionArgs, { timeout: 3000 });
          version = (ver.stdout || ver.stderr || '')
            .trim()
            .split(/\r?\n/)[0]
            ?.slice(0, 64);
        } catch {
          version = 'installed';
        }
        return {
          found: true,
          command: candidate,
          version,
          source: candidate.toLowerCase().includes('windowsapps')
            ? 'store'
            : 'desktop',
        };
      }
    }
  }

  return {
    found: false,
    reason: `本机未检测到可用命令（${commands.join(' / ')}）`,
  };
}

/**
 * Windows 桌面安装包/Store 版 CLI 的已知安装位置。
 * 纯函数导出便于测试；不存在的路径会在 detectBinary 中跳过。
 */
export function windowsDesktopInstallCandidates(
  command: string,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const local = env.LOCALAPPDATA?.trim();
  const programFiles = env.ProgramFiles?.trim();
  if (!local && !programFiles) return [];
  const lower = command.toLowerCase();
  const candidates: string[] = [];
  const push = (p: string | undefined) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  if (lower.includes('codex')) {
    if (local) {
      push(path.join(local, 'Microsoft', 'WindowsApps', 'codex.exe'));
      push(path.join(local, 'Programs', 'codex', 'codex.exe'));
    }
    if (programFiles) push(path.join(programFiles, 'Codex', 'codex.exe'));
  }
  if (lower.includes('opencode')) {
    if (local) {
      push(path.join(local, 'Programs', 'opencode', 'opencode.exe'));
      push(path.join(local, 'opencode', 'opencode.exe'));
    }
    if (programFiles) push(path.join(programFiles, 'OpenCode', 'opencode.exe'));
  }
  return candidates;
}

/**
 * 按「能否被 child_process 直接启动」给候选路径排序：
 * exe > cmd/bat > com > 其他扩展名 > 无扩展名（npm bash shim 常见） > ps1。
 * 纯函数，便于跨平台单测；仅 Windows 的 where 多行输出会用到。
 */
export function rankCommandCandidates(paths: string[]): string[] {
  const score = (candidate: string): number => {
    const ext = path.extname(candidate).toLowerCase();
    if (ext === '.exe') return 0;
    if (ext === '.cmd' || ext === '.bat') return 1;
    if (ext === '.com') return 2;
    if (ext === '.ps1') return 5;
    return ext ? 3 : 4;
  };
  return [...new Set(paths)].sort((a, b) => score(a) - score(b));
}

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export interface AcpSpawnSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** 从标准 ACP v1 session/update 通知提取文本与事件类型（同时兼容简化 Mock 格式） */
function parseSessionUpdate(params: Record<string, unknown>): WorkerTurnEvent | null {
  const upd = params.update as Record<string, unknown> | undefined;
  if (upd && typeof upd === 'object') {
    const kindTag = String(upd.sessionUpdate ?? '');
    const contentBlock = upd.content as { text?: string } | string | undefined;
    const textVal =
      typeof contentBlock === 'string'
        ? contentBlock
        : typeof contentBlock?.text === 'string'
          ? contentBlock.text
          : typeof upd.title === 'string'
            ? upd.title
            : '';
    if (kindTag === 'agent_thought_chunk' || kindTag === 'thought') {
      return textVal ? { kind: 'thought', content: textVal } : null;
    }
    if (kindTag === 'tool_call' || kindTag === 'tool_call_update') {
      return {
        kind: 'tool_call',
        content: textVal || String(upd.toolCallId ?? '工具调用'),
      };
    }
    if (textVal) {
      return { kind: 'text', content: textVal };
    }
    return null;
  }

  const updateKind = String(params.kind ?? 'text');
  const content = String(params.content ?? params.text ?? '');
  if (updateKind === 'thought') {
    return content ? { kind: 'thought', content } : null;
  }
  if (updateKind === 'tool_call') {
    return {
      kind: 'tool_call',
      content,
      targetPath:
        typeof params.targetPath === 'string' ? params.targetPath : undefined,
    };
  }
  return content ? { kind: 'text', content } : null;
}

/** 从标准 ACP session/request_permission 的 options 数组中选出批准项 optionId */
function pickApproveOptionId(params: Record<string, unknown>): string {
  const opts = params.options;
  if (Array.isArray(opts)) {
    const preferred = opts.find(
      (o) =>
        o &&
        typeof o === 'object' &&
        ((o as { kind?: string }).kind === 'allow_once' ||
          (o as { kind?: string }).kind === 'allow_always')
    ) as { optionId?: string } | undefined;
    if (preferred?.optionId) return preferred.optionId;
    const first = opts[0] as { optionId?: string } | undefined;
    if (first?.optionId) return first.optionId;
  }
  return 'allow_once';
}

/**
 * 标准 ACP v1 JSON-RPC 2.0 over stdio 通用执行器：
 * - 发送标准 initialize(clientCapabilities) -> session/new(mcpServers:[]) -> session/prompt(ContentBlock[])；
 * - 拦截 fs/write_text_file、fs/delete_file、terminal/create、session/request_permission；
 * - 严格区分直接落盘型 RPC（applyFileChangeOnApprove=true）与权限放行型 RPC（applyFileChangeOnApprove=false）。
 */
export async function* runAcpStdioTurn(
  spec: AcpSpawnSpec,
  ctx: AgentTurnContext
): AsyncIterable<WorkerTurnEvent> {
  if (ctx.signal.aborted) {
    return;
  }

  const isWinCmd =
    process.platform === 'win32' && /\.(cmd|bat)$/i.test(spec.command);
  const child: ChildProcessWithoutNullStreams = isWinCmd
    ? spawn('cmd.exe', ['/d', '/s', '/c', spec.command, ...spec.args], {
        cwd: ctx.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    : spawn(spec.command, spec.args, {
        cwd: ctx.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

  const eventQueue: WorkerTurnEvent[] = [];
  let notifyQueue: (() => void) | null = null;
  const wakeQueue = () => {
    const fn = notifyQueue;
    notifyQueue = null;
    fn?.();
  };
  let finished = false;
  let nextRpcId = 1;
  const pendingRpc = new Map<
    number,
    { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  const pushEvent = (ev: WorkerTurnEvent) => {
    eventQueue.push(ev);
    wakeQueue();
  };

  const sendJsonRpc = (payload: Record<string, unknown>) => {
    if (!child.stdin.writable || child.killed) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  };

  const callRpc = (method: string, params: Record<string, unknown>) => {
    const id = nextRpcId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pendingRpc.set(id, { resolve, reject });
      sendJsonRpc({ id, method, params });
    });
  };

  const onAbort = () => {
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill();
      }
    } catch {
      // 忽略已退出子进程
    }
    for (const [, waiter] of pendingRpc) {
      waiter.reject(new Error('任务已被用户中止'));
    }
    pendingRpc.clear();
    finished = true;
    wakeQueue();
  };
  ctx.signal.addEventListener('abort', onAbort, { once: true });

  // 兜底捕获子进程启动失败（ENOENT / EACCES），严禁击穿 Worker 主进程
  child.on('error', (err) => {
    for (const [, waiter] of pendingRpc) {
      waiter.reject(new Error(`无法启动外部代码助手进程：${err.message}`));
    }
    pendingRpc.clear();
    if (!ctx.signal.aborted) {
      pushEvent({
        kind: 'error',
        content: `外部代码助手启动失败：${err.message}`,
      });
    }
    finished = true;
    wakeQueue();
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      pushEvent({ kind: 'text', content: trimmed });
      return;
    }

    if (msg.id !== undefined && !msg.method) {
      const idNum = Number(msg.id);
      const waiter = pendingRpc.get(idNum);
      if (waiter) {
        pendingRpc.delete(idNum);
        if (msg.error) {
          waiter.reject(new Error(msg.error.message || 'ACP RPC error'));
        } else {
          waiter.resolve(msg.result ?? {});
        }
      }
      return;
    }

    if (msg.method === 'session/update' && msg.params) {
      const ev = parseSessionUpdate(msg.params);
      if (ev) pushEvent(ev);
      return;
    }

    // 拦截外部助手发起的敏感操作权限回调（强制挂起等待主人远程审批）
    if (
      msg.id !== undefined &&
      (msg.method === 'fs/write_text_file' ||
        msg.method === 'fs/delete_file' ||
        msg.method === 'terminal/create' ||
        msg.method === 'session/request_permission')
    ) {
      const rpcId = msg.id;
      const method = msg.method;
      const p = msg.params ?? {};
      const toolCall = (p.toolCall as Record<string, unknown> | undefined) ?? {};
      const isDirectFsOp =
        method === 'fs/write_text_file' || method === 'fs/delete_file';

      const actionType: CodeApprovalActionType =
        method === 'fs/delete_file'
          ? 'file_delete'
          : method === 'terminal/create'
            ? 'terminal_exec'
            : p.actionType === 'file_delete' || p.actionType === 'terminal_exec'
              ? p.actionType
              : toolCall.kind === 'execute'
                ? 'terminal_exec'
                : toolCall.kind === 'delete'
                  ? 'file_delete'
                  : 'file_write';

      const targetPath =
        typeof p.path === 'string'
          ? p.path
          : typeof p.targetPath === 'string'
            ? p.targetPath
            : typeof toolCall.title === 'string' && actionType !== 'terminal_exec'
              ? toolCall.title
              : undefined;
      const newContent =
        typeof p.content === 'string' ? p.content : undefined;
      const commandText =
        typeof p.command === 'string'
          ? p.command
          : typeof p.commandText === 'string'
            ? p.commandText
            : typeof toolCall.title === 'string' && actionType === 'terminal_exec'
              ? toolCall.title
              : undefined;

      void (async () => {
        try {
          const decision: ApprovalDecision = ctx.requestApproval
            ? await ctx.requestApproval({
                sessionId: ctx.sessionId,
                actionType,
                targetPath,
                newContent,
                commandText,
                // 仅直接文件 RPC 由网关写盘；session/request_permission 仅返授权决议绝不空写覆盖
                applyFileChangeOnApprove: isDirectFsOp,
              })
            : 'reject';

          if (method === 'session/request_permission') {
            if (decision === 'approve') {
              const optionId = pickApproveOptionId(p);
              sendJsonRpc({
                id: rpcId,
                result: {
                  outcome: { outcome: 'selected', optionId },
                  granted: true,
                },
              });
            } else {
              sendJsonRpc({
                id: rpcId,
                result: {
                  outcome: { outcome: 'cancelled' },
                  granted: false,
                },
              });
              if (decision === 'abort') {
                onAbort();
              }
            }
          } else if (decision === 'approve') {
            sendJsonRpc({ id: rpcId, result: { granted: true, outcome: 'approved' } });
          } else {
            sendJsonRpc({
              id: rpcId,
              result: {
                granted: false,
                outcome: decision,
                message:
                  decision === 'abort'
                    ? '主人已中止整个任务'
                    : '主人已拒绝本次敏感操作，请勿修改文件',
              },
            });
            if (decision === 'abort') {
              onAbort();
            }
          }
        } catch (err) {
          sendJsonRpc({
            id: rpcId,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : 'Approval interrupted',
            },
          });
        }
      })();
    }
  });

  const stderrChunks: string[] = [];
  child.stderr.on('data', (chunk) => {
    if (stderrChunks.length < 64) {
      stderrChunks.push(String(chunk));
    }
  });

  const exitPromise = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      for (const [, waiter] of pendingRpc) {
        waiter.reject(
          new Error(
            stderrChunks.join('').trim() ||
              `ACP 代理进程意外退出（退出码 ${code ?? 'unknown'}）`
          )
        );
      }
      pendingRpc.clear();
      finished = true;
      wakeQueue();
      resolve();
    });
  });

  // 驱动标准 ACP v1 状态机：initialize -> session/new(mcpServers:[]) -> session/prompt(ContentBlock[])
  const driverPromise = (async () => {
    try {
      await callRpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
        clientInfo: { name: 'nbot-worker', version: '0.1.0' },
      });
      const sessionRes = await callRpc('session/new', {
        cwd: ctx.cwd,
        mcpServers: [],
      });
      const extSessionId = String(sessionRes.sessionId ?? ctx.sessionId);
      const promptRes = await callRpc('session/prompt', {
        sessionId: extSessionId,
        prompt: [{ type: 'text', text: ctx.prompt }],
      });
      // 只有本轮 session/prompt 成功返回才证明该输入绑定成功；回执回调失败保持 unknown 不阻断本轮。
      try {
        await ctx.onAccepted?.();
      } catch {
        // 保持未确认送达，由原派发身份对账补证。
      }
      const finalText =
        typeof promptRes.text === 'string' ? promptRes.text : '';
      pushEvent({
        kind: 'done',
        content: finalText,
        externalSessionRef: extSessionId,
      });
    } catch (err) {
      if (!ctx.signal.aborted) {
        pushEvent({
          kind: 'error',
          content: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      finished = true;
      wakeQueue();
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill();
        }
      } catch {
        // 忽略已退出
      }
    }
  })();

  try {
    while (!finished || eventQueue.length > 0) {
      if (eventQueue.length === 0) {
        await new Promise<void>((r) => {
          notifyQueue = r;
        });
        continue;
      }
      const next = eventQueue.shift();
      if (next) {
        yield next;
      }
    }
  } finally {
    ctx.signal.removeEventListener('abort', onAbort);
    rl.close();
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill();
      }
    } catch {
      // 忽略
    }
    await Promise.race([
      exitPromise,
      new Promise<void>((r) => setTimeout(r, 800)),
    ]);
    await driverPromise.catch(() => undefined);
  }
}

/** 构造具备 ACP v1 优先 + 只读安全 stdin CLI 降级的标准适配器工厂，供 7 大外部代码助手共享 */
export function createStandardAcpAdapter(config: {
  id: CodeAgentId;
  displayName: string;
  acpCandidates: Array<{ command: string; args: string[] }>;
  /** 只读降级命令（严格静态参数，Prompt 统一经 stdin 传入，彻底避免 cmd.exe 参数注入与绕过审批改盘） */
  cliFallback?: { command: string; args: string[] };
}): CodingAgentAdapter {
  return {
    id: config.id,
    displayName: config.displayName,
    preferredTransport: 'acp',
    async detect(): Promise<CodeAgentStatusDto> {
      const acpCommands = config.acpCandidates.map((c) => c.command);
      const acpHit = await detectBinary(acpCommands);
      if (acpHit.found) {
        return {
          id: config.id,
          name: config.displayName,
          ready: true,
          version: acpHit.version,
          transport: 'acp',
        };
      }
      if (config.cliFallback) {
        const cliHit = await detectBinary([config.cliFallback.command]);
        if (cliHit.found) {
          return {
            id: config.id,
            name: config.displayName,
            ready: true,
            version: cliHit.version,
            transport: 'cli',
          };
        }
      }
      return {
        id: config.id,
        name: config.displayName,
        ready: false,
        reason: acpHit.reason ?? `本机未安装或未配置 ${config.displayName}`,
        transport: 'acp',
      };
    },
    async *runTurn(ctx: AgentTurnContext): AsyncIterable<WorkerTurnEvent> {
      if (ctx.signal.aborted) {
        return;
      }

      for (const candidate of config.acpCandidates) {
        const hit = await detectBinary([candidate.command]);
        if (hit.found && hit.command) {
          yield* runAcpStdioTurn(
            { command: hit.command, args: candidate.args },
            ctx
          );
          return;
        }
      }

      if (config.cliFallback) {
        const cliHit = await detectBinary([config.cliFallback.command]);
        if (cliHit.found && cliHit.command) {
          const staticArgs = config.cliFallback.args;
          const isWinCmd =
            process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliHit.command);
          const child = isWinCmd
            ? spawn('cmd.exe', ['/d', '/s', '/c', cliHit.command, ...staticArgs], {
                cwd: ctx.cwd,
                stdio: ['pipe', 'pipe', 'pipe'],
              })
            : spawn(cliHit.command, staticArgs, {
                cwd: ctx.cwd,
                stdio: ['pipe', 'pipe', 'pipe'],
              });

          const onAbort = () => {
            try {
              if (child.exitCode === null && !child.killed) {
                child.kill();
              }
            } catch {
              // 忽略
            }
          };
          ctx.signal.addEventListener('abort', onAbort, { once: true });

          let spawnErr: Error | null = null;
          child.on('error', (err) => {
            spawnErr = err;
          });

          // 持续排空 stderr 避免 64KB 管道缓冲死锁
          const stderrChunks: string[] = [];
          child.stderr.on('data', (chunk) => {
            if (stderrChunks.length < 64) {
              stderrChunks.push(String(chunk));
            }
          });

          const exitCodePromise = new Promise<number | null>((resolve) => {
            child.once('exit', (code) => resolve(code));
            child.once('error', () => resolve(-1));
          });

          // 安全通过标准输入 stdin 传递 Prompt，绝不经 cmd.exe 命令行参数拼接防注入
          if (child.stdin.writable) {
            child.stdin.write(`${ctx.prompt}\n`);
            child.stdin.end();
          }

          const outChunks: string[] = [];
          try {
            for await (const chunk of child.stdout) {
              if (ctx.signal.aborted) break;
              const txt = String(chunk);
              outChunks.push(txt);
              yield { kind: 'text', content: txt };
            }
            const exitCode = await exitCodePromise;
            if (ctx.signal.aborted) {
              return;
            }
            if (spawnErr !== null) {
              yield {
                kind: 'error',
                content: `外部助手启动失败：${(spawnErr as Error).message}`,
              };
              return;
            }
            if (exitCode !== 0) {
              const errDetail = stderrChunks.join('').trim().slice(0, 400);
              yield {
                kind: 'error',
                content:
                  errDetail ||
                  `${config.displayName} 只读降级执行异常退出（退出码 ${exitCode ?? 'unknown'}）`,
              };
              return;
            }
            yield { kind: 'done', content: outChunks.join('').trim() };
          } finally {
            ctx.signal.removeEventListener('abort', onAbort);
            try {
              if (child.exitCode === null && !child.killed) {
                child.kill();
              }
            } catch {
              // 忽略
            }
          }
          return;
        }
      }

      yield {
        kind: 'error',
        content: `本机未就绪 ${config.displayName}，请检查安装与登录状态后重试`,
      };
    },
  };
}
