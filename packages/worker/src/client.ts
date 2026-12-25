/**
 * 主力电脑反向长连客户端（packages/worker）
 * 职责：主动向外连接云端 Hub（/ws/worker，零公网端口暴露）、15s 定时心跳上报 7 助手实时探测状态、
 * 守住目录白名单（PathGuard）、并发运行同目录多会话、内存中零污染包装 coding_flow 指令、
 * 处理工作流校验刷新与安全接入，并在断线或停机时秒级中止全部在途任务与挂起审批。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { Readable, Writable } from 'node:stream';
import type {
  ApprovalDecision,
  CodeAgentId,
  CodeAgentStatusDto,
  CodeMcpPolicyDto,
  CodeModelOptionSelection,
  CodePermissionMode,
  CodeWebSearchMode,
  CodeWorkflowMode,
  ContextBlockedProof,
  ContextDeliveryDto,
  ContextExclusionSnapshot,
  RuntimeKind,
  WorkflowItemId,
  WorkflowSkillId,
} from '@nbot/shared';
import {
  createAdapterRegistry,
  detectAllAgents,
  type CodingAgentAdapter,
  type SensitiveOpHandler,
} from './adapters/index.js';
import { ApprovalGate } from './approvalGate.js';
import {
  cleanupEventArtifacts,
  readEventArtifact,
  writeEventArtifact,
} from './eventArtifact.js';
import { loadOrCreateInstallId } from './installIdentity.js';
import { PathGuard, resolveCanonicalPath } from './pathGuard.js';
import { SessionManager } from './runtime/sessionManager.js';
import { createRuntimeRegistry, type RuntimeRegistry } from './runtime/index.js';
import { createDefaultWorkerRuntimes } from './runtime/defaultRegistry.js';
import { refreshClaudeManifest } from './runtime/claudeManifest.js';
import { ContextScanError, probeProjectPathHints, scanSessionContext, type ContextScanIo } from './runtime/contextFiles.js';
import { CodeAgentIdSchema, CodeWorkflowModeSchema, CONTEXT_SCAN_LIMITS, ContextExclusionSnapshotSchema, ContextRevisionSchema,
  ContextScopeKeySchema, UuidSchema, WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL, WORKER_DEVICE_TICKET_HEADER,
  WORKER_PERMIT_FRAMES, WorkerDeviceRegisteredSchema, WorkerPermitChallengeSchema, WorkerPermitGrantSchema,
  WorkflowSkillIdSchema, type WorkerDeviceRegistered, type WorkerRegisterPayload } from '@nbot/shared';
import { resolveMcpServerUrls } from './runtime/mcpServers.js';
import { ProcessRegistry } from './runtime/processRegistry.js';
import {
  DispatchReceiptStore, readDispatchVersion, type DispatchReceipt, type StoredContextDelivery,
  type StoredInjectionReadEvidence,
} from './runtime/dispatchReceiptStore.js';
import {
  createWorktree,
  getWorktreeStatus,
  mergeWorktree,
  removeWorktree,
  type WorktreeCreateResult,
} from './runtime/worktreeManager.js';
import {
  acquireAgentTurn,
  clearAgentSession,
  releaseAgentTurn,
  touchAgentHeartbeat,
  type AgentTurnLock,
} from './runtime/agentConcurrency.js';
import {
  cancelQueuedAgentTurns,
  enqueueAgentTurn,
  pruneAgentQueue,
  takeNextAgentTurn,
  type QueuedAgentTurn,
} from './runtime/agentTurnQueue.js';
import { AttachmentStore } from './runtime/attachments.js';
import {
  fetchGithubWorkflowSnapshot,
  GithubWorkflowError,
} from './runtime/githubWorkflowSource.js';
import { WorkflowBundleMount } from './runtime/workflowBundle.js';
import {
  loadStartupWorkflow,
  makeBuiltinWorkflowState,
  makeGithubWorkflowState,
  makeLocalWorkflowState,
  resolveWorkflowCacheRoot,
  writeActiveWorkflowState,
  type ActiveWorkflowState,
} from './runtime/workflowState.js';
import type {
  AgentEvent,
  AgentRuntime,
  AgentSession,
  ApprovalDecisionInput,
  NativeApprovalRequest,
  NativeQuestionRequest,
  QuestionAnswerInput,
  SessionOptions,
  TurnInput,
} from './runtime/types.js';
import {
  buildWorkflowWrappedPrompt,
  buildWorkflowInjectionPreview,
  injectWorkflowSafely,
  applyWorkflowUpgrade,
  previewWorkflowUpgrade,
  resolveBuiltinCodingFlowDir,
  validateAndLoadWorkflowBundle,
  verifyWorkflowWrappedExclusions,
  WorkflowUpgradeError,
  type LoadedWorkflowBundle,
  type WorkflowWrappedPromptResult,
} from './workflowEngine.js';

export interface WorkerClientOptions {
  hubWsUrl: string;
  /** CLI 模式长期令牌；与 deviceTicketProvider 互斥，设备模式绝不发送 */
  workerToken?: string;
  /**
   * 桌面设备模式：每次建连向仍持有当前身份的壳请求一张一次性连接票。
   * 票只经专用请求头发送，不进 URL/日志；重连必须重新申请新票，不得回退 CLI token。
   */
  deviceTicketProvider?: () => string | Promise<string>;
  /** 收到 Hub 的 worker.registered 确认后回调（桌面壳据此更新本机在线状态） */
  onDeviceRegistered?: (registration: WorkerDeviceRegistered) => void;
  /** 已注册设备连接断开/被替换时回调，壳应立刻清除本机在线标志 */
  onDeviceUnregistered?: () => void;
  nodeKey: string;
  authorizedDirs: string[];
  /** CLI 上显式配置，可用于聊天读取。不会授予 Code 执行权限。 */
  readOnlyDirs?: string[];
  /** M1 S10：安装身份；CLI 缺省从 %NBOT_HOME%/install.json 读取或生成，设备模式必须显式提供 */
  installId?: string;
  /** M1 S10：覆盖 NBOT_HOME（测试隔离用） */
  nbotHome?: string;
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
  /** S1：原生运行时列表（默认由 createDefaultWorkerRuntimes 提供，测试可注入 Mock） */
  runtimes?: AgentRuntime[];
  /** S1：真正空闲回收阈值；默认 30 分钟 */
  idleTimeoutMs?: number;
  /** B2-4：原生会话恢复超时；默认 90 秒 */
  recoveryTimeoutMs?: number;
  /** 测试注入：上下文扫描受限只读 IO，用于精确模拟慢盘、竞态与授权切换。 */
  contextScanIo?: ContextScanIo;
  /** 上下文扫描全局并发上限；默认 2，旧扫描未真实退出前持续占槽。 */
  contextScanConcurrency?: number;
  /**
   * M2/S10：桌面壳私有执行管道（测试注入）。生产设备票模式缺省使用 process.stdin / process.stdout
   * （由 NBOT_WORKER_AUTH_MODE=device-ticket 标识），绝不与 CLI 长令牌模式混用。
   */
  deviceExecutionPipe?: { input: Readable; output: Writable };
  /** M2/S10：本机单调时钟（毫秒），用于执行许可本地截止；默认 performance.now()。 */
  monotonicNow?: () => number;
  /** M2/S10：等待桌面壳执行前登记回执的超时（毫秒），默认 3000。 */
  executionAckTimeoutMs?: number;
}

/** B2-4：恢复超时包装；超时后继续等待原 Promise 以便清理可能迟到的会话 */
function withRecoveryTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`恢复超时（${timeoutMs}ms）`));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 从 Hub 消息里读出模型级档位；非法项直接丢弃，避免把脏数据透传给运行时 */
function readModelOptions(
  value: unknown
): CodeModelOptionSelection[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: CodeModelOptionSelection[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const optionValue = record.value;
    if (!id) continue;
    if (typeof optionValue === 'string' || typeof optionValue === 'boolean') {
      result.push({ id, value: optionValue });
    }
  }
  return result;
}

/** 从 Hub 消息里读出工作流模式；非法值回退 nbot，保持旧客户端行为 */
function readWorkflowMode(value: unknown): CodeWorkflowMode {
  return value === 'native' || value === 'off' ? value : 'nbot';
}

/** 从 Hub 消息里读出联网三态；非法值回退 inherit */
function readWebSearchMode(value: unknown): CodeWebSearchMode {
  return value === 'on' || value === 'off' ? value : 'inherit';
}

/** 从 Hub 消息里读出 MCP 策略；缺省 all，不静默收紧 */
function readMcpPolicy(value: unknown): CodeMcpPolicyDto {
  if (!value || typeof value !== 'object') return { mode: 'all', servers: [] };
  const record = value as Record<string, unknown>;
  return {
    mode: record.mode === 'allowlist' ? 'allowlist' : 'all',
    servers: Array.isArray(record.servers)
      ? record.servers.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

interface HubIncomingMessage {
  type: string;
  reqId?: string;
  method?: string;
  params?: Record<string, unknown>;
  payload?: Record<string, unknown>;
}

interface TurnExecution {
  runId: string;
  controller: AbortController;
  finished: Promise<void>;
}

interface TurnIdentity {
  runId: string;
  clientMsgId?: string;
  dispatchSeq?: string;
}

/** 冻结排除项是否属于当前模式与技能下 NBot 实际可控的附加内容。 */
function applicableContextExclusionId(id: WorkflowItemId, mode: CodeWorkflowMode, skill: WorkflowSkillId): boolean {
  if (mode !== 'nbot' || skill === 'none') return false;
  if (id.startsWith('project.hint:')) return id === 'project.hint:agents' || id === 'project.hint:baseline';
  if (skill === 'auto') return id === 'builtin.entry';
  return id === 'builtin.general' || id === `builtin.skill:${skill}`;
}

/** 按 NBot 决议选择 provider 原生选项；保留 optionId，不伪造 */
function pickNativeOptionId(
  options: Array<{ kind: string; label: string; optionId: string }>,
  decision: ApprovalDecision
): string | null {
  const preferred =
    decision === 'approve'
      ? ['allow_once', 'allow_always']
      : decision === 'reject'
        ? ['reject_once', 'reject_always']
        : ['abort', 'cancel'];
  for (const kind of preferred) {
    const hit = options.find((option) => option.kind === kind);
    if (hit?.optionId) return hit.optionId;
  }
  return options[0]?.optionId ?? null;
}

export class WorkerClient {
  public readonly pathGuard: PathGuard;
  private readonly readGuard: PathGuard;
  private readonly revokedCodeSessions = new Set<string>();
  private readonly revokedCodeProjects = new Set<string>();
  private readonly projectRevocations = new Map<string, Promise<string[]>>();
  private readonly creatingWorktrees = new Map<string, Promise<WorktreeCreateResult>>();
  public readonly approvalGate: ApprovalGate;
  private readonly options: WorkerClientOptions;
  private readonly adapters: Record<CodeAgentId, CodingAgentAdapter>;
  private bundle: LoadedWorkflowBundle;
  private workflowState: ActiveWorkflowState;
  private readonly workflowMount: WorkflowBundleMount;
  private workflowCheckInFlight = false;
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private connected = false;
  /** CLI 长期令牌或设备连接票模式二选一，构造后不可切换 */
  private readonly workerToken: string;
  private readonly deviceTicketProvider: (() => string | Promise<string>) | null;
  /** 当前设备连接经 Hub 确认后的注册凭据；断线/被替换立即清空 */
  private deviceRegistration: WorkerDeviceRegistered | null = null;
  /** 设备模式下等待 worker.registered 的首次连接门；无效确认或提前关闭会拒绝 */
  private readonly pendingDeviceReady = new Map<
    WebSocket,
    { resolve: () => void; reject: (error: Error) => void }
  >();
  /** M1 S10：本安装持久身份，随 hello 上报给 Hub */
  private readonly installId: string;
  private readonly activeTurns = new Map<string, AbortController>();
  private readonly runningBySession = new Map<string, Set<TurnExecution>>();
  private readonly dispatchCommands = new Map<string, Promise<void>>();
  private readonly stoppingEpochs = new Map<string, string>();
  private readonly pendingStopWrites = new Map<string, string>();
  private readonly recoveringSessions = new Map<string, Promise<void>>();
  /** 上下文扫描按 session+scope 独占活跃槽；未真实退出前拒绝同范围叠加并限制全局并发。 */
  private readonly contextScans = new Map<string, { promise: Promise<void>; controller: AbortController }>();
  private readonly contextScanConcurrency: number;
  /** 只在本机记录各权限上次失效的版本，覆盖等待落盘、排队及异步准备窗口。 */
  private readonly permissionEpochs = new Map<string, Record<CodePermissionMode, number>>();
  private expectsAuthorizationSnapshot = false;
  private reconnectAuthorization?: { ready: Promise<void>; release(): void };
  private readonly dispatchReceipts: DispatchReceiptStore;
  /** 同进程活跃轮及近期终态由流重放收口。 */
  private readonly completedDispatchRuns = new Set<string>();
  /** R5：会话当前工作目录，供 worktree.remove 复核本机占用 */
  private readonly sessionCwds = new Map<string, string>();
  /** R6：正在删除的隔离目录（规范化路径），与派活/恢复/入队互斥 */
  private readonly removingWorktrees = new Set<string>();
  /** R8-ENG-6：安装级授权版本（随完整快照/撤权/隔离清理下发）；拒绝迟到的旧版本快照复装已清理目录。 */
  private authorizationVersion = 0;
  /** R8-ENG-6：本机已清理的隔离目录（规范路径），迟到/旧快照与路径别名不得再将其装回授权表。 */
  private readonly removedWorktreeDirs = new Map<string, true>();
  /** R7：正在恢复的目录引用计数，防止恢复启动与清理互相穿插 */
  private readonly recoveringCwds = new Map<string, number>();
  /** B2-2：按 Agent 的活动轮次归属（目前只限制 agy 单活动轮次）；锁带 turnId 防旧轮次误清 */
  private readonly agentActiveSessions = new Map<string, AgentTurnLock>();
  /** B2-2 S3：单活动轮次 Agent 的 FIFO 等待队列（agentId -> 队列） */
  private readonly agentTurnQueues = new Map<string, QueuedAgentTurn[]>();
  /** M1 S3：断线期间暂存持久帧，重连后按原顺序补发；Hub 按 eventId 去重 */
  private readonly replayBuffer: Array<Record<string, unknown>> = [];
  private readonly replayKeys = new Set<string>();
  private static readonly MAX_REPLAY_FRAMES = 2000;
  private lastAgentsStatus: Record<CodeAgentId, CodeAgentStatusDto> | null = null;
  private readonly sessionProjects = new Map<string, string>();
  private readonly sessionPermissionModes = new Map<string, CodePermissionMode>();
  private readonly rulesByProject = new Map<string, Set<string>>();
  private readonly runtimeRegistry: RuntimeRegistry;
  private readonly sessionManager: SessionManager;
  /** B2-4：本安装原生进程所有权 */
  private readonly processRegistry: ProcessRegistry;
  private readonly registeredPids = new Map<string, number | null>();
  /** R1：停止旧进程失败而暂被阻断恢复的会话 */
  private readonly blockedSessions = new Set<string>();
  /** R1：已接收的队列消息（session:clientMsgId -> runId），重发只补回执不重复执行 */
  private readonly acceptedQueueMessages = new Map<string, string>();
  private readonly attachmentStore: AttachmentStore;
  /** 附件 id -> 本机绝对路径；只留在 Worker，不回传 Hub/Web */
  private readonly attachmentPaths = new Map<string, string>();
  private readonly pendingQuestions = new Map<
    string,
    {
      resolve: (answer: QuestionAnswerInput) => void;
      reject: (err: Error) => void;
    }
  >();
  /** 文本/思考流式累计长度；key = sessionId:kind:providerItemId，done/error 清理 */
  private readonly streamOffsets = new Map<string, number>();
  /** M2/S10：桌面壳私有执行管道与本地单调时钟（仅设备票模式使用）。 */
  private executionPipeInput: Readable | null = null;
  private executionPipeOutput: Writable | null = null;
  private executionPipeBuffer = '';
  private readonly monotonicNow: () => number;
  private readonly executionAckTimeoutMs: number;
  private readonly nbotHome: string;
  /** 每次建立新连接即递增；用于丢弃旧连接代的迟到终态/队列输出，避免新旧串线。 */
  private permitGeneration = 0;
  /** 当前连接代的执行许可状态（设备票模式）；首份确认前与任何封代后执行门保持关闭。 */
  private executionPermit: {
    connectionId: string | null;
    armed: boolean;
    armedSequence: number | null;
    armedChallengeId: string | null;
    deadlineAtMs: number | null;
    sealed: boolean;
    lastChallenge: { challengeId: string; sequence: number } | null;
  } = {
    connectionId: null,
    armed: false,
    armedSequence: null,
    armedChallengeId: null,
    deadlineAtMs: null,
    sealed: false,
    lastChallenge: null,
  };
  private executionGateTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingJobAcks = new Map<string, { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }>();
  /** M2/S10：等待原安装补交停工证据的会话；命中时不得以普通 code.abort_ack 代替补证。 */
  private readonly pendingStopEvidenceSessions = new Set<string>();

  constructor(options: WorkerClientOptions) {
    this.options = options;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.executionAckTimeoutMs =
      typeof options.executionAckTimeoutMs === 'number' && Number.isFinite(options.executionAckTimeoutMs)
        ? Math.max(100, Math.floor(options.executionAckTimeoutMs))
        : 3000;
    this.contextScanConcurrency = Math.max(1, Math.floor(options.contextScanConcurrency ?? 2));
    const ticketProvider =
      typeof options.deviceTicketProvider === 'function' ? options.deviceTicketProvider : null;
    const legacyToken = options.workerToken?.trim() ?? '';
    if (ticketProvider && legacyToken) {
      throw new Error('设备连接票模式不得同时提供 CLI 长期令牌');
    }
    if (!ticketProvider && !legacyToken) {
      throw new Error('缺少 CLI Worker 认证令牌或设备连接票提供器');
    }
    if (ticketProvider && !options.installId?.trim()) {
      throw new Error('设备连接票模式必须显式提供 installId');
    }
    this.deviceTicketProvider = ticketProvider;
    this.workerToken = legacyToken;
    // 自动化测试默认使用独立临时 NBOT_HOME，避免并行用例共享进程注册表/安装身份。
    const isolatedTestHome =
      process.env.VITEST && !options.nbotHome && !process.env.NBOT_HOME
        ? path.join(
            os.tmpdir(),
            `nbot-worker-test-${process.pid}-${Math.random().toString(36).slice(2)}`
          )
        : null;
    const nbotHome =
      options.nbotHome ??
      process.env.NBOT_HOME ??
      isolatedTestHome ??
      path.join(os.homedir(), '.nbot');
    this.nbotHome = nbotHome;
    this.installId = ticketProvider
      ? options.installId!.trim()
      : options.installId?.trim() || loadOrCreateInstallId(nbotHome);
    this.dispatchReceipts = new DispatchReceiptStore(nbotHome, this.installId);
    this.processRegistry = new ProcessRegistry({
      nbotHome,
      installId: this.installId,
    });
    this.pathGuard = new PathGuard(options.authorizedDirs);
    this.readGuard = new PathGuard([...options.authorizedDirs, ...(options.readOnlyDirs ?? [])]);
    this.approvalGate = new ApprovalGate({
      pathGuard: this.pathGuard,
      onEmitRequest: (payload) => {
        this.sessionManager?.markApprovalPending(
          payload.sessionId,
          payload.workerReqId
        );
        return this.sendRaw({ type: 'code.approval.requested', payload });
      },
    });
    this.adapters = createAdapterRegistry(options.adapterOverrides);
    // 自动化测试默认不启动真实外部助手；生产/桌面运行使用原生运行时，旧适配器保留回退
    const defaultRuntimes =
      process.env.VITEST && !options.runtimes
        ? []
        : createDefaultWorkerRuntimes({ pathGuard: this.pathGuard });
    this.runtimeRegistry = createRuntimeRegistry(
      options.runtimes ?? defaultRuntimes
    );
    this.sessionManager = new SessionManager({
      idleTimeoutMs: options.idleTimeoutMs,
      onIdleClose: (sessionId) => {
        this.sessionProjects.delete(sessionId);
        this.sessionPermissionModes.delete(sessionId);
        this.sessionCwds.delete(sessionId);
        this.registeredPids.delete(sessionId);
        void this.processRegistry.remove(sessionId);
        this.approvalGate.clearSessionPolicy(sessionId);
      },
    });
    this.attachmentStore = new AttachmentStore();
    this.workflowMount = new WorkflowBundleMount(nbotHome);

    // 启动优先上次成功缓存/本地源目录，失败回退随仓内置；启动过程不联网
    const startup = loadStartupWorkflow({ nbotHome });
    this.bundle = startup.bundle;
    this.workflowState = startup.state;
    // M2/S10：设备票模式挂接壳 ↔ Worker 私有执行管道（CLI 长令牌旧模式不挂接）。
    this.attachExecutionPipe();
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

  /** 当前工作流来源/版本/SHA/检查状态；供 Hub 同步与设置页展示 */
  public getWorkflowState(): ActiveWorkflowState {
    return this.workflowState;
  }

  /** 写盘成功后才切换内存状态；写盘失败抛错，由调用方保留旧 bundle/state */
  private writeWorkflowState(state: ActiveWorkflowState): void {
    writeActiveWorkflowState(state, this.nbotHome);
    this.workflowState = state;
  }

  /** 绑定当前已接受的版本，避免本地源修改或刷新失败后混用旧正文和新资源。 */
  private prepareWorkflowDirectory(bundle: LoadedWorkflowBundle): string {
    const mounted = this.workflowMount.mountedDir;
    if (mounted && path.basename(mounted) === bundle.bundleVersion) {
      const cached = validateAndLoadWorkflowBundle(mounted);
      if (cached.ok && cached.bundle.bundleVersion === bundle.bundleVersion) return mounted;
    }
    const prepared = this.workflowMount.prepare(bundle.sourcePath);
    if (prepared.version !== bundle.bundleVersion) {
      throw new Error('工作流源文件已变化，请刷新工作流后重试');
    }
    return prepared.dir;
  }

  /** 预览和发送共用只读副本、同范围项目提示探测及目录排除规则。 */
  private workflowPromptContext(
    cwd: string, workflowSkill: WorkflowSkillId, workflowMode: CodeWorkflowMode,
    excludedIds: readonly WorkflowItemId[] = [], stillAuthorized?: () => boolean
  ) {
    const enabled = workflowMode === 'nbot' && workflowSkill !== 'none';
    return {
      cwd, workflowSkill, workflowMode, excludedIds, bundle: this.bundle,
      workflowDir: enabled && !excludedIds.length ? this.prepareWorkflowDirectory(this.bundle) : undefined,
      verifiedProjectRules: enabled ? probeProjectPathHints(cwd, this.pathGuard, stillAuthorized) : [],
    };
  }

  private stateWriteError(): GithubWorkflowError {
    return new GithubWorkflowError(
      'GITHUB_WORKFLOW_STATE_WRITE_FAILED',
      '工作流状态写入失败，已保留当前版本'
    );
  }

  /**
   * 从固定 GitHub 仓库手动检查更新：
   * 拉取 → 临时目录 → prepare 写 cf-<hash> 缓存 → 二次校验 → 原子切换内存 → 写 active.json。
   * 失败只更新 lastError/checkedAt，bundle 与版本保持不变。
   */
  public async checkGithubWorkflow(): Promise<{
    state: ActiveWorkflowState;
    skills: LoadedWorkflowBundle['skills'];
  }> {
    if (this.workflowCheckInFlight) {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_CHECK_IN_PROGRESS',
        '正在检查工作流更新，请稍候'
      );
    }
    this.workflowCheckInFlight = true;
    const checkedAt = new Date().toISOString();

    try {
      const snapshot = await fetchGithubWorkflowSnapshot();
      const root = resolveWorkflowCacheRoot(this.nbotHome);
      fs.mkdirSync(root, { recursive: true });
      const tempDir = fs.mkdtempSync(path.join(root, '.github-'));
      try {
        for (const file of snapshot.files) {
          const full = path.join(tempDir, ...file.path.split('/'));
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, file.content);
        }
        const prepared = this.workflowMount.prepare(tempDir);
        const loaded = validateAndLoadWorkflowBundle(prepared.dir);
        if (!loaded.ok) {
          throw new GithubWorkflowError(
            'GITHUB_WORKFLOW_BAD_PACKAGE',
            `缓存校验失败：${loaded.reason}`
          );
        }
        const state = makeGithubWorkflowState(
          loaded.bundle,
          checkedAt,
          `main@${snapshot.commitSha.slice(0, 7)}`
        );
        try {
          this.writeWorkflowState(state);
        } catch {
          throw this.stateWriteError();
        }
        this.bundle = loaded.bundle;
        return { state, skills: this.bundle.skills };
      } finally {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // 临时目录清理失败不影响已完成的缓存切换
        }
      }
    } catch (err) {
      // 状态写盘失败直接上抛，避免误报“检查/回滚成功”
      if (
        err instanceof GithubWorkflowError &&
        err.code === 'GITHUB_WORKFLOW_STATE_WRITE_FAILED'
      ) {
        throw err;
      }
      const message =
        err instanceof GithubWorkflowError
          ? err.message
          : err instanceof Error && /[\u4e00-\u9fa5]/.test(err.message)
            ? err.message
            : '从 GitHub 检查更新失败，请稍后重试，已保留当前版本';
      // 失败只更新检查时间与原因，保留当前来源/版本
      try {
        this.writeWorkflowState({
          ...this.workflowState,
          checkedAt,
          lastError: message,
        });
      } catch {
        throw this.stateWriteError();
      }
      throw new GithubWorkflowError(
        err instanceof GithubWorkflowError
          ? err.code
          : 'GITHUB_WORKFLOW_CHECK_FAILED',
        message
      );
    } finally {
      this.workflowCheckInFlight = false;
    }
  }

  /** 回滚到随仓内置并持久化；缓存保留，重启后仍用内置 */
  public useBuiltinWorkflow(): {
    state: ActiveWorkflowState;
    skills: LoadedWorkflowBundle['skills'];
  } {
    if (this.workflowCheckInFlight) {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_CHECK_IN_PROGRESS',
        '正在检查工作流更新，请稍候'
      );
    }
    const result = validateAndLoadWorkflowBundle(resolveBuiltinCodingFlowDir());
    if (!result.ok) {
      throw new Error(`随仓内置工作流不可用：${result.reason}`);
    }
    const state = makeBuiltinWorkflowState(
      result.bundle,
      new Date().toISOString()
    );
    try {
      this.writeWorkflowState(state);
    } catch {
      throw this.stateWriteError();
    }
    this.bundle = result.bundle;
    return { state, skills: this.bundle.skills };
  }

  public updateAuthorizedDirs(dirs: string[]): void {
    const previousGeneration = this.pathGuard.getAuthorizationGeneration();
    this.pathGuard.setAuthorizedDirs(dirs);
    this.readGuard.setAuthorizedDirs([...this.pathGuard.getAuthorizedDirs(), ...(this.options.readOnlyDirs ?? [])]);
    if (this.pathGuard.getAuthorizationGeneration() !== previousGeneration) this.abortContextScans('authorization');
  }

  /** 传播取消信号；扫描只在下一次安全边界响应，槽位仍在 Promise 真实结束后释放。 */
  private abortContextScans(reason = 'shutdown'): void {
    for (const scan of this.contextScans.values()) {
      if (!scan.controller.signal.aborted) scan.controller.abort(reason);
    }
  }

  /** 启动反向长连并在首次连接鉴权成功后 resolve */
  public async start(): Promise<void> {
    this.stopped = false;
    // B2-4：先对账本安装遗留的原生进程，再接受新派活
    await this.processRegistry.load();
    const recovered = await this.processRegistry.reconcile();
    await this.dispatchReceipts.load();
    await this.loadPendingStopEvidence();
    const processEntries = await this.processRegistry.list();
    for (const blocked of this.dispatchReceipts.getBlockedCleanups()) {
      this.blockedSessions.add(blocked.sessionId);
      if (!blocked.registered || blocked.pid === null) continue;
      const row = processEntries.find((entry) => entry.sessionId === blocked.sessionId);
      if (!recovered.failed.includes(blocked.sessionId) &&
          (recovered.stopped.includes(blocked.sessionId) || !row)) {
        await this.dispatchReceipts.confirmCleanup(blocked.sessionId);
        this.blockedSessions.delete(blocked.sessionId);
      }
    }
    if (recovered.failed.length > 0) {
      // R1：旧进程停止失败必须阻断该会话恢复，不能只写日志后继续上线
      for (const sessionId of recovered.failed) {
        this.blockedSessions.add(sessionId);
      }
    }
    for (const entry of await this.processRegistry.list()) {
      if (entry.installId === this.installId) this.blockedSessions.add(entry.sessionId);
    }
    if (recovered.stopped.length > 0 || recovered.failed.length > 0) {
      console.warn(
        `[worker] process recovery stopped=${recovered.stopped.length} failed=${recovered.failed.length}`
      );
    }
    // M1 S21：尽力清理超过 30 天的本地完整输出 artifact；失败不影响启动。
    cleanupEventArtifacts();
    this.lastAgentsStatus = await this.detectAgentStatuses();
    await this.connectOnce(true);
  }

  /** 合并旧适配器与原生运行时探测；原生能力目录写入 agents_status 供 Hub 缓存 */
  private async detectAgentStatuses(): Promise<
    Record<CodeAgentId, CodeAgentStatusDto>
  > {
    const base = await detectAllAgents(this.adapters);
    for (const agentId of Object.keys(base) as CodeAgentId[]) {
      const runtime = this.runtimeRegistry.resolve(agentId);
      if (!runtime) continue;
      try {
        const native = await runtime.detect();
        if (native.ready) {
          // S1：启动只探测可用性/版本，不在连接时对 7 个助手逐个建临时会话；
          // 完整模型目录由打开选择器时的 code.capabilities 按需探测。
          base[agentId] = {
            ...base[agentId],
            ready: true,
            version: native.version ?? base[agentId].version,
            transport: 'acp',
            modelListNote:
              base[agentId].modelListNote ??
              '打开模型选择器时按需读取目录',
          };
        } else if (!base[agentId].ready) {
          base[agentId] = {
            ...base[agentId],
            reason: native.reason ?? base[agentId].reason,
          };
        }
      } catch (err) {
        if (!base[agentId].ready) {
          base[agentId] = {
            ...base[agentId],
            reason:
              err instanceof Error
                ? err.message
                : '原生通道探测失败，且 ACP/CLI 回退不可用',
          };
        }
      }
    }
    return base;
  }

  /** 优雅停机：立即中止全部在途任务、拒绝全部挂起审批并断开连接 */
  public async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    this.sealExecutionGate('worker_stopped');
    this.detachExecutionPipe();
    const hadDeviceRegistration = this.deviceRegistration !== null;
    this.deviceRegistration = null;
    for (const [ws, pending] of this.pendingDeviceReady) {
      this.pendingDeviceReady.delete(ws);
      pending.reject(new Error('Worker 已停止，设备连接尚未完成注册'));
    }
    if (hadDeviceRegistration) this.options.onDeviceUnregistered?.();
    this.abortContextScans('shutdown');
    this.releaseReconnectAuthorization();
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
    this.rejectPendingQuestions();
    await this.sessionManager.closeAll('worker stopped');
    // 只移除本 Worker 注册的会话，避免误删同机其他实例的记录
    for (const sessionId of this.registeredPids.keys()) {
      if (!this.blockedSessions.has(sessionId)) await this.processRegistry.remove(sessionId).catch(() => undefined);
    }
    this.registeredPids.clear();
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
  public getInstallId(): string {
    return this.installId;
  }

  /** 当前经 Hub 确认的设备注册凭据；断线、切代或收到无效确认后立即为 null */
  public getDeviceRegistration(): WorkerDeviceRegistered | null {
    return this.deviceRegistration;
  }

  public isDeviceRegistered(): boolean {
    return this.deviceRegistration !== null && this.connected;
  }

  /** 设备注册确认：仅当确认属于当前连接且安装号一致时才认为就绪。 */
  private handleWorkerRegistered(payload: Record<string, unknown> | undefined, socket?: WebSocket): void {
    if (!this.deviceTicketProvider || !socket || this.ws !== socket) return;
    const parsed = WorkerDeviceRegisteredSchema.safeParse(payload);
    if (
      !parsed.success ||
      parsed.data.installId.toLowerCase() !== this.installId.toLowerCase()
    ) {
      this.failPendingDeviceReady(socket, new Error('Hub 注册确认无效或安装标识不匹配'));
      // 无效确认不得继续视为已注册：立即清除并通知壳，再关闭该连接。
      if (this.deviceRegistration !== null) {
        this.deviceRegistration = null;
        this.options.onDeviceUnregistered?.();
      }
      try {
        socket.close(4002, 'Invalid device registration');
      } catch {
        // 忽略关闭失败
      }
      return;
    }
    // M2/S10：新连接代绑定执行许可状态；首份许可确认前执行门保持关闭。
    this.bindExecutionConnection(parsed.data.connectionId);
    const changed =
      !this.deviceRegistration ||
      this.deviceRegistration.connectionId !== parsed.data.connectionId ||
      this.deviceRegistration.workerNodeId !== parsed.data.workerNodeId ||
      this.deviceRegistration.revision !== parsed.data.revision;
    if (changed) {
      this.deviceRegistration = parsed.data;
      this.options.onDeviceRegistered?.(parsed.data);
    }
    const pending = this.pendingDeviceReady.get(socket);
    if (pending) {
      this.pendingDeviceReady.delete(socket);
      this.handleConnectionReady(socket);
      pending.resolve();
    } else {
      this.handleConnectionReady(socket);
    }
  }

  private failPendingDeviceReady(socket: WebSocket, error: Error): void {
    const pending = this.pendingDeviceReady.get(socket);
    if (!pending) return;
    this.pendingDeviceReady.delete(socket);
    pending.reject(error);
  }

  /** Hub 以 worker.error 拒绝握手时，把脱敏原因交给等待首连的调用方（不包含任何票）。 */
  private handleWorkerErrorFrame(
    payload: Record<string, unknown> | undefined,
    socket?: WebSocket
  ): void {
    if (!this.deviceTicketProvider || !socket) return;
    const code = typeof payload?.code === 'string' ? payload.code : 'WORKER_ERROR';
    const message = typeof payload?.message === 'string' ? payload.message : '';
    this.failPendingDeviceReady(
      socket,
      new Error(`Hub 拒绝设备连接（${code}）${message ? `：${message}` : ''}`)
    );
  }

  /** 连接就绪后统一启动心跳、重报活动快照并补发缓冲帧。 */
  private handleConnectionReady(ws: WebSocket): void {
    if (this.ws !== ws || this.stopped) return;
    this.startHeartbeat();
    this.reportAgentSnapshot();
    const bufferedDeliveryKeys = new Set(
      this.replayBuffer
        .map((frame) => this.persistentKey(frame))
        .filter((key): key is string => Boolean(key))
    );
    this.flushReplayBuffer();
    void this.resendStoredContextDeliveries(bufferedDeliveryKeys).catch(() => undefined);
  }

  /** R6/R8-ENG-6：隔离目录路径统一规范化（解析别名/短路径并按 Windows 大小写不敏感比对） */
  private normalizeWorktreePath(value: string): string {
    const canonical = resolveCanonicalPath(value);
    return process.platform === 'win32'
      ? canonical.toLowerCase()
      : canonical;
  }

  /** R8-ENG-6：规范路径别名键（解析符号链接/junction 与 Windows 大小写差异）。 */
  private worktreeDirKey(value: string): string {
    return this.normalizeWorktreePath(value);
  }

  /** R8-ENG-6：登记已清理隔离目录，供旧快照/别名过滤；仅保留有限近期记录。 */
  private rememberRemovedWorktreeDir(value: string): void {
    if (!value.trim()) return;
    const key = this.worktreeDirKey(value);
    this.removedWorktreeDirs.delete(key);
    this.removedWorktreeDirs.set(key, true);
    while (this.removedWorktreeDirs.size > 256) {
      const oldest = this.removedWorktreeDirs.keys().next().value;
      if (oldest === undefined) break;
      this.removedWorktreeDirs.delete(oldest);
    }
  }

  /** R8-ENG-6：旧快照中已清理的隔离目录（含别名）一律过滤，除非经 projects.add_dir 显式重新授权。 */
  private filterRemovedWorktreeDirs(dirs: string[]): string[] {
    if (this.removedWorktreeDirs.size === 0) return dirs;
    return dirs.filter((dir) => !this.removedWorktreeDirs.has(this.worktreeDirKey(dir)));
  }

  private readAuthorizationVersion(raw: unknown): number | null {
    return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : null;
  }

  /** 返回 stale 表示该帧携带的安装级授权版本低于本连接已应用版本，不得覆盖当前授权。 */
  private acceptAuthorizationVersion(version: number | null): 'ok' | 'stale' {
    if (version === null) return 'ok';
    if (version < this.authorizationVersion) return 'stale';
    this.authorizationVersion = version;
    return 'ok';
  }

  /** R6：删除进行中的目录禁止再派活/恢复/入队 */
  private isWorktreeRemovalInProgress(worktreePath: string): boolean {
    if (!worktreePath.trim()) return false;
    return this.removingWorktrees.has(
      this.normalizeWorktreePath(worktreePath)
    );
  }

  /** R7：恢复占用登记/释放，按规范化路径引用计数 */
  private enterRecoveringCwd(worktreePath: string): void {
    const key = this.normalizeWorktreePath(worktreePath);
    this.recoveringCwds.set(key, (this.recoveringCwds.get(key) ?? 0) + 1);
  }

  private leaveRecoveringCwd(worktreePath: string): void {
    const key = this.normalizeWorktreePath(worktreePath);
    const next = (this.recoveringCwds.get(key) ?? 1) - 1;
    if (next > 0) this.recoveringCwds.set(key, next);
    else this.recoveringCwds.delete(key);
  }

  /** R5：实际删除隔离目录前复核本机活动/排队任务占用 */
  private isWorktreePathInUse(worktreePath: string): boolean {
    const target = this.normalizeWorktreePath(worktreePath);
    if ((this.recoveringCwds.get(target) ?? 0) > 0) return true;
    const activeSessions = new Set<string>(this.activeTurns.keys());
    for (const lock of this.agentActiveSessions.values()) {
      activeSessions.add(lock.sessionId);
    }
    for (const [sessionId, cwd] of this.sessionCwds.entries()) {
      if (
        this.normalizeWorktreePath(cwd) === target &&
        activeSessions.has(sessionId)
      ) {
        return true;
      }
    }
    for (const queue of this.agentTurnQueues.values()) {
      for (const item of queue) {
        const cwd =
          typeof item.payload.cwd === 'string' ? item.payload.cwd : '';
        if (cwd && this.normalizeWorktreePath(cwd) === target) return true;
      }
    }
    return false;
  }

  /** R2/E-B02：Worktree RPC 的仓库根必须在本机授权目录内 */
  private assertAuthorizedWorktreeRepo(repoPath: string): void {
    if (!repoPath.trim()) {
      throw new Error('Worktree RPC 缺少 repoPath');
    }
    this.pathGuard.assertAuthorized(repoPath);
  }

  /** R2/E-B02：worktree 必须位于 %NBOT_HOME%/worktrees 且属于对应会话 */
  private assertAuthorizedWorktreePath(
    worktreePath: string,
    sessionId: string
  ): void {
    if (!worktreePath.trim()) {
      throw new Error('Worktree RPC 缺少 worktreePath');
    }
    const target = resolveCanonicalPath(worktreePath);
    if (!this.isManagedWorktree(target)) {
      throw new Error('worktreePath 不在本机隔离目录根内');
    }
    if (!this.pathGuard.isPathAuthorized(target)) {
      throw new Error('worktreePath 不在本机已授权目录白名单内');
    }
    if (sessionId && path.basename(target) !== sessionId) {
      throw new Error('worktreePath 与会话标识不匹配');
    }
  }

  private isManagedWorktree(target: string): boolean {
    const home = this.options.nbotHome ?? process.env.NBOT_HOME ?? path.join(os.homedir(), '.nbot');
    const rel = path.relative(resolveCanonicalPath(path.join(home, 'worktrees')), target);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  /** R2：分支名必须是本工具生成的 nbot/<session短标识> */
  private assertNbotBranch(branch: string, sessionId: string): void {
    if (!/^nbot\/[0-9a-z-]{8,64}$/i.test(branch)) {
      throw new Error('隔离分支名非法');
    }
    if (sessionId && branch !== `nbot/${sessionId.slice(0, 8)}`) {
      throw new Error('隔离分支与会话标识不匹配');
    }
  }

  /**
   * R8-ENG-4：无主准备目录清理的身份核对（不依赖白名单，但严格要求受管隔离根、会话/分支、
   * 仓库绑定与 nbot-preparation.json 身份匹配）；不满足时返回保留原因，绝不盲删。
   */
  private preparedOnlyWorktreeProblem(
    repoPath: string, worktreePath: string, branch: string, sessionId: string
  ): { problem: string } | { baseRef: string; baseBranch: string } {
    if (!repoPath.trim()) return { problem: 'Worktree RPC 缺少 repoPath' };
    if (!worktreePath.trim()) return { problem: 'Worktree RPC 缺少 worktreePath' };
    const target = resolveCanonicalPath(worktreePath);
    if (!this.isManagedWorktree(target)) return { problem: 'worktreePath 不在本机隔离目录根内' };
    if (path.basename(target) !== sessionId) return { problem: 'worktreePath 与会话标识不匹配' };
    if (!/^nbot\/[0-9a-z-]{8,64}$/i.test(branch) || branch !== `nbot/${sessionId.slice(0, 8)}`) {
      return { problem: '隔离分支与会话标识不匹配' };
    }
    let gitDir = '';
    try {
      const raw = fs.readFileSync(path.join(target, '.git'), 'utf8').trim();
      if (!raw.startsWith('gitdir:')) return { problem: '隔离目录准备身份未知，保留待人工处理' };
      const pointer = raw.slice('gitdir:'.length).trim();
      gitDir = path.isAbsolute(pointer) ? pointer : path.resolve(target, pointer);
    } catch {
      return { problem: '隔离目录准备身份未知，保留待人工处理' };
    }
    const repoCommon = resolveCanonicalPath(path.join(repoPath, '.git'));
    if (this.worktreeDirKey(path.resolve(gitDir, '..', '..')) !== this.worktreeDirKey(repoCommon)) {
      return { problem: '隔离目录与仓库不匹配，保留待人工处理' };
    }
    try {
      const identity = JSON.parse(fs.readFileSync(path.join(gitDir, 'nbot-preparation.json'), 'utf8')) as {
        sessionId?: unknown; baseRef?: unknown; baseBranch?: unknown;
      };
      if (identity.sessionId !== sessionId || typeof identity.baseRef !== 'string' ||
          !/^[0-9a-f]{40,64}$/.test(identity.baseRef) || typeof identity.baseBranch !== 'string' ||
          !identity.baseBranch || identity.baseBranch.startsWith('-')) {
        return { problem: '隔离目录准备身份不匹配，保留待人工处理' };
      }
      return { baseRef: identity.baseRef, baseBranch: identity.baseBranch };
    } catch {
      return { problem: '隔离目录准备身份未知，保留待人工处理' };
    }
  }

  public sendRaw(msg: Record<string, unknown>, allowBuffer = true): boolean {
    // M2/S10：已封代的连接不得再写出任何旧代帧（晚到终态/成功/队列帧不能复活旧执行或被缓冲重放）。
    if (this.deviceTicketProvider && this.executionPermit.sealed) return false;
    const key = allowBuffer ? this.persistentKey(msg) : null;
    if (key && (msg.type === 'code.stream' || !this.ws || this.ws.readyState !== WebSocket.OPEN)) {
      this.bufferPersistent(msg, key);
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      if (key) this.bufferPersistent(msg, key);
      return false;
    }
  }

  /** 只有会改变会话事实的帧才需要断线补发；心跳/RPC 不缓存 */
  private persistentKey(msg: Record<string, unknown>): string | null {
    const type = typeof msg.type === 'string' ? msg.type : '';
    const payload =
      msg.payload && typeof msg.payload === 'object'
        ? (msg.payload as Record<string, unknown>)
        : {};
    if (type === 'code.stream') {
      return `${type}:${String(payload.sessionId ?? '')}:${String(payload.eventId ?? '')}`;
    }
    if (type === 'code.approval.requested') {
      return `${type}:${String(payload.workerReqId ?? '')}`;
    }
    if (type === 'code.question.requested') {
      return `${type}:${String(payload.sessionId ?? '')}:${String(payload.reqId ?? '')}`;
    }
    if (type === 'code.session_ref') {
      return `${type}:${String(payload.sessionId ?? '')}:${String(payload.runId ?? '')}`;
    }
    if (type === 'code.context.delivery') {
      return `${type}:${String(payload.sessionId ?? '')}:${String(payload.clientMsgId ?? '')}:${String(payload.dispatchSeq ?? '')}`;
    }
    return null;
  }

  private bufferPersistent(msg: Record<string, unknown>, key: string): void {
    if (this.replayKeys.has(key)) return;
    this.replayBuffer.push(msg);
    this.replayKeys.add(key);
    while (this.replayBuffer.length > WorkerClient.MAX_REPLAY_FRAMES) {
      const dropped = this.replayBuffer.shift();
      const droppedKey = dropped ? this.persistentKey(dropped) : null;
      if (droppedKey) this.replayKeys.delete(droppedKey);
    }
  }

  private flushReplayBuffer(): void {
    const frames = this.replayBuffer.splice(0);
    this.replayKeys.clear();
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      if (!this.sendRaw(frame, false)) {
        for (let j = i; j < frames.length; j += 1) {
          const key = this.persistentKey(frames[j]);
          if (key) this.bufferPersistent(frames[j], key);
        }
        break;
      }
      if (frame.type === 'code.stream') {
        const key = this.persistentKey(frame);
        if (key) this.bufferPersistent(frame, key);
      }
    }
  }

  private ackStream(payload: Record<string, unknown>): void {
    if (typeof payload.sessionId !== 'string' || typeof payload.eventId !== 'string') return;
    const key = this.persistentKey({ type: 'code.stream', payload });
    if (!key || !this.replayKeys.delete(key)) return;
    const index = this.replayBuffer.findIndex((frame) => this.persistentKey(frame) === key);
    if (index >= 0) this.replayBuffer.splice(index, 1);
  }

  private abortAllActiveTurns(): void {
    for (const controller of this.activeTurns.values()) {
      controller.abort();
    }
    this.activeTurns.clear();
    this.agentActiveSessions.clear();
    this.agentTurnQueues.clear();
  }

  private async connectOnce(awaitFirstOpen: boolean): Promise<void> {
    if (this.stopped) return;
    let ticket: string | null = null;
    if (this.deviceTicketProvider) {
      try {
        const raw = await this.deviceTicketProvider();
        ticket = typeof raw === 'string' ? raw.trim() : '';
        if (!ticket) throw new Error('设备连接票为空');
        // 与桌面壳/共享契约同口径：一次性短票只允许 43 位 unpadded base64url，
        // 防止畸形内容进入专用 header 或日志之外的错误链路。
        if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
          throw new Error('设备连接票格式无效');
        }
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (awaitFirstOpen) throw failure;
        this.scheduleReconnect();
        return;
      }
      if (this.stopped) return;
    }
    const headers: Record<string, string> = this.deviceTicketProvider
      ? { [WORKER_DEVICE_TICKET_HEADER]: ticket! }
      : { 'x-worker-token': this.workerToken };
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.options.hubWsUrl, { headers });
      this.ws = ws;

      ws.once('open', () => {
        this.connected = true;
        this.reconnectAttempt = 0;
        // 新连接由 Hub 重新分配单调授权版本；旧 socket 的迟到帧已被 ws 实例检查丢弃。
        this.authorizationVersion = 0;
        this.resetExecutionPermitForNewConnection();

        // 断线时 closeAll 会把会话管理器标记为永久关闭；重连成功后必须复位，
        // 否则之后所有新建/续接会话都会报「本地 Worker 已断开」。永久停机不重连，不受影响。
        if (!this.stopped) {
          this.sessionManager.reopen();
        }

        const helloPayload: WorkerRegisterPayload & { executionPermit?: number } = {
          nodeKey: this.options.nodeKey,
          installId: this.installId,
          contextProtocol: 1,
          dispatchProtocol: 1,
          authorizationSync: 3,
          receiptStoreId: this.dispatchReceipts.id,
          hostname: os.hostname(),
          platform: process.platform,
          agents: this.lastAgentsStatus ?? {},
          authorizedDirs: this.pathGuard.getAuthorizedDirs(),
          blockedSessions: [...this.blockedSessions],
        };
        if (this.deviceTicketProvider) {
          // M2/S10：设备模式声明支持执行许可协议 1，首份许可确认前不执行任何任务。
          helloPayload.executionPermit = WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL;
        }
        if (this.deviceTicketProvider) {
          // 设备模式：票只在专用 header 发送，等待 Hub 回 worker.registered 后才算就绪。
          if (awaitFirstOpen && !settled) {
            this.pendingDeviceReady.set(ws, {
              resolve: () => {
                if (!settled) {
                  settled = true;
                  resolve();
                }
              },
              reject: (error) => {
                if (!settled) {
                  settled = true;
                  reject(error);
                }
              },
            });
          } else if (!settled) {
            settled = true;
            resolve();
          }
        } else {
          helloPayload.token = this.workerToken;
        }
        this.sendRaw({ type: 'worker.hello', payload: helloPayload });
        if (!this.deviceTicketProvider) {
          this.handleConnectionReady(ws);
          if (awaitFirstOpen && !settled) {
            settled = true;
            resolve();
          }
        }
      });

      ws.on('message', (data) => {
        if (this.ws !== ws || this.stopped) return;
        try {
          const parsed = JSON.parse(String(data)) as HubIncomingMessage;
          void this.handleHubMessage(parsed, ws).catch((error: unknown) => {
            console.warn('[worker] 接收或停止状态保存失败，等待 Hub 对账', error instanceof Error ? error.name : 'Error');
          });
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

      ws.once('close', (code, reason) => {
        if (this.ws !== ws) return;
        this.connected = false;
        // 注册确认前关闭：拒绝首连等待并清掉该 socket 的待确认项。
        this.failPendingDeviceReady(
          ws,
          new Error(`设备连接在注册前关闭（${code} ${reason.toString()}）`)
        );
        if (awaitFirstOpen && !settled) {
          settled = true;
          reject(new Error(`连接在建立前关闭（${code} ${reason.toString()}）`));
        }
        if (this.deviceTicketProvider) {
          const hadRegistration = this.deviceRegistration !== null;
          this.deviceRegistration = null;
          if (hadRegistration) this.options.onDeviceUnregistered?.();
          // M2/S10：真实 close 立即停工（不等许可到期），封代并中止在途任务/挂起审批/会话。
          this.sealExecutionGate('connection_closed');
        }
        this.abortContextScans('disconnect');
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (this.stopped) {
          // 优雅停机：立即中止全部在途任务、拒绝挂起审批并关闭会话。
          this.abortAllActiveTurns();
          this.approvalGate.rejectAllOnDisconnect();
          this.rejectPendingQuestions();
          void this.sessionManager.closeAll('worker stopped');
          this.options.onDisconnectCleanup?.();
        }
        // 非停机断线：保留在途任务与挂起审批，持久帧进入 replay 缓冲，
        // 等 Hub 宽限期内重连后补发；超过宽限由 Hub 下发 code.abort_session。
        if (!this.stopped) {
          if (this.expectsAuthorizationSnapshot && !this.reconnectAuthorization) {
            let release!: () => void;
            const ready = new Promise<void>((resolve) => { release = resolve; });
            this.reconnectAuthorization = { ready, release };
          }
          this.scheduleReconnect();
        }
      });
    });
  }

  private sendAgentActivity(payload: Record<string, unknown>): void {
    this.sendRaw({
      type: 'agent.activity',
      payload: {
        ...payload,
        at: new Date().toISOString(),
      },
    });
  }

  /** 单活动轮次 Agent 开始运行时上报；Hub 据此显示运行中徽标 */
  private reportAgentRunning(agentId: string): void {
    const lock = this.agentActiveSessions.get(agentId);
    if (!lock) return;
    this.sendAgentActivity({
      agentId: lock.agentId,
      sessionId: lock.sessionId,
      state: 'running',
      position: null,
      queueLength: 0,
      startedAt: new Date(lock.startedAt).toISOString(),
      lastHeartbeatAt: new Date(lock.lastHeartbeatAt).toISOString(),
    });
  }

  /** 轮次结束或被停止时上报 idle；未知状态不伪造 */
  private reportAgentIdle(
    locks: Array<Pick<AgentTurnLock, 'agentId' | 'sessionId'>>
  ): void {
    for (const lock of locks) {
      this.sendAgentActivity({
        agentId: lock.agentId,
        sessionId: lock.sessionId,
        state: 'idle',
        position: null,
        queueLength: 0,
        startedAt: null,
        lastHeartbeatAt: null,
      });
    }
  }

  /** 15 秒心跳：刷新活动锁时间并重报 running，Hub 45 秒收不到会标 stale */
  private reportAgentHeartbeat(): void {
    const locks = touchAgentHeartbeat(this.agentActiveSessions);
    for (const lock of locks) {
      this.reportAgentRunning(lock.agentId);
    }
  }

  /** 重连后先上报快照，避免 Hub 重启或网络抖动后显示错误状态 */
  private reportAgentSnapshot(): void {
    for (const lock of this.agentActiveSessions.values()) {
      this.reportAgentRunning(lock.agentId);
    }
  }

  private sendAgentQueueStatus(
    sessionId: string,
    code: string,
    content: string,
    extra?: Record<string, unknown>,
    turnId?: string,
    clientMsgId?: string,
    dispatchSeq?: string
  ): void {
    this.sendRaw({
      type: 'code.stream',
      payload: {
        sessionId,
        eventId: `agent-queue-${sessionId}-${code}-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 6)}`,
        kind: 'status',
        content,
        ...(turnId ? { runId: turnId } : {}),
        ...(clientMsgId ? { clientMsgId } : {}),
        ...(dispatchSeq ? { dispatchSeq } : {}),
        payload: {
          code,
          agentId: 'agy',
          ...(clientMsgId ? { clientMsgId } : {}),
          ...extra,
        },
      },
    });
  }

  /** R1：统一发送队列接收回执，携带同一 clientMsgId + runId + 租约标识 */
  private sendQueueAck(
    sessionId: string,
    clientMsgId: string,
    runId: string,
    leaseToken: string | null,
    dispatchSeq?: string,
    interrupted = false
  ): void {
    this.sendRaw({
      type: 'code.queue_ack',
      payload: {
        sessionId,
        clientMsgId,
        runId,
        ...(leaseToken ? { leaseToken } : {}),
        ...(dispatchSeq ? { dispatchSeq, receiptStoreId: this.dispatchReceipts.id } : {}),
        ...(interrupted ? { interrupted: true } : {}),
      },
    });
  }

  /** R1：发送带轮次归属的终态帧，Hub 只结算当前活动轮次 */
  private sendTurnTerminal(
    sessionId: string,
    runId: string,
    content: string,
    clientMsgId?: string,
    code?: string,
    dispatchSeq?: string
  ): void {
    this.sendRaw({
      type: 'code.stream',
      payload: {
        sessionId,
        eventId: `terminal-${runId}`,
        kind: 'error',
        content,
        runId,
        ...(clientMsgId ? { clientMsgId } : {}),
        ...(dispatchSeq ? { dispatchSeq } : {}),
        ...(code
          ? { payload: { code, ...(clientMsgId ? { clientMsgId } : {}) } }
          : {}),
      },
    });
  }

  private rememberCompletedDispatch(runId: string): void {
    this.completedDispatchRuns.add(runId);
    if (this.completedDispatchRuns.size > 500) {
      const first = this.completedDispatchRuns.values().next().value;
      if (first) this.completedDispatchRuns.delete(first);
    }
  }

  private sendDispatchReceipt(receipt: DispatchReceipt, leaseToken: string | null): void {
    const { sessionId, clientMsgId, runId, dispatchSeq } = receipt;
    const live = [...(this.runningBySession.get(sessionId) ?? [])].some((turn) => turn.runId === runId) ||
      [...this.agentTurnQueues.values()].some((queue) => queue.some((item) => item.sessionId === sessionId && item.turnId === runId));
    const interrupted = !live && !this.blockedSessions.has(sessionId) && !this.completedDispatchRuns.has(runId);
    this.sendQueueAck(sessionId, clientMsgId, runId, leaseToken, dispatchSeq, interrupted);
    if (receipt.contextDelivery) this.sendStoredContextDelivery(receipt, receipt.contextDelivery);
  }

  private sendStoredContextDelivery(receipt: DispatchReceipt, stored: StoredContextDelivery): void {
    this.sendRaw({
      type: 'code.context.delivery',
      payload: {
        v: 1,
        sessionId: receipt.sessionId,
        clientMsgId: receipt.clientMsgId,
        runId: receipt.runId,
        dispatchSeq: receipt.dispatchSeq,
        receiptStoreId: this.dispatchReceipts.id,
        scopeKey: stored.scopeKey,
        delivery: stored.delivery,
        readEvidence: stored.readEvidence,
        ...(stored.notSubmittedToAssistant
          ? { notSubmittedToAssistant: stored.notSubmittedToAssistant } : {}),
      },
    });
  }

  /** 重连时补报已持久化但未随断线缓冲发出的送达证据；旧代际由 Hub 按当前派发身份拒收。 */
  private async resendStoredContextDeliveries(skipKeys: Set<string> = new Set()): Promise<void> {
    const stored = await this.dispatchReceipts.listContextDeliveries();
    for (const { receipt, contextDelivery } of stored) {
      const key = this.persistentKey({
        type: 'code.context.delivery',
        payload: {
          sessionId: receipt.sessionId,
          clientMsgId: receipt.clientMsgId,
          dispatchSeq: receipt.dispatchSeq,
        },
      });
      if (key && skipKeys.has(key)) continue;
      this.sendStoredContextDelivery(receipt, contextDelivery);
    }
  }

  /** 适配器确认接收后才持久化并上报真实送达证据；正文与拼装内容不进入收据。 */
  private async deliverContextEvidence(input: {
    sessionId: string;
    clientMsgId: string;
    runId: string;
    dispatchSeq?: string;
    receiptStoreId?: string;
    snapshot: ContextExclusionSnapshot;
    delivery: ContextDeliveryDto;
    readEvidence: StoredInjectionReadEvidence[];
    notSubmittedToAssistant?: ContextBlockedProof;
  }): Promise<void> {
    const { sessionId, clientMsgId, runId, dispatchSeq, receiptStoreId, snapshot, delivery, readEvidence,
      notSubmittedToAssistant } = input;
    const stored: StoredContextDelivery = {
      scopeKey: snapshot.scopeKey, delivery, readEvidence,
      ...(notSubmittedToAssistant ? { notSubmittedToAssistant } : {}),
    };
    if (dispatchSeq && receiptStoreId && clientMsgId) {
      await this.dispatchReceipts.recordContextDelivery({
        sessionId, clientMsgId, dispatchSeq, receiptStoreId, stored,
      }).catch(() => null);
    }
    this.sendRaw({
      type: 'code.context.delivery',
      payload: {
        v: 1,
        sessionId,
        ...(clientMsgId ? { clientMsgId } : {}),
        ...(runId ? { runId } : {}),
        ...(dispatchSeq ? { dispatchSeq } : {}),
        ...(receiptStoreId ? { receiptStoreId } : {}),
        scopeKey: snapshot.scopeKey,
        delivery,
        readEvidence,
        ...(notSubmittedToAssistant ? { notSubmittedToAssistant } : {}),
      },
    });
  }

  private async handleReceiptProbe(payload: Record<string, unknown>): Promise<void> {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const clientMsgId = typeof payload.clientMsgId === 'string' ? payload.clientMsgId : '';
    const leaseToken = typeof payload.leaseToken === 'string' ? payload.leaseToken : '';
    const dispatchSeq = readDispatchVersion(payload.dispatchSeq);
    if (!sessionId || !clientMsgId || (payload.dispatchSeq != null && dispatchSeq === null) ||
        (payload.receiptStoreId !== undefined && payload.receiptStoreId !== this.dispatchReceipts.id)) return;
    const receipt = await this.dispatchReceipts.probe(sessionId, clientMsgId, dispatchSeq);
    if (receipt) {
      this.sendDispatchReceipt(receipt, leaseToken || null);
      return;
    }
    this.sendRaw({ type: 'code.queue_receipt_result', payload: {
      sessionId, clientMsgId, receiptStoreId: this.dispatchReceipts.id, found: false,
      ...(leaseToken ? { leaseToken } : {}),
      ...(dispatchSeq ? { dispatchSeq } : {}),
    } });
  }

  private permissionEpoch(sessionId: string, mode: unknown): number {
    const permission = mode === 'readonly' || mode === 'full' ? mode : 'approval';
    return this.permissionEpochs.get(sessionId)?.[permission] ?? 0;
  }

  private applySessionPermission(sessionId: string, mode: unknown): void {
    if (mode !== 'full' && mode !== 'approval' && mode !== 'readonly') return;
    const previous = this.sessionPermissionModes.get(sessionId);
    this.sessionPermissionModes.set(sessionId, mode);
    const epochs = this.permissionEpochs.get(sessionId) ?? { full: 0, approval: 0, readonly: 0 };
    if (mode !== 'full') {
      epochs.full++;
      if (mode === 'readonly') epochs.approval++;
    }
    this.permissionEpochs.set(sessionId, epochs);
    const rank = { readonly: 0, approval: 1, full: 2 } as const;
    if (previous && rank[mode] < rank[previous]) {
      this.abortSessionRun(sessionId);
      void this.sessionManager.cancel(sessionId).catch(() => undefined);
    }
    this.refreshSessionPolicy(sessionId);
  }

  private releaseReconnectAuthorization(): void {
    this.reconnectAuthorization?.release();
    this.reconnectAuthorization = undefined;
  }

  /** 同安装重连时，旧准备需等待权威授权快照。停止信号能提前结束等待并回收准备结果。 */
  private async waitForReconnectAuthorization(signal: AbortSignal): Promise<void> {
    while (this.reconnectAuthorization && !signal.aborted) {
      const { ready } = this.reconnectAuthorization;
      await new Promise<void>((resolve) => {
        const finish = () => {
          signal.removeEventListener('abort', finish);
          resolve();
        };
        signal.addEventListener('abort', finish, { once: true });
        void ready.then(finish);
      });
    }
  }

  private canStartTurn(sessionId: string, payload: Record<string, unknown>, signal?: AbortSignal): boolean {
    if (this.stopped || signal?.aborted || this.revokedCodeSessions.has(sessionId) ||
        this.revokedCodeProjects.has(String(payload.projectId ?? '')) ||
        this.stoppingEpochs.has(sessionId) || this.pendingStopWrites.has(sessionId)) return false;
    if ((payload.permissionEpoch ?? 0) !== this.permissionEpoch(sessionId, payload.permissionMode)) return false;
    const { stopEpoch, stopAckEpoch } = this.dispatchReceipts.getStop(sessionId);
    const requestedEpoch = readDispatchVersion(payload.stopEpoch);
    return stopEpoch === stopAckEpoch && (requestedEpoch ?? '0') === stopEpoch;
  }

  /** R1：去重表只保留最近 500 条，避免长期运行无限增长 */
  private trimAcceptedQueueMessages(): void {
    while (this.acceptedQueueMessages.size > 500) {
      const first = this.acceptedQueueMessages.keys().next().value as
        | string
        | undefined;
      if (first === undefined) break;
      this.acceptedQueueMessages.delete(first);
    }
  }

  /**
   * R1/B2-2：队满或等待过期必须发终态帧收口会话运行态。
   * 使用该次排队项的 turnId 作为 runId，Hub 只结算归属当前轮次的终态。
   */
  private sendAgentQueueTerminal(
    item: QueuedAgentTurn,
    code: string,
    content: string
  ): void {
    const dispatchSeq = readDispatchVersion(item.payload.dispatchSeq);
    if (dispatchSeq) this.rememberCompletedDispatch(item.turnId);
    this.sendRaw({
      type: 'code.stream',
      payload: {
        sessionId: item.sessionId,
        eventId: `agent-queue-terminal-${item.turnId}`,
        kind: 'error',
        content,
        runId: item.turnId,
        ...(item.clientMsgId ? { clientMsgId: item.clientMsgId } : {}),
        ...(dispatchSeq ? { dispatchSeq } : {}),
        payload: {
          code,
          agentId: 'agy',
          ...(item.clientMsgId ? { clientMsgId: item.clientMsgId } : {}),
        },
      },
    });
  }

  /** S-M01：队列变化后刷新所有剩余排队项的 position / queueLength */
  private reportQueuePositions(agentId: string): void {
    const queue = this.agentTurnQueues.get(agentId) ?? [];
    queue.forEach((item, index) => {
      this.sendAgentQueueStatus(
        item.sessionId,
        'AGENT_QUEUED',
        `排队第 ${index + 1} 位`,
        { position: index + 1, queueLength: queue.length },
        item.turnId,
        item.clientMsgId ?? undefined,
        readDispatchVersion(item.payload.dispatchSeq) ?? undefined
      );
    });
  }

  private reportExpiredQueueItems(items: QueuedAgentTurn[]): void {
    for (const item of items) {
      this.sendAgentQueueTerminal(
        item,
        'AGENT_QUEUE_EXPIRED',
        '等待超时，已取消，请重新发送。'
      );
    }
  }

  /** S3：第二个 agy 会话不再硬失败，而是进入 FIFO 队列 */
  private enqueueAgentRun(params: {
    agentId: string;
    sessionId: string;
    payload: Record<string, unknown>;
    turnId: string;
  }): void {
    const queue = this.agentTurnQueues.get(params.agentId) ?? [];
    const clientMsgId =
      typeof params.payload.clientMsgId === 'string'
        ? params.payload.clientMsgId
        : null;
    const item: QueuedAgentTurn = {
      queueId: randomUUID(),
      agentId: params.agentId,
      sessionId: params.sessionId,
      turnId: params.turnId,
      payload: params.payload,
      clientMsgId,
      enqueuedAt: Date.now(),
    };
    const targetCwd =
      typeof params.payload.cwd === 'string' ? params.payload.cwd : '';
    // R6/S-B16：排队前再查一次删除占用，避免检查后目录进入删除。
    if (targetCwd && this.isWorktreeRemovalInProgress(targetCwd)) {
      this.sendAgentQueueTerminal(
        item,
        'WORKTREE_REMOVING',
        '隔离目录正在清理，本次未执行，请稍后重试。'
      );
      return;
    }
    const result = enqueueAgentTurn(queue, item);
    this.agentTurnQueues.set(params.agentId, result.queue);
    this.reportExpiredQueueItems(result.expired);
    if (result.expired.length > 0) {
      this.reportQueuePositions(params.agentId);
    }
    if (result.reason === 'full') {
      // S-B03：队满必须终态收口，避免 Hub 一直显示运行中
      this.sendAgentQueueTerminal(
        item,
        'AGENT_QUEUE_FULL',
        '前面还有 5 个 agy 任务在等待，本次未执行，请稍后重试。'
      );
      return;
    }
    // S-M01：入队/重复入队后统一刷新全部剩余项位置
    this.reportQueuePositions(params.agentId);
  }

  /** 当前轮次结束后自动推进队首；锁获取失败时放回队首等下一次 */
  private pumpAgentQueue(agentId: string): void {
    if (this.stopped) return;
    const queue = this.agentTurnQueues.get(agentId) ?? [];
    const taken = takeNextAgentTurn(queue);
    this.agentTurnQueues.set(agentId, taken.queue);
    this.reportExpiredQueueItems(taken.expired);
    const item = taken.item;
    if (!item) {
      if (taken.expired.length > 0) this.reportQueuePositions(agentId);
      return;
    }
    if (!this.canStartTurn(item.sessionId, item.payload)) {
      this.sendAgentQueueTerminal(item, 'TURN_ABORTED', '任务已被用户中止');
      this.reportQueuePositions(agentId);
      this.pumpAgentQueue(agentId);
      return;
    }
    if (
      !acquireAgentTurn(
        this.agentActiveSessions,
        agentId,
        item.sessionId,
        item.turnId
      )
    ) {
      this.agentTurnQueues.set(agentId, [item, ...taken.queue]);
      this.reportQueuePositions(agentId);
      return;
    }
    // S-M01：队首被取走后刷新剩余项位置
    this.reportQueuePositions(agentId);
    this.reportAgentRunning(agentId);
    this.sendAgentQueueStatus(
      item.sessionId,
      'AGENT_STARTED',
      '前面的 agy 任务已结束，开始执行。',
      undefined,
      item.turnId,
      item.clientMsgId ?? undefined,
      readDispatchVersion(item.payload.dispatchSeq) ?? undefined
    );
    void this.handleRunTurn(item.payload, {
      fromQueue: true,
      turnId: item.turnId,
    }).catch(() => undefined);
  }

  private pruneAgentQueues(): void {
    for (const [agentId, queue] of this.agentTurnQueues) {
      const pruned = pruneAgentQueue(queue);
      if (pruned.expired.length === 0) continue;
      this.agentTurnQueues.set(agentId, pruned.queue);
      this.reportExpiredQueueItems(pruned.expired);
      this.reportQueuePositions(agentId);
    }
  }

  /** 停止/审批中止：活动锁交给 finally 释放并推进队列；仅取消该会话的排队项 */
  private abortSessionRun(sessionId: string): void {
    const ctrl = this.activeTurns.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      this.activeTurns.delete(sessionId);
    } else {
      const cleared = clearAgentSession(this.agentActiveSessions, sessionId);
      this.reportAgentIdle(cleared);
      for (const lock of cleared) this.pumpAgentQueue(lock.agentId);
    }
    for (const [agentId, queue] of this.agentTurnQueues) {
      const cancelled = cancelQueuedAgentTurns(queue, sessionId);
      if (cancelled.removed.length === 0) continue;
      this.agentTurnQueues.set(agentId, cancelled.queue);
      for (const item of cancelled.removed) {
        this.sendAgentQueueStatus(
          item.sessionId,
          'AGENT_QUEUE_CANCELLED',
          '排队已取消。',
          undefined,
          item.turnId,
          item.clientMsgId ?? undefined,
          readDispatchVersion(item.payload.dispatchSeq) ?? undefined
        );
        if (readDispatchVersion(item.payload.dispatchSeq)) {
          this.sendAgentQueueTerminal(item, 'TURN_ABORTED', '任务已被用户中止');
        }
      }
      this.reportQueuePositions(agentId);
    }
  }

  private cancelSessionWaiters(sessionId: string): void {
    this.approvalGate.rejectBySession(sessionId);
    this.approvalGate.clearSessionPolicy(sessionId);
    this.sessionProjects.delete(sessionId);
    this.sessionPermissionModes.delete(sessionId);
    this.rejectPendingQuestions(sessionId);
    this.abortSessionRun(sessionId);
  }

  private sendStopAck(sessionId: string, epoch: string, runId?: string): void {
    this.sendRaw({ type: 'code.abort_ack', payload: {
      sessionId, stopEpoch: epoch, receiptStoreId: this.dispatchReceipts.id, ...(runId ? { runId } : {}),
    } });
  }

  private async stopVersionedSession(payload: Record<string, unknown>, stopEpoch: string): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    // M2/S10：该会话仍待原安装补交停工证据：不得把普通 stop ACK 改号重发代替补证。
    if (this.pendingStopEvidenceSessions.has(sessionId)) return;
    const requestedRun = typeof payload.runId === 'string' ? payload.runId : undefined;
    const local = this.dispatchReceipts.getStop(sessionId);
    const pending = this.pendingStopWrites.get(sessionId);
    if (BigInt(stopEpoch) < BigInt(pending ?? local.stopEpoch)) return;
    if (stopEpoch === local.stopAckEpoch) {
      this.sendStopAck(sessionId, stopEpoch, local.stopRunId ?? requestedRun);
      return;
    }
    if (this.stoppingEpochs.get(sessionId) === stopEpoch) return;
    // 先拦截启动。磁盘写入失败时保留此门，下次收到同版本仍可重试。
    this.pendingStopWrites.set(sessionId, stopEpoch);
    const activeRun = [...(this.runningBySession.get(sessionId) ?? [])].at(-1)?.runId;
    const outcome = await this.dispatchReceipts.beginStop(sessionId, stopEpoch, requestedRun ?? activeRun);
    if (this.pendingStopWrites.get(sessionId) === stopEpoch) this.pendingStopWrites.delete(sessionId);
    if (outcome.status === 'stale') return;
    if (outcome.status === 'confirmed') {
      this.sendStopAck(sessionId, stopEpoch, outcome.runId);
      return;
    }
    this.stoppingEpochs.set(sessionId, stopEpoch);
    const turns = [...(this.runningBySession.get(sessionId) ?? [])];
    const target = outcome.runId ?? turns.at(-1)?.runId;
    for (const turn of turns) turn.controller.abort();
    this.cancelSessionWaiters(sessionId);
    const cancel = this.sessionManager.cancel(sessionId);
    void this.finishVersionedStop(sessionId, stopEpoch, requestedRun ?? target, turns, cancel).catch(() => {
      this.blockedSessions.add(sessionId);
    }).finally(() => {
      if (this.stoppingEpochs.get(sessionId) === stopEpoch) this.stoppingEpochs.delete(sessionId);
    });
  }

  private async finishVersionedStop(
    sessionId: string, epoch: string, runId: string | undefined, turns: TurnExecution[], cancel: Promise<void>
  ): Promise<void> {
    const preparation = this.recoveringSessions.get(sessionId);
    const results = await Promise.allSettled([cancel, ...turns.map((turn) => turn.finished), preparation]);
    if (results.some((result) => result.status === 'rejected') || this.blockedSessions.has(sessionId)) {
      this.blockedSessions.add(sessionId);
      return;
    }
    if (!await this.dispatchReceipts.confirmStop(sessionId, epoch)) return;
    if (this.stoppingEpochs.get(sessionId) === epoch) this.stoppingEpochs.delete(sessionId);
    this.sendStopAck(sessionId, epoch, runId);
  }

  /**
   * 撤权拆成两个独立阶段：
   * 1) 立即收紧授权目录、封住起跑与接收，并回报目录收紧证明（即使个别会话停止仍挂起）；
   * 2) 会话停止独立收口：无在途工作的目标当场确认并逐个回精确 stopEpoch ACK，挂起目标交后台清理后回 ACK。
   */
  private async revokeProject(params: Record<string, unknown>): Promise<string[]> {
    const projectId = String(params.projectId ?? '');
    const authorizedDirs = params.authorizedDirs;
    if (!projectId || !Array.isArray(authorizedDirs) || !authorizedDirs.every((dir): dir is string => typeof dir === 'string') ||
        !Array.isArray(params.stops)) {
      throw new Error('Worker 项目撤权参数无效');
    }
    const stops = params.stops.map((entry: Record<string, unknown>) => {
      const sessionId = typeof entry?.sessionId === 'string' ? entry.sessionId : '';
      const epoch = readDispatchVersion(entry?.stopEpoch);
      if (!sessionId || !epoch) throw new Error('Worker 项目撤权停止目标无效');
      return { sessionId, epoch, runId: typeof entry.runId === 'string' ? entry.runId : undefined };
    });
    // 撤权自身会先中止在途轮次；若等停止版本落盘后再判断繁忙，刚被本撤权中止的轮次可能已经收尾而被误判为
    // 空闲，跳过后台清理确认并当场回报 stoppedSessionIds。这里在主动中止前冻结分类快照，确保撤权到达时仍有
    // 在途工作的目标始终走后台清理与精确 stopEpoch ACK 的延迟确认路径。
    const busyAtRevoke = new Map(stops.map(({ sessionId }) => [sessionId, this.hasInFlightWorkForRevoke(sessionId)]));
    if (!this.revokedCodeProjects.has(projectId)) {
      this.revokedCodeProjects.add(projectId);
      // 后续批次也先封住起跑。该项目的本机运行在准确的会话停止版本到来前开始取消。
      for (const [sessionId, owner] of this.sessionProjects) {
        if (owner === projectId) {
          for (const turn of this.runningBySession.get(sessionId) ?? []) turn.controller.abort();
          this.cancelSessionWaiters(sessionId);
        }
      }
    }
    // 直接按提交后的剩余授权重建，目录别名及已移除的链接都不会留下旧的真实根；
    // R8-ENG-6：旧快照中的已清理隔离目录（含别名）先剔除，不得复装。
    const codeDirs = new PathGuard(this.filterRemovedWorktreeDirs(authorizedDirs)).getAuthorizedDirs();
    const readDirs = new PathGuard([...codeDirs, ...(this.options.readOnlyDirs ?? [])]).getAuthorizedDirs();
    this.updateAuthorizedDirs(codeDirs);
    if (!this.sameAuthorizedDirectories(this.pathGuard.getAuthorizedDirs(), codeDirs) ||
        !this.sameAuthorizedDirectories(this.readGuard.getAuthorizedDirs(), readDirs)) {
      throw new Error('本机授权目录未完成同步');
    }
    for (const { sessionId } of stops) this.revokedCodeSessions.add(sessionId);
    // 先登记停止版本，挡住旧派发在清理期间起跑；随后把已确认、待确认与过期目标分开。
    const versions = await this.dispatchReceipts.beginStops(stops);
    const confirmed: string[] = [];
    const pending: Array<{ sessionId: string; epoch: string; runId?: string }> = [];
    stops.forEach((stop, index) => {
      const version = versions[index];
      if (version.status === 'stale') return;
      if (version.status === 'confirmed') {
        confirmed.push(stop.sessionId);
        return;
      }
      pending.push({ ...stop, runId: version.runId ?? stop.runId });
    });
    if (pending.length) {
      // 没有在途任务/准备的目标当场清理确认；仍挂起的目标交给后台，目录收紧确认不必等它。
      // 繁忙判定使用撤权到达时的冻结快照，不受本撤权主动中止后轮次收尾的先后影响。
      const immediate = pending.filter(({ sessionId }) => !busyAtRevoke.get(sessionId));
      const deferred = pending.filter(({ sessionId }) => busyAtRevoke.get(sessionId));
      if (immediate.length) confirmed.push(...await this.confirmProjectStops(immediate));
      if (deferred.length) this.scheduleProjectStopCleanup(projectId, deferred);
    }
    return [...new Set(confirmed)];
  }

  /** 撤权分类依据：会话在撤权到达时是否仍有在途轮次、恢复、准备或挂起工作。 */
  private hasInFlightWorkForRevoke(sessionId: string): boolean {
    return (this.runningBySession.get(sessionId)?.size ?? 0) > 0 || this.recoveringSessions.has(sessionId) ||
      this.dispatchCommands.has(sessionId) || this.creatingWorktrees.has(sessionId) ||
      this.blockedSessions.has(sessionId) || this.sessionManager.get(sessionId) !== null;
  }

  /** 执行一批撤权停止的取消与清理；只有清理完成的会话才落盘确认并逐个回精确 stopEpoch 的 ACK。 */
  private async confirmProjectStops(stops: Array<{ sessionId: string; epoch: string; runId?: string }>): Promise<string[]> {
    const cleanups = await Promise.allSettled(stops.map(async ({ sessionId, epoch }) => {
      const turns = [...(this.runningBySession.get(sessionId) ?? [])];
      const recovery = this.recoveringSessions.get(sessionId);
      for (const turn of turns) turn.controller.abort();
      this.cancelSessionWaiters(sessionId);
      const results = await Promise.allSettled([this.sessionManager.cancel(sessionId), ...turns.map((turn) => turn.finished), recovery]);
      if (results.some((result) => result.status === 'rejected') || this.blockedSessions.has(sessionId)) return null;
      const session = this.sessionManager.get(sessionId);
      if (session) await this.closeInterruptedPreparation(sessionId, session, this.sessionCwds.get(sessionId) ?? '');
      return this.blockedSessions.has(sessionId) ? null : { sessionId, epoch };
    }));
    const confirmed = new Set(await this.dispatchReceipts.confirmStops(
      cleanups.flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : [])));
    for (const { sessionId, epoch, runId } of stops) {
      if (confirmed.has(sessionId)) this.sendStopAck(sessionId, epoch, runId);
    }
    return [...confirmed];
  }

  /** 后台收口挂起的撤权停止；结果只通过逐目标 stop ACK 回报 Hub，失败保留待办等待重放。 */
  private scheduleProjectStopCleanup(projectId: string, stops: Array<{ sessionId: string; epoch: string; runId?: string }>): void {
    const batchKey = `${projectId}:${stops.map(({ sessionId, epoch }) => `${sessionId}:${epoch}`).join(',')}`;
    if (this.projectRevocations.has(batchKey)) return;
    const cleanup = (async () => {
      // 等在途的接收登记结束。后续接收已由 revokedCodeSessions 挡住。
      await Promise.all(stops.map(({ sessionId }) => this.dispatchCommands.get(sessionId)));
      if (this.stopped) return [];
      const versions = await this.dispatchReceipts.beginStops(stops);
      const pending = stops
        .map((stop, index) => ({ ...stop, runId: versions[index].runId ?? stop.runId }))
        .filter((_, index) => versions[index].status === 'pending');
      if (!pending.length) return [];
      return this.confirmProjectStops(pending);
    })().catch(() => []).finally(() => this.projectRevocations.delete(batchKey));
    this.projectRevocations.set(batchKey, cleanup);
  }

  private sameAuthorizedDirectories(actual: string[], expected: string[]): boolean {
    const roots = new Set(actual.map((dir) => this.normalizeWorktreePath(dir)));
    return roots.size === expected.length && expected.every((dir) => roots.has(this.normalizeWorktreePath(dir)));
  }

  /** 同会话按接收顺序登记起跑、查询及停止，不持锁等待助手或清理。 */
  private async runDispatchCommand(sessionId: string, socket: WebSocket | undefined, fn: () => Promise<void>): Promise<void> {
    const previous = this.dispatchCommands.get(sessionId) ?? Promise.resolve();
    const command = previous.then(() => {
      if (this.stopped || (socket && this.ws !== socket)) return;
      return fn();
    });
    const tail = command.catch(() => undefined);
    this.dispatchCommands.set(sessionId, tail);
    try {
      await command;
    } finally {
      if (this.dispatchCommands.get(sessionId) === tail) this.dispatchCommands.delete(sessionId);
    }
  }

  // -------------------------------------------------------------------------
  // M2/S10：执行许可（桌面壳 ↔ Worker 私有管道）与执行门
  // -------------------------------------------------------------------------

  private isDeviceExecutionMode(): boolean {
    return this.deviceTicketProvider !== null;
  }

  /** 执行许可的本地截止：设备模式必须在当前连接代已武装且当前单调时刻严格早于截止（等于截止即过期）。 */
  private isExecutionGateOpen(nowMs = this.monotonicNow()): boolean {
    if (!this.isDeviceExecutionMode()) return true;
    const permit = this.executionPermit;
    if (permit.sealed || !permit.armed || permit.deadlineAtMs === null) return false;
    if (nowMs >= permit.deadlineAtMs) return false;
    const connectionId = this.deviceRegistration?.connectionId ?? null;
    return Boolean(connectionId && permit.connectionId === connectionId);
  }

  /** 与 Hub 的 rpcMethodRequiresExecutionPermit 同一白名单：控制/对账类方法不受执行门限制。 */
  private executionRpcAllowed(method: string): boolean {
    if (!this.isDeviceExecutionMode()) return true;
    return [
      'projects.add_dir',
      'projects.revoke',
      'projects.sync_dirs',
      'workflow.state',
      'code.capabilities',
      'code.claude_manifest_refresh',
      'worktree.status',
    ].includes(method);
  }

  /** 挂接私有执行管道：测试注入优先；生产设备票模式使用 stdin/stdout（CLI 长令牌模式不挂接）。 */
  private attachExecutionPipe(): void {
    if (!this.deviceTicketProvider) return;
    const injected = this.options.deviceExecutionPipe;
    const fromEnv = process.env.NBOT_WORKER_AUTH_MODE === 'device-ticket';
    const input = injected?.input ?? (fromEnv ? process.stdin : null);
    const output = injected?.output ?? (fromEnv ? process.stdout : null);
    if (!input || !output) return;
    this.executionPipeInput = input;
    this.executionPipeOutput = output;
    input.on('data', this.onExecutionPipeData);
    input.resume?.();
  }

  private detachExecutionPipe(): void {
    if (this.executionPipeInput) {
      this.executionPipeInput.removeListener('data', this.onExecutionPipeData);
    }
    this.executionPipeInput = null;
    this.executionPipeOutput = null;
    this.executionPipeBuffer = '';
  }

  private readonly onExecutionPipeData = (chunk: Buffer | string): void => {
    this.executionPipeBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (this.executionPipeBuffer.length > 256 * 1024) {
      this.executionPipeBuffer = '';
      return;
    }
    for (;;) {
      const index = this.executionPipeBuffer.indexOf('\n');
      if (index < 0) break;
      const line = this.executionPipeBuffer.slice(0, index).trim();
      this.executionPipeBuffer = this.executionPipeBuffer.slice(index + 1);
      if (line) this.handleExecutionPipeLine(line);
    }
  };

  private writeExecutionPipe(msg: Record<string, unknown>): boolean {
    const output = this.executionPipeOutput;
    if (!output) return false;
    try {
      output.write(`${JSON.stringify(msg)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** 新连接建立（尚未注册）：清空旧代执行状态与待重放帧；执行门保持关闭直到首份许可确认。 */
  private resetExecutionPermitForNewConnection(): void {
    if (!this.isDeviceExecutionMode()) return;
    this.permitGeneration += 1;
    if (this.executionGateTimer) {
      clearTimeout(this.executionGateTimer);
      this.executionGateTimer = null;
    }
    this.executionPermit = {
      connectionId: null,
      armed: false,
      armedSequence: null,
      armedChallengeId: null,
      deadlineAtMs: null,
      sealed: false,
      lastChallenge: null,
    };
    // 旧连接的持久帧（终态/队列/审批）绝不带入新连接重放。
    this.replayBuffer.length = 0;
    this.replayKeys.clear();
  }

  /** 注册确认后绑定连接代：旧代状态作废，执行门关闭直到本代首份许可确认。 */
  private bindExecutionConnection(connectionId: string): void {
    if (!this.isDeviceExecutionMode()) return;
    if (this.executionGateTimer) {
      clearTimeout(this.executionGateTimer);
      this.executionGateTimer = null;
    }
    this.executionPermit = {
      connectionId,
      armed: false,
      armedSequence: null,
      armedChallengeId: null,
      deadlineAtMs: null,
      sealed: false,
      lastChallenge: null,
    };
  }

  /** 封代：关闭执行门并立即停止本机执行（中止在途轮次、清理队列/审批、关闭运行时），丢弃旧代帧。 */
  private sealExecutionGate(reason: string): void {
    if (!this.isDeviceExecutionMode()) return;
    const permit = this.executionPermit;
    permit.armed = false;
    permit.armedSequence = null;
    permit.armedChallengeId = null;
    permit.deadlineAtMs = null;
    permit.sealed = true;
    permit.lastChallenge = null;
    if (this.executionGateTimer) {
      clearTimeout(this.executionGateTimer);
      this.executionGateTimer = null;
    }
    // 旧代队列与终态绝不进入新连接：清空重放缓冲并取消排队/在途轮次。
    this.replayBuffer.length = 0;
    this.replayKeys.clear();
    this.abortAllActiveTurns();
    this.approvalGate.rejectAllOnDisconnect();
    this.rejectPendingQuestions();
    this.options.onDisconnectCleanup?.();
    void this.sessionManager.interruptAll(reason).catch(() => undefined);
  }

  private handlePermitChallenge(payload: Record<string, unknown> | undefined, socket?: WebSocket): void {
    if (!this.isDeviceExecutionMode() || !socket || this.ws !== socket) return;
    const parsed = WorkerPermitChallengeSchema.safeParse(payload);
    if (!parsed.success) return;
    const challenge = parsed.data;
    const registration = this.deviceRegistration;
    const permit = this.executionPermit;
    if (!registration || permit.sealed || permit.connectionId !== challenge.connectionId) return;
    if (registration.connectionId !== challenge.connectionId) return;
    if (permit.lastChallenge && challenge.sequence <= permit.lastChallenge.sequence) return;
    permit.lastChallenge = { challengeId: challenge.challengeId, sequence: challenge.sequence };
    // 原样转发给桌面壳；由壳以自身单调时钟发出许可请求并裁定本机截止。
    this.writeExecutionPipe({
      type: 'permit.challenge',
      connectionId: challenge.connectionId,
      sequence: challenge.sequence,
      challengeId: challenge.challengeId,
      expiresInMs: challenge.expiresInMs,
    });
  }

  private handlePermitGranted(payload: Record<string, unknown> | undefined, socket?: WebSocket): void {
    if (!this.isDeviceExecutionMode() || !socket || this.ws !== socket) return;
    const parsed = WorkerPermitGrantSchema.safeParse(payload);
    if (!parsed.success) return;
    const grant = parsed.data;
    const registration = this.deviceRegistration;
    const permit = this.executionPermit;
    if (!registration || permit.sealed || permit.connectionId !== grant.connectionId) return;
    if (registration.connectionId !== grant.connectionId) return;
    if (!permit.lastChallenge || permit.lastChallenge.challengeId !== grant.challengeId ||
        permit.lastChallenge.sequence !== grant.sequence) return;
    this.writeExecutionPipe({
      type: 'permit.granted',
      connectionId: grant.connectionId,
      sequence: grant.sequence,
      challengeId: grant.challengeId,
      expiresInMs: grant.expiresInMs,
    });
  }

  /** 处理桌面壳经私有管道下发的执行指令（只接受白名单消息；其余行忽略）。 */
  private handleExecutionPipeLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type === 'permit.request') {
      const connectionId = typeof msg.connectionId === 'string' ? msg.connectionId : '';
      const challengeId = typeof msg.challengeId === 'string' ? msg.challengeId : '';
      const sequence = typeof msg.sequence === 'number' && Number.isInteger(msg.sequence) ? msg.sequence : 0;
      const permit = this.executionPermit;
      const registration = this.deviceRegistration;
      if (!registration || permit.sealed || sequence <= 0) return;
      if (registration.connectionId !== connectionId || permit.connectionId !== connectionId) return;
      if (!permit.lastChallenge || permit.lastChallenge.challengeId !== challengeId || permit.lastChallenge.sequence !== sequence) return;
      this.sendRaw({
        type: WORKER_PERMIT_FRAMES.request,
        payload: { connectionId, sequence, challengeId },
      }, false);
      return;
    }
    if (msg.type === 'permit.arm') {
      const connectionId = typeof msg.connectionId === 'string' ? msg.connectionId : '';
      const challengeId = typeof msg.challengeId === 'string' ? msg.challengeId : '';
      const sequence = typeof msg.sequence === 'number' && Number.isInteger(msg.sequence) ? msg.sequence : 0;
      const remainingMs = typeof msg.remainingMs === 'number' && Number.isFinite(msg.remainingMs) ? Math.floor(msg.remainingMs) : 0;
      const permit = this.executionPermit;
      const registration = this.deviceRegistration;
      if (!registration || permit.sealed || sequence <= 0 || remainingMs <= 0) return;
      if (registration.connectionId !== connectionId || permit.connectionId !== connectionId) return;
      if (!permit.lastChallenge || permit.lastChallenge.challengeId !== challengeId || permit.lastChallenge.sequence !== sequence) return;
      // 序号必须单调递增：旧序号武装请求一律忽略。
      if (permit.armedSequence !== null && sequence < permit.armedSequence) return;
      permit.armed = true;
      permit.armedSequence = sequence;
      permit.armedChallengeId = challengeId;
      permit.deadlineAtMs = this.monotonicNow() + remainingMs;
      if (this.executionGateTimer) clearTimeout(this.executionGateTimer);
      this.executionGateTimer = setTimeout(() => {
        this.executionGateTimer = null;
        if (this.executionPermit.armedSequence !== sequence) return;
        // 到期（等于截止即过期）：封代并立即停止在途执行。
        this.sealExecutionGate('permit_expired');
      }, remainingMs);
      this.executionGateTimer.unref?.();
      this.sendRaw({
        type: WORKER_PERMIT_FRAMES.confirm,
        payload: { connectionId, sequence, challengeId },
      }, false);
      return;
    }
    if (msg.type === 'job.ack') {
      const runId = typeof msg.runId === 'string' ? msg.runId : '';
      const ok = msg.ok === true;
      const waiter = this.pendingJobAcks.get(runId);
      if (!waiter) return;
      this.pendingJobAcks.delete(runId);
      clearTimeout(waiter.timer);
      waiter.resolve(ok);
      return;
    }
    if (msg.type === 'stop.pending') {
      const sessions = Array.isArray(msg.sessions)
        ? msg.sessions.filter((value): value is string => typeof value === 'string' && /^[a-f\d-]{36}$/i.test(value))
        : [];
      for (const sessionId of sessions) this.pendingStopEvidenceSessions.add(sessionId);
      const storeId = this.dispatchReceipts.id;
      if (storeId && sessions.length) {
        void this.dispatchReceipts.markStopEvidencePending(sessions, storeId).catch(() => undefined);
      }
      return;
    }
    if (msg.type === 'stop.confirmed') {
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      const stopEpoch = typeof msg.stopEpoch === 'string' ? msg.stopEpoch : '';
      if (!sessionId || !/^(0|[1-9][0-9]{0,18})$/.test(stopEpoch) || stopEpoch === '0') return;
      this.pendingStopEvidenceSessions.delete(sessionId);
      const storeId = this.dispatchReceipts.id;
      if (storeId) {
        void this.dispatchReceipts.confirmStopEvidence(sessionId, stopEpoch, storeId).catch(() => undefined);
      }
    }
  }

  /** 读取本分区待补证会话清单（壳写于 Worker 运行目录；非秘密标识）。 */
  private async loadPendingStopEvidence(): Promise<void> {
    if (!this.isDeviceExecutionMode()) return;
    try {
      const raw = await fs.promises.readFile(path.join(this.nbotHome, 'pending-stop-evidence.json'), 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown; sessions?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.sessions)) return;
      const sessions = parsed.sessions.filter(
        (value): value is string => typeof value === 'string' && /^[a-f\d-]{36}$/i.test(value)
      );
      for (const sessionId of sessions) this.pendingStopEvidenceSessions.add(sessionId);
      const storeId = this.dispatchReceipts.id;
      if (storeId && sessions.length) {
        await this.dispatchReceipts.markStopEvidencePending(sessions, storeId);
      }
    } catch {
      // 清单缺失/损坏不阻断启动；补证状态仍由壳的停工账本兜底。
    }
  }

  /** 执行前向桌面壳持久登记原键与本次 Job；只有壳落盘成功回执才放行执行。 */
  private async registerExecutionJob(keys: {
    receiptStoreId: string;
    sessionId: string;
    clientMsgId: string;
    dispatchSeq: string;
    stopEpoch: string;
    runId: string;
  }): Promise<boolean> {
    if (!this.isDeviceExecutionMode()) return true;
    if (!this.executionPipeOutput) return false;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        const waiter = this.pendingJobAcks.get(keys.runId);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.pendingJobAcks.delete(keys.runId);
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), this.executionAckTimeoutMs);
      timer.unref?.();
      this.pendingJobAcks.set(keys.runId, { resolve: finish, timer });
      const written = this.writeExecutionPipe({
        type: 'job.accepted',
        receiptStoreId: keys.receiptStoreId,
        sessionId: keys.sessionId,
        clientMsgId: keys.clientMsgId,
        dispatchSeq: keys.dispatchSeq,
        runId: keys.runId,
        stopEpoch: keys.stopEpoch,
      });
      if (!written) finish(false);
    });
  }

  /** 开始执行证明：先校验执行门仍开启，再持久写入 startedAt；成功后才允许接触外部助手。 */
  private async markExecutionJobStarted(keys: {
    receiptStoreId: string;
    sessionId: string;
    clientMsgId: string;
    dispatchSeq: string;
    runId: string;
  }): Promise<boolean> {
    if (!this.isExecutionGateOpen()) return false;
    try {
      const marked = await this.dispatchReceipts.markStarted(
        keys.sessionId,
        keys.clientMsgId,
        keys.dispatchSeq,
        keys.receiptStoreId
      );
      if (!marked) return false;
    } catch {
      // 落盘失败：绝不冒充已开始，也不得继续启动执行。
      return false;
    }
    if (this.isDeviceExecutionMode()) {
      if (!this.writeExecutionPipe({ type: 'job.started', runId: keys.runId })) return false;
    }
    return true;
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    const interval = this.options.heartbeatIntervalMs ?? 15000;
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || !this.connected) return;
      this.reportAgentHeartbeat();
      this.pruneAgentQueues();
      void this.detectAgentStatuses().then((agents) => {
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

  private async handleHubMessage(msg: HubIncomingMessage, socket?: WebSocket): Promise<void> {
    const payload = msg.payload;
    if (msg.type === 'worker.registered') {
      this.handleWorkerRegistered(payload, socket);
      return;
    }
    if (msg.type === 'worker.error') {
      this.handleWorkerErrorFrame(payload, socket);
      return;
    }
    if (msg.type === WORKER_PERMIT_FRAMES.challenge) {
      this.handlePermitChallenge(payload, socket);
      return;
    }
    if (msg.type === WORKER_PERMIT_FRAMES.granted) {
      this.handlePermitGranted(payload, socket);
      return;
    }
    if (payload && msg.type === 'code.stream_ack') {
      this.ackStream(payload);
      return;
    }
    if (payload && (msg.type === 'code.run_turn' || msg.type === 'code.queue_receipt_probe' || msg.type === 'code.abort_session')) {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
      if (!sessionId) return;
      // 按 WS 到达顺序取版本。等待磁盘或会话入口期间降权会使这一帧失去启动资格。
      const permissionEpoch = this.permissionEpoch(sessionId, payload.permissionMode);
      const stopEpoch = msg.type === 'code.abort_session' ? readDispatchVersion(payload.stopEpoch) : null;
      if (stopEpoch) {
        const { stopEpoch: current, stopAckEpoch } = this.dispatchReceipts.getStop(sessionId);
        const queued = this.pendingStopWrites.get(sessionId) ?? current;
        // 停止落盘在会话队列中串行，收到更新的停止版本时先封住仍在等待的启动。
        if (BigInt(stopEpoch) > BigInt(stopAckEpoch) && BigInt(stopEpoch) > BigInt(queued)) {
          this.pendingStopWrites.set(sessionId, stopEpoch);
        }
      }
      await this.runDispatchCommand(sessionId, socket, async () => {
        if (msg.type === 'code.run_turn') {
          await this.acceptRunTurn(sessionId, { ...payload, permissionEpoch }, socket);
        } else if (msg.type === 'code.queue_receipt_probe') {
          await this.handleReceiptProbe(payload);
        } else if (payload.stopEpoch === undefined) {
          this.cancelSessionWaiters(sessionId);
          void this.sessionManager.cancel(sessionId).catch(() => undefined);
        } else {
          if (stopEpoch) await this.stopVersionedSession(payload, stopEpoch);
        }
      });
      return;
    }

    if (msg.type === 'code.session_settings' && msg.payload) {
      const sessionId = String(msg.payload.sessionId ?? '');
      if (!sessionId) return;
      const projectId = String(msg.payload.projectId ?? '');
      if (projectId) this.sessionProjects.set(sessionId, projectId);
      this.applySessionPermission(sessionId, msg.payload.permissionMode);
      // 模型/档位变化不在这里直接关闭会话：下一条消息由 ensure 比较选项，
      // 优先原地切，必要时才续接或重建，避免设置一改就丢上下文。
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

    if (msg.type === 'code.approval_decision' && msg.payload) {
      const sessionId = String(msg.payload.sessionId ?? '');
      const workerReqId = String(msg.payload.workerReqId ?? '');
      const decision = msg.payload.decision as ApprovalDecision;
      const resolved = this.approvalGate.resolveDecision(workerReqId, decision);
      this.sendRaw({
        type: 'code.approval_ack',
        payload: {
          sessionId,
          workerReqId,
          receivedAt: new Date().toISOString(),
        },
      });
      this.options.onApprovalDecision?.({ sessionId, workerReqId, decision });
      if (resolved && decision === 'abort') {
        this.approvalGate.rejectBySession(sessionId);
        this.approvalGate.clearSessionPolicy(sessionId);
        this.sessionProjects.delete(sessionId);
        this.sessionPermissionModes.delete(sessionId);
        this.rejectPendingQuestions(sessionId);
        this.abortSessionRun(sessionId);
        void this.sessionManager.cancel(sessionId);
      }
      return;
    }

    if (msg.type === 'rpc.request' && msg.reqId && msg.method) {
      await this.handleRpcRequest(msg.reqId, msg.method, msg.params ?? {}, socket);
    }
  }

  /** 在启动或进入本机队列前保存接收身份。重发只回原身份。 */
  private async acceptRunTurn(sessionId: string, payload: Record<string, unknown>, socket?: WebSocket): Promise<void> {
    if (this.revokedCodeSessions.has(sessionId) || this.revokedCodeProjects.has(String(payload.projectId ?? ''))) return;
    // M2/S10：执行门未武装（首份许可未确认）或已封代：直接忽略晚到任务，不写收据、不回执、不执行。
    if (!this.isExecutionGateOpen()) return;
    const clientMsgId =
      typeof payload.clientMsgId === 'string' && payload.clientMsgId.trim()
        ? payload.clientMsgId.trim()
        : '';
    if (clientMsgId.includes('\0') || clientMsgId.length > 64) return;
    const leaseToken = typeof payload.leaseToken === 'string' ? payload.leaseToken.trim() || null : null;
    const turnId = randomUUID();
    if (payload.dispatchSeq !== undefined) {
      const dispatchSeq = readDispatchVersion(payload.dispatchSeq);
      const stopEpoch = readDispatchVersion(payload.stopEpoch);
      if (!dispatchSeq || dispatchSeq === '0' || !stopEpoch || !clientMsgId || typeof payload.receiptStoreId !== 'string') return;
      const receipt = await this.dispatchReceipts.accept({ sessionId, clientMsgId, dispatchSeq, stopEpoch, runId: turnId }, payload.receiptStoreId);
      if (!receipt || this.stopped || (socket && this.ws !== socket)) return;
      if (!receipt.first) {
        this.sendDispatchReceipt(receipt.receipt, leaseToken);
        return;
      }
      // M2/S10：放行执行前先让桌面壳持久登记原键与本次 Job；壳未落盘确认则不得启动。
      const registered = await this.registerExecutionJob({
        receiptStoreId: payload.receiptStoreId,
        sessionId,
        clientMsgId,
        dispatchSeq,
        stopEpoch,
        runId: turnId,
      });
      if (!registered || this.stopped || (socket && this.ws !== socket)) {
        if (!this.isDeviceExecutionMode()) {
          // 非设备模式（CLI 旧通道）不存在壳登记失败，保持既有行为。
        } else {
          this.rememberCompletedDispatch(turnId);
          this.sendTurnTerminal(sessionId, turnId, '未执行：本机停工账本登记失败，已阻止启动。', clientMsgId, 'EXECUTION_LEDGER_FAILED', dispatchSeq);
          return;
        }
      }
      this.sendQueueAck(sessionId, clientMsgId, turnId, leaseToken, dispatchSeq);
    } else {
      if (!this.canStartTurn(sessionId, payload)) return;
      if (clientMsgId) {
        const key = `${sessionId}:${clientMsgId}`;
        const acceptedRunId = this.acceptedQueueMessages.get(key);
        if (acceptedRunId) {
          this.sendQueueAck(sessionId, clientMsgId, acceptedRunId, leaseToken);
          return;
        }
        this.acceptedQueueMessages.set(key, turnId);
        this.trimAcceptedQueueMessages();
        this.sendQueueAck(sessionId, clientMsgId, turnId, leaseToken);
      }
    }
    void this.handleRunTurn({ ...payload, clientMsgId }, { turnId }).catch(() => undefined);
  }

  /** 执行单次 Code 会话派活（按 sessionId 独立运行，允许同目录多会话并行互不阻塞） */
  private async handleRunTurn(
    payload: Record<string, unknown>,
    options: { fromQueue?: boolean; turnId: string }
  ): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const agentId = payload.agentId as CodeAgentId;
    const cwd = String(payload.cwd ?? '');
    const userPrompt = String(payload.prompt ?? '');
    const workflowSkill = (payload.workflowSkill as WorkflowSkillId) ?? 'auto';
    const workflowMode = readWorkflowMode(payload.workflowMode);
    const webSearchMode = readWebSearchMode(payload.webSearchMode);
    const mcpPolicy = readMcpPolicy(payload.mcpPolicy);
    const modelOptions = readModelOptions(payload.modelOptions);
    const projectId = String(payload.projectId ?? '');
    const workloadCwd = String(payload.cwd ?? '');
    const { turnId } = options;
    const clientMsgId = typeof payload.clientMsgId === 'string' ? payload.clientMsgId : '';
    const dispatchSeq = readDispatchVersion(payload.dispatchSeq) ?? undefined;
    const identity = { runId: turnId, ...(clientMsgId ? { clientMsgId } : {}), ...(dispatchSeq ? { dispatchSeq } : {}) };
    const stopEpochValue = readDispatchVersion(payload.stopEpoch);
    const executionKeys =
      dispatchSeq && clientMsgId && typeof payload.receiptStoreId === 'string' && stopEpochValue
        ? {
            receiptStoreId: payload.receiptStoreId,
            sessionId,
            clientMsgId,
            dispatchSeq,
            stopEpoch: stopEpochValue,
            runId: turnId,
          }
        : null;
    let terminalOutcome: 'done' | 'error' | 'aborted' = 'aborted';
    const rejectTurn = (content: string, code: string) => {
      if (dispatchSeq) this.rememberCompletedDispatch(turnId);
      if (clientMsgId) this.sendTurnTerminal(sessionId, turnId, content, clientMsgId, code, dispatchSeq);
      if (options.fromQueue && releaseAgentTurn(this.agentActiveSessions, String(agentId), turnId)) {
        this.reportAgentIdle([{ agentId: String(agentId), sessionId }]);
        this.pumpAgentQueue(String(agentId));
      }
    };
    const rawContextExclusion = payload.contextExclusion;
    const parsedExclusion = rawContextExclusion === undefined || rawContextExclusion === null
      ? null : ContextExclusionSnapshotSchema.safeParse(rawContextExclusion);
    const contextSnapshot = parsedExclusion?.success ? parsedExclusion.data : null;
    const excludedIds: WorkflowItemId[] = contextSnapshot
      ? [...new Set([...contextSnapshot.onceExcludedIds, ...contextSnapshot.sessionExcludedIds])] : [];
    const contextActive = excludedIds.length > 0;
    const receiptStoreId = typeof payload.receiptStoreId === 'string' ? payload.receiptStoreId : undefined;
    const blockedContextTurn = async (
      reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' | 'CONTEXT_SCOPE_CHANGED' = 'CONTEXT_EXCLUSION_UNSUPPORTED'
    ) => {
      if (contextSnapshot && contextActive && clientMsgId) {
        // 只在尚未接触任何外部助手前调用；带同派发身份的版本化证明随本地收据持久化以便重连重放。
        const proof: ContextBlockedProof | undefined = dispatchSeq && receiptStoreId
          ? { v: 1, notSubmittedToAssistant: true, reason } : undefined;
        await this.deliverContextEvidence({
          sessionId, clientMsgId, runId: turnId, dispatchSeq, receiptStoreId, snapshot: contextSnapshot,
          delivery: {
            clientMsgId, state: 'blocked', effectiveExcludedIds: excludedIds, includedIds: [],
            deliveredAt: null, reason,
          },
          readEvidence: [],
          ...(proof ? { notSubmittedToAssistant: proof } : {}),
        });
      }
      rejectTurn('任务已在执行前阻断：当前运行通道无法保障排除所选 NBot 附加项', reason);
    };
    if (!this.isExecutionGateOpen()) {
      rejectTurn('未执行：本机执行许可尚未确认或已到期。', 'PERMIT_NOT_READY');
      return;
    }
    if (!this.canStartTurn(sessionId, payload)) {
      rejectTurn('任务已被用户中止', 'TURN_ABORTED');
      return;
    }
    // R6/S-B16：目标目录正在删除时立即拒绝，先回执再发终态，避免 Hub 无限重派。
    if (workloadCwd && this.isWorktreeRemovalInProgress(workloadCwd)) {
      rejectTurn('未执行：隔离目录正在清理，请稍后重新发送。', 'WORKTREE_REMOVING');
      return;
    }
    // R1：旧进程未确认退出时阻断该会话，绝不带着不确定状态继续执行/恢复
    if (this.blockedSessions.has(sessionId)) {
      rejectTurn('未执行：上次遗留的外部助手进程尚未确认退出，请先处理恢复阻断后重试。', 'RECOVERY_BLOCKED');
      return;
    }
    if (this.recoveringSessions.has(sessionId)) {
      rejectTurn('未执行：原生会话仍在恢复，请稍后重试。', 'RECOVERY_BLOCKED');
      return;
    }
    const handoffSummary = typeof payload.handoffSummary === 'string' ? payload.handoffSummary : '';
    if ((rawContextExclusion !== undefined && rawContextExclusion !== null && !contextSnapshot) ||
        (contextActive && (workflowMode !== 'nbot' || workflowSkill === 'none' ||
          excludedIds.some((id) => !applicableContextExclusionId(id, workflowMode, workflowSkill)))) ||
        (contextActive && handoffSummary.trim())) {
      // 非法快照、没有可排除通道或带不透明交接摘要的路径都在接触外部助手前阻断。
      await blockedContextTurn();
      return;
    }
    if (projectId) this.sessionProjects.set(sessionId, projectId);
    if (workloadCwd) this.sessionCwds.set(sessionId, workloadCwd);
    if (!options?.fromQueue) {
      if (
        !acquireAgentTurn(
          this.agentActiveSessions,
          String(agentId),
          sessionId,
          turnId
        )
      ) {
        this.enqueueAgentRun({
          agentId: String(agentId),
          sessionId,
          payload,
          turnId,
        });
        return;
      }
      this.reportAgentRunning(String(agentId));
    }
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
    this.rejectPendingQuestions(sessionId);
    const running = this.runningBySession.get(sessionId) ?? new Set<TurnExecution>();
    const olderTurns = [...running];
    const prev = this.activeTurns.get(sessionId);
    prev?.abort();
    const controller = new AbortController();
    this.activeTurns.set(sessionId, controller);
    let finished!: () => void;
    const completion = new Promise<void>((resolve) => { finished = resolve; });
    const execution = { runId: turnId, controller, finished: completion };
    running.add(execution);
    this.runningBySession.set(sessionId, running);
    const canStart = () => this.activeTurns.get(sessionId) === controller && this.canStartTurn(sessionId, payload, controller.signal);

    let terminalSent = false;
    let nativeTurn = false;
    try {
      if (olderTurns.length) {
        await this.sessionManager.cancel(sessionId);
        await Promise.all(olderTurns.map((turn) => turn.finished));
      }
      if (this.reconnectAuthorization) await this.waitForReconnectAuthorization(controller.signal);
      if (!canStart()) return;
      if (dispatchSeq) {
        for (const [queuedAgent, queue] of this.agentTurnQueues) {
          const old = cancelQueuedAgentTurns(queue, sessionId);
          if (!old.removed.length) continue;
          this.agentTurnQueues.set(queuedAgent, old.queue);
          for (const item of old.removed) this.sendAgentQueueTerminal(item, 'TURN_ABORTED', '任务已被新轮次接替');
          this.reportQueuePositions(queuedAgent);
        }
      }
      const safeCwd = this.pathGuard.assertAuthorized(cwd);
      const adapter = this.adapters[agentId];
      if (!adapter) {
        throw new Error(`未知的外部代码助手标识：${agentId}`);
      }

      // 内存中包装 coding_flow 规范（红线 4：严禁向目标目录写入任何工作流文件）
      // M9 S4a：Agent 切换后的第一条消息先注入交接摘要；带排除要求时不走不透明摘要
      const promptForAgent = handoffSummary
        ? `${handoffSummary}\n\n用户新消息：\n${userPrompt}`
        : userPrompt;
      const wrapped: WorkflowWrappedPromptResult = buildWorkflowWrappedPrompt({
        ...this.workflowPromptContext(safeCwd, workflowSkill, workflowMode, excludedIds,
          () => canStart() && this.pathGuard.isPathAuthorized(safeCwd)),
        userPrompt: promptForAgent,
      });
      if (contextActive) {
        if (wrapped.exclusionError) {
          await blockedContextTurn('CONTEXT_EXCLUSION_UNSUPPORTED');
          return;
        }
        const verificationError = verifyWorkflowWrappedExclusions(wrapped, excludedIds, { workflowSkill, workflowMode });
        if (verificationError) {
          await blockedContextTurn('CONTEXT_EXCLUSION_UNSUPPORTED');
          return;
        }
      }
      let deliveryPromise: Promise<void> | null = null;
      /** 适配器真实接收确认才触发送达；回调失败保持 unknown，绝不伪造送达或引发重跑。 */
      const confirmDelivered = (): Promise<void> => {
        if (!contextActive || !contextSnapshot || !clientMsgId) return Promise.resolve();
        if (!deliveryPromise) {
          deliveryPromise = this.deliverContextEvidence({
            sessionId, clientMsgId, runId: turnId, dispatchSeq, receiptStoreId, snapshot: contextSnapshot,
            delivery: {
              clientMsgId, state: 'delivered', effectiveExcludedIds: excludedIds,
              includedIds: [...wrapped.includedIds], deliveredAt: new Date().toISOString(), reason: null,
            },
            readEvidence: wrapped.readEvidence.slice(0, 16).map(({ itemId, at }) => ({
              itemId, at, purpose: 'injection' as const,
            })),
          }).catch(() => undefined);
        }
        return deliveryPromise;
      };

      // M2/S10：仅桌面设备票模式需要在本地启动前再次核验执行许可并持久落盘开始执行证明（发送 job.started 给壳）；
      // CLI 旧通道没有桌面壳停工账本，保持既有收据与启动行为零回归。
      if (executionKeys && this.isDeviceExecutionMode()) {
        const started = await this.markExecutionJobStarted(executionKeys);
        if (!started) {
          rejectTurn('未执行：执行许可核验或开始执行证明落盘失败。', 'EXECUTION_NOT_STARTED');
          return;
        }
      }

      const requestedRuntimeKind =
        typeof payload.runtimeKind === 'string'
          ? (payload.runtimeKind as RuntimeKind)
          : undefined;
      let nativeRuntime = requestedRuntimeKind
        ? this.runtimeRegistry.resolve(agentId, requestedRuntimeKind)
        : undefined;
      if (nativeRuntime) {
        const nativeStatus = await nativeRuntime.detect().catch((err) => ({
          ready: false,
          reason: err instanceof Error ? err.message : String(err),
        }));
        if (this.reconnectAuthorization) await this.waitForReconnectAuthorization(controller.signal);
        if (!canStart()) return;
        if (!nativeStatus.ready) {
          // 原生通道不可用时显式标记回退，绝不静默；随后走旧 ACP/CLI 路径
          this.sendRaw({
            type: 'code.stream',
            payload: {
              sessionId,
              ...identity,
              eventId: `fallback-${sessionId}-${Date.now()}`,
              kind: 'status',
              content: `原生通道不可用，已回退到 ACP/CLI：${
                nativeStatus.reason ?? '未知原因'
              }`,
              payload: {
                fallback: true,
                runtimeKind: requestedRuntimeKind,
                reason: nativeStatus.reason ?? '原生通道不可用',
              },
              externalSessionRef: undefined,
            },
          });
          nativeRuntime = undefined;
        }
      }
      if (nativeRuntime) {
        const resumeRef = typeof payload.sessionRef === 'string' ? payload.sessionRef : undefined;
        const nativeSessionOptions: SessionOptions = {
          nbotSessionId: sessionId,
          cwd: safeCwd,
          permissionMode: this.sessionPermissionModes.get(sessionId) ?? 'approval',
          model: typeof payload.model === 'string' ? payload.model : null,
          reasoningEffort: typeof payload.reasoningEffort === 'string' ? payload.reasoningEffort : null,
          modelOptions,
          workflowMode,
          webSearchMode,
          mcpPolicy,
          mcpServers: resolveMcpServerUrls(payload.mcpServers, this.options.hubWsUrl),
          attachmentsDir: this.attachmentStore.rootDir,
          ...(nativeRuntime.runtimeKind === 'codex-app-server' && wrapped.workflowDir
            ? { workflowBundleDir: wrapped.workflowDir } : {}),
          ...(contextSnapshot ? { contextExclusion: contextSnapshot } : {}),
        };
        // 有排除要求时，不透明恢复已有外部会话可能把旧 NBot 注入重新带回上下文，先阻断。
        if (contextActive && this.sessionManager.wouldUseOpaqueResume(sessionId, nativeRuntime, nativeSessionOptions, resumeRef)) {
          await blockedContextTurn('CONTEXT_EXCLUSION_UNSUPPORTED');
          return;
        }
        nativeTurn = true;
        await this.runNativeTurn(nativeRuntime, {
          sessionId,
          cwd: safeCwd,
          prompt: wrapped.finalPrompt,
          rawUserPrompt: userPrompt,
          workflowSkill,
          workflowMode,
          webSearchMode,
          mcpPolicy,
          mcpServers: resolveMcpServerUrls(
            payload.mcpServers,
            this.options.hubWsUrl
          ),
          permissionMode:
            this.sessionPermissionModes.get(sessionId) ?? 'approval',
          // R1：回执、事件与运行快照共用同一轮次标识
          ...identity,
          model:
            typeof payload.model === 'string' ? payload.model : undefined,
          reasoningEffort:
            typeof payload.reasoningEffort === 'string'
              ? payload.reasoningEffort
              : undefined,
          modelOptions,
          resumeRef,
          sessionOptions: nativeSessionOptions,
          onAccepted: confirmDelivered,
          attachments: Array.isArray(payload.attachments)
            ? (payload.attachments as TurnInput['attachments'])
            : [],
          signal: controller.signal,
          canStart,
        });
        terminalOutcome = controller.signal.aborted || !this.isExecutionGateOpen() ? 'aborted' : 'done';
        return;
      }

      let accumulatedText = '';
      let emittedDone = false;
      let legacyEventSeq = 0;

      const effectiveApprovalHandler: SensitiveOpHandler =
        async (op) => {
          if (!canStart()) return 'abort';
          if (this.options.requestApproval) return this.options.requestApproval(op);
          const result = await this.approvalGate.requestAndApply({
            sessionId: op.sessionId,
            ...identity,
            cwd: safeCwd,
            actionType: op.actionType,
            targetPath: op.targetPath,
            newContent: op.newContent,
            commandText: op.commandText,
            applyFileChangeOnApprove: op.applyFileChangeOnApprove,
          });
          return result.decision;
        };

      for await (const ev of adapter.runTurn({
        sessionId,
        cwd: safeCwd,
        prompt: wrapped.finalPrompt,
        rawUserPrompt: userPrompt,
        workflowSkill,
        signal: controller.signal,
        onAccepted: confirmDelivered,
        requestApproval: effectiveApprovalHandler,
      })) {
        if (controller.signal.aborted) break;
        if (ev.kind === 'text') {
          accumulatedText += ev.content;
        }
        if (ev.kind === 'done') {
          emittedDone = true;
          terminalSent = true;
          terminalOutcome = 'done';
          this.sendRaw({
            type: 'code.stream',
            payload: {
              sessionId,
              eventId: `done-${turnId}`,
              kind: 'done',
              content: ev.content || accumulatedText,
              ...identity,
              externalSessionRef: ev.externalSessionRef,
            },
          });
        } else {
          legacyEventSeq += 1;
          this.sendRaw({
            type: 'code.stream',
            payload: {
              sessionId,
              eventId: `${turnId}-${legacyEventSeq}`,
              kind: ev.kind,
              content: ev.content,
              targetPath: ev.targetPath,
              diffText: ev.diffText,
              ...identity,
            },
          });
        }
      }

      if (!emittedDone && !controller.signal.aborted) {
        terminalSent = true;
        terminalOutcome = 'done';
        this.sendRaw({
          type: 'code.stream',
          payload: {
            sessionId,
            eventId: `done-${turnId}`,
            kind: 'done',
            content: accumulatedText,
            ...identity,
          },
        });
      }
    } catch (err) {
      if (canStart()) {
        terminalSent = true;
        terminalOutcome = 'error';
        this.sendRaw({
          type: 'code.stream',
          payload: {
            sessionId,
            eventId: `error-${turnId}`,
            kind: 'error',
            content: err instanceof Error ? err.message : String(err),
            ...identity,
          },
        });
      }
    } finally {
      if (!canStart() && !terminalSent && (nativeTurn || dispatchSeq || this.stoppingEpochs.has(sessionId))) {
        terminalOutcome = 'aborted';
        this.sendTurnTerminal(sessionId, turnId, '任务已被用户中止', clientMsgId, 'TURN_ABORTED', dispatchSeq);
      }
      if (executionKeys && this.isDeviceExecutionMode()) {
        this.writeExecutionPipe({ type: 'job.finished', runId: turnId, outcome: terminalOutcome });
      }
      if (dispatchSeq) this.rememberCompletedDispatch(turnId);
      const streamPrefix = `${sessionId}:${turnId}:`;
      for (const key of this.streamOffsets.keys()) {
        if (key.startsWith(streamPrefix)) this.streamOffsets.delete(key);
      }
      running.delete(execution);
      if (running.size === 0) this.runningBySession.delete(sessionId);
      finished();
      if (this.activeTurns.get(sessionId) === controller) {
        this.activeTurns.delete(sessionId);
      }
      if (releaseAgentTurn(this.agentActiveSessions, String(agentId), turnId)) {
        this.reportAgentIdle([{ agentId: String(agentId), sessionId }]);
        this.pumpAgentQueue(String(agentId));
      }
    }
  }

  /** B2-4：按 externalRef 恢复原生会话；不发送新一轮、不重放工具 */
  private async resumeSessionForRecovery(
    params: Record<string, unknown>, socket?: WebSocket
  ): Promise<{
    status: 'recovered' | 'blocked' | 'failed';
    reason?: string;
    accountHash?: string | null;
    notStarted?: boolean;
  }> {
    const recoveryTargetCwd = String(params.cwd ?? '');
    // R6/S-B16：目录正在删除时先拒绝恢复，无需再探测运行时就绪状态。
    if (
      recoveryTargetCwd &&
      this.isWorktreeRemovalInProgress(recoveryTargetCwd)
    ) {
      return { status: 'failed', reason: '隔离目录正在清理，暂不能恢复', notStarted: true };
    }
    const agentId = String(params.agentId ?? '') as CodeAgentId;
    const runtimeKind =
      typeof params.runtimeKind === 'string'
        ? (params.runtimeKind as RuntimeKind)
        : undefined;
    const runtime = this.runtimeRegistry.resolve(agentId, runtimeKind);
    if (!runtime) {
      return { status: 'failed', reason: '当前助手运行时不可用', notStarted: true };
    }
    const externalRef =
      typeof params.externalRef === 'string' ? params.externalRef.trim() : '';
    if (!externalRef) {
      return { status: 'failed', reason: '缺少原生会话引用 externalRef', notStarted: true };
    }
    const forceAccount = params.forceAccount === true;
    const expected =
      typeof params.expectedAccountHash === 'string'
        ? params.expectedAccountHash
        : null;
    const sessionId = String(params.sessionId ?? '');
    const cwd = String(params.cwd ?? '');
    if (!sessionId || !cwd) {
      return { status: 'failed', reason: '缺少 sessionId/cwd', notStarted: true };
    }
    const stopEpoch = readDispatchVersion(params.stopEpoch);
    const guard = { ...params, permissionEpoch: this.permissionEpoch(sessionId, params.permissionMode) };
    const canResume = () => (!socket || (this.ws === socket && socket.readyState === WebSocket.OPEN)) &&
      (params.stopEpoch === undefined || stopEpoch !== null) && this.canStartTurn(sessionId, guard);
    if (stopEpoch && params.stopAckEpoch === stopEpoch && typeof params.receiptStoreId === 'string' &&
        BigInt(stopEpoch) > BigInt(this.dispatchReceipts.getStop(sessionId).stopAckEpoch)) {
      const receiptStoreId = params.receiptStoreId;
      await this.runDispatchCommand(sessionId, socket, () => this.dispatchReceipts.adoptConfirmedStop(sessionId, stopEpoch, receiptStoreId,
        () => !this.runningBySession.has(sessionId) && !this.recoveringSessions.has(sessionId) &&
          !this.blockedSessions.has(sessionId) && !this.stoppingEpochs.has(sessionId) && !this.pendingStopWrites.has(sessionId) &&
          ![...this.agentTurnQueues.values()].some((queue) => queue.some((item) => item.sessionId === sessionId))));
    }
    if (!canResume()) return { status: 'blocked', reason: '本机停止尚未同步，暂不能恢复' };
    if (this.recoveringSessions.has(sessionId) || this.runningBySession.has(sessionId)) {
      return { status: 'blocked', reason: '本机会话仍在处理，暂不能恢复' };
    }
    // R1：旧进程停止失败时阻断恢复，直到进程确认退出
    if (this.blockedSessions.has(sessionId)) {
      return {
        status: 'blocked',
        reason: '上次遗留的外部助手进程尚未确认退出，暂不能恢复',
      };
    }
    const account = runtime.getAccountFingerprint
      ? await runtime.getAccountFingerprint().catch(() => null)
      : null;
    const accountHash = account?.fingerprint ?? null;
    if (!forceAccount) {
      // R1：当前指纹或原始指纹任一缺失/未知都进入待确认阻断态，不静默续接
      if (!accountHash) {
        return { status: 'blocked', reason: '无法校验 provider 账号', notStarted: true };
      }
      if (!expected) {
        return {
          status: 'blocked',
          reason: '缺少上次记录的 provider 账号指纹，需用户确认后继续', notStarted: true,
        };
      }
      if (expected !== accountHash) {
        return { status: 'blocked', reason: 'provider 账号与上次不一致', notStarted: true };
      }
    }
    // R1/E-B02：恢复启动前必须规范化并校验 cwd 在本机授权目录白名单内
    let recoveryCwd: string;
    try {
      recoveryCwd = this.pathGuard.assertAuthorized(cwd);
    } catch {
      return {
        status: 'failed',
        reason: '恢复目录不在本机已授权项目目录白名单内', notStarted: true,
      };
    }
    // R7/S-B16：账号查询等待期间可能已开始清理，启动会话前再核对并登记恢复占用。
    if (!canResume()) return { status: 'blocked', reason: '本机停止尚未同步，暂不能恢复' };
    if (this.recoveringSessions.has(sessionId) || this.runningBySession.has(sessionId)) {
      return { status: 'blocked', reason: '本机会话仍在处理，暂不能恢复' };
    }
    if (this.isWorktreeRemovalInProgress(recoveryCwd)) {
      return { status: 'failed', reason: '隔离目录正在清理，暂不能恢复' };
    }
    const options: SessionOptions = {
      nbotSessionId: sessionId,
      cwd: recoveryCwd,
      permissionMode:
        params.permissionMode === 'full' ||
        params.permissionMode === 'readonly'
          ? params.permissionMode
          : 'approval',
      model: typeof params.model === 'string' ? params.model : null,
      reasoningEffort:
        typeof params.reasoningEffort === 'string'
          ? params.reasoningEffort
          : null,
      modelOptions: Array.isArray(params.modelOptions)
        ? (params.modelOptions as CodeModelOptionSelection[])
        : [],
      workflowMode:
        params.workflowMode === 'off' || params.workflowMode === 'native'
          ? params.workflowMode
          : 'nbot',
      webSearchMode:
        params.webSearchMode === 'on' || params.webSearchMode === 'off'
          ? params.webSearchMode
          : 'inherit',
      mcpPolicy:
        params.mcpPolicy && typeof params.mcpPolicy === 'object'
          ? (params.mcpPolicy as CodeMcpPolicyDto)
          : { mode: 'all', servers: [] },
      mcpServers: resolveMcpServerUrls(
        params.mcpServers,
        this.options.hubWsUrl
      ),
      attachmentsDir: this.attachmentStore.rootDir,
    };
    this.enterRecoveringCwd(recoveryCwd);
    if (typeof params.projectId === 'string') this.sessionProjects.set(sessionId, params.projectId);
    this.sessionCwds.set(sessionId, recoveryCwd);
    let releaseRecovery!: () => void;
    const recoveryCompletion = new Promise<void>((resolve) => { releaseRecovery = resolve; });
    this.recoveringSessions.set(sessionId, recoveryCompletion);
    const release = () => {
      if (this.recoveringSessions.get(sessionId) === recoveryCompletion) this.recoveringSessions.delete(sessionId);
      this.leaveRecoveringCwd(recoveryCwd);
      releaseRecovery();
    };
    const ensurePromise = this.sessionManager.ensure(
      runtime,
      options,
      externalRef
    );
    let releaseDeferred = false;
    try {
      const { session } = await withRecoveryTimeout(
        ensurePromise,
        this.options.recoveryTimeoutMs ?? 90_000
      );
      if (!canResume() || !this.pathGuard.isPathAuthorized(recoveryCwd)) {
        await this.closeInterruptedPreparation(sessionId, session, recoveryCwd);
        return { status: 'blocked', reason: '恢复期间会话已停止' };
      }
      await this.processRegistry.register({
        sessionId,
        runtimeKind: runtime.runtimeKind,
        externalRef: session.externalRef,
        cwd: recoveryCwd,
        pid: session.processId ?? null,
        accountFingerprint: accountHash,
      });
      this.registeredPids.set(sessionId, session.processId ?? null);
      if (!canResume() || !this.pathGuard.isPathAuthorized(recoveryCwd)) {
        await this.closeInterruptedPreparation(sessionId, session, recoveryCwd);
        return { status: 'blocked', reason: '恢复期间会话已停止' };
      }
      // R1：恢复成功后解除阻断
      this.blockedSessions.delete(sessionId);
      return { status: 'recovered', accountHash };
    } catch (error) {
      const reason =
        error instanceof Error ? error.message.slice(0, 2000) : '恢复失败';
      if (reason.startsWith('恢复超时')) {
        // 超时只结束 RPC 等待，后台启动及迟到会话回收期间仍占用目录。
        releaseDeferred = true;
        void ensurePromise
          .then(({ session }) => this.closeInterruptedPreparation(sessionId, session, recoveryCwd))
          .finally(release)
          .catch(() => undefined);
      }
      return { status: 'failed', reason };
    } finally {
      if (!releaseDeferred) release();
    }
  }

  /** S1：原生运行时执行一轮；事件逐条上报 Hub 分配游标，审批/提问保持原生归属 */
  private async runNativeTurn(
    runtime: AgentRuntime,
    params: TurnIdentity & {
      sessionId: string;
      cwd: string;
      prompt: string;
      rawUserPrompt: string;
      workflowSkill: WorkflowSkillId;
      workflowMode: CodeWorkflowMode;
      webSearchMode: CodeWebSearchMode;
      mcpPolicy: CodeMcpPolicyDto;
      /** B2-1：nbot-code MCP 配置；相对 URL 已在 Worker 侧补全 */
      mcpServers?: unknown[];
      permissionMode: CodePermissionMode;
      model?: string;
      reasoningEffort?: string;
      modelOptions?: CodeModelOptionSelection[];
      resumeRef?: string;
      sessionOptions: SessionOptions;
      onAccepted?: () => Promise<void> | void;
      attachments?: TurnInput['attachments'];
      signal: AbortSignal;
      canStart(): boolean;
    }
  ): Promise<void> {
    const { runId, clientMsgId, dispatchSeq } = params;
    const identity = { runId, ...(clientMsgId ? { clientMsgId } : {}), ...(dispatchSeq ? { dispatchSeq } : {}) };
    let reportedRef: string | undefined;
    const reportRef = (ref: string) => {
      // 创建会话的异步回调只能代表这一轮，旧准备退出时不得借用后来者身份。
      if (!ref || ref === reportedRef || !params.canStart()) return;
      reportedRef = ref;
      this.sendRaw({ type: 'code.session_ref', payload: { sessionId: params.sessionId, ...identity, externalSessionRef: ref } });
    };
    const options: SessionOptions = { ...params.sessionOptions, onExternalRef: reportRef };
    // B2-5：回执已在 handleRunTurn 入口统一发送，这里不再重复；该回执只表示已接收。
    const { session, rebuilt } = await this.sessionManager.ensure(
      runtime,
      options,
      params.resumeRef
    );
    if (this.reconnectAuthorization) await this.waitForReconnectAuthorization(params.signal);
    if (!params.canStart() || !this.pathGuard.isPathAuthorized(params.cwd)) {
      await this.closeInterruptedPreparation(params.sessionId, session, params.cwd);
      if (params.canStart()) throw new Error('准备期间项目目录已撤销授权');
      return;
    }

    // 复用现有会话时不会再触发 openSession 的回调。
    if (dispatchSeq) reportRef(session.externalRef);

    // B2-4：记录本安装的原生子进程所有权；PID 变化时更新
    const processId = session.processId ?? null;
    if (this.registeredPids.get(params.sessionId) !== processId) {
      let accountFingerprint: string | null = null;
      if (session.getAccountFingerprint) {
        accountFingerprint =
          (await session.getAccountFingerprint().catch(() => null))
            ?.fingerprint ?? null;
      } else if (runtime.getAccountFingerprint) {
        accountFingerprint =
          (await runtime.getAccountFingerprint().catch(() => null))
            ?.fingerprint ?? null;
      }
      if (!params.canStart() || !this.pathGuard.isPathAuthorized(params.cwd)) {
        await this.closeInterruptedPreparation(params.sessionId, session, params.cwd);
        if (params.canStart()) throw new Error('准备期间项目目录已撤销授权');
        return;
      }
      await this.processRegistry.register({
        sessionId: params.sessionId,
        runtimeKind: runtime.runtimeKind,
        externalRef: session.externalRef,
        cwd: params.cwd,
        pid: processId,
        accountFingerprint,
      });
      this.registeredPids.set(params.sessionId, processId);
      if (!params.canStart() || !this.pathGuard.isPathAuthorized(params.cwd)) {
        await this.closeInterruptedPreparation(params.sessionId, session, params.cwd);
        if (params.canStart()) throw new Error('准备期间项目目录已撤销授权');
        return;
      }
      if (accountFingerprint) {
        this.sendRaw({
          type: 'code.session_account',
          payload: {
            sessionId: params.sessionId,
            ...identity,
            accountHash: accountFingerprint,
          },
        });
      }
    }

    // 续接失败、只能新建原生会话时明确提示；不重放已执行工具
    if (rebuilt) {
      this.sendRaw({
        type: 'code.stream',
        payload: {
          sessionId: params.sessionId,
          ...identity,
          eventId: `rebuilt-${params.sessionId}-${Date.now()}`,
          kind: 'status',
          content: '助手会话已重建，可能丢失部分上下文；NBot 聊天记录已保留',
        },
      });
    }

    let accumulated = '';
    let doneEmitted = false;

    const requestApproval = async (
      req: NativeApprovalRequest
    ): Promise<ApprovalDecisionInput> => {
      if (!params.canStart()) return { decision: 'abort', optionId: pickNativeOptionId(req.options, 'abort'), feedback: null };
      const result = await this.approvalGate.requestAndApply({
        sessionId: params.sessionId,
        ...identity,
        cwd: params.cwd,
        actionType: req.actionType,
        targetPath: req.targetPath ?? undefined,
        commandText: req.commandText ?? undefined,
        // 原生通道由 provider 在批准后自行执行，网关绝不代写文件
        applyFileChangeOnApprove: false,
        workerReqId: req.workerReqId,
        providerReqId: req.reqId,
        providerOptions: req.options,
        mcpServer: req.mcpServer ?? null,
        mcpTool: req.mcpTool ?? null,
      });
      this.sessionManager.clearApprovalPending(
        params.sessionId,
        result.workerReqId
      );
      return {
        decision: result.decision,
        optionId: pickNativeOptionId(req.options, result.decision),
        feedback: null,
      };
    };

    const requestQuestion = async (req: NativeQuestionRequest) => {
      if (!params.canStart()) throw new Error('任务已被用户中止');
      return this.awaitNativeQuestion(params.sessionId, req, identity);
    };

    if (this.reconnectAuthorization) await this.waitForReconnectAuthorization(params.signal);
    if (!params.canStart() || !this.pathGuard.isPathAuthorized(params.cwd)) {
      await this.closeInterruptedPreparation(params.sessionId, session, params.cwd);
      return;
    }

    try {
      for await (const ev of this.sessionManager.runTurn(params.sessionId, {
        text: params.prompt,
        attachments: (params.attachments ?? []).map((attachment) => ({
          ...attachment,
          localPath:
            attachment.localPath ?? this.attachmentPaths.get(attachment.id),
        })),
        workflowSkill: params.workflowSkill,
        runId,
        signal: params.signal,
        onAccepted: () => params.onAccepted?.(),
        requestApproval,
        withdrawApproval: (workerReqId, reason) => {
          this.approvalGate.withdraw(workerReqId);
          this.sendRaw({
            type: 'code.approval.withdrawn',
            payload: {
              sessionId: params.sessionId,
              ...identity,
              workerReqId,
              reason,
            },
          });
        },
        requestQuestion,
      })) {
        if (params.signal.aborted) break;
        if (ev.kind === 'text') accumulated += ev.content ?? '';
        if (ev.kind === 'done') {
          doneEmitted = true;
          accumulated = ev.content || accumulated;
        }
        this.emitNativeEvent(params.sessionId, ev, session.externalRef, identity);
      }
      if (!doneEmitted && !params.signal.aborted) {
        this.sendRaw({
          type: 'code.stream',
          payload: {
            sessionId: params.sessionId,
            eventId: `done-${runId}`,
            kind: 'done',
            content: accumulated,
            ...identity,
            externalSessionRef: session.externalRef,
          },
        });
      }
    } finally {
      void params.rawUserPrompt;
    }
  }

  private async closeInterruptedPreparation(sessionId: string, session: AgentSession, cwd: string): Promise<void> {
    try {
      if (this.sessionManager.get(sessionId) === session) await this.sessionManager.close(sessionId, true);
      else await session.close();
    } catch {
      this.blockedSessions.add(sessionId);
      // 迟到的 ensure 可能尚未完成进程登记。保留可查证的进程供下次启动清理。
      const pid = session.processId ?? null;
      if (pid !== null) {
        try {
          if (this.registeredPids.get(sessionId) !== pid) {
            await this.processRegistry.register({ sessionId, runtimeKind: session.runtimeKind,
              externalRef: session.externalRef, cwd, pid });
            this.registeredPids.set(sessionId, pid);
          }
          return;
        } catch {
          // 无法登记时仍需跨重启保留阻断。
        }
      }
      await this.dispatchReceipts.blockCleanup(sessionId, pid, pid !== null && this.registeredPids.get(sessionId) === pid);
      return;
    }
    if (this.registeredPids.has(sessionId)) {
      await this.processRegistry.remove(sessionId);
      this.registeredPids.delete(sessionId);
    }
  }

  private emitNativeEvent(
    sessionId: string,
    ev: AgentEvent,
    externalSessionRef: string,
    identity: TurnIdentity
  ): void {
    // 文本/思考是增量流：在 Worker 侧补累计 offset，Hub/Web 可据此校验乱序与丢包。
    // providerItemId 缺失时退化到会话级 key，保证旧 runtime 也能有 offset。
    let event = ev;
    const streamPrefix = `${sessionId}:${identity.runId}:`;
    const streamKey = `${streamPrefix}${ev.kind}:${ev.providerItemId ?? 'default'}`;
    if ((ev.kind === 'text' || ev.kind === 'thought') && ev.content) {
      const offset = this.streamOffsets.get(streamKey) ?? 0;
      this.streamOffsets.set(streamKey, offset + ev.content.length);
      event = { ...ev, offset };
    }
    if (ev.kind === 'done' || ev.kind === 'error') {
      for (const key of this.streamOffsets.keys()) {
        if (key.startsWith(streamPrefix)) this.streamOffsets.delete(key);
      }
    }
    // M1 S21：超过预览上限的命令/Diff 完整内容落本地 artifact，只把引用发给 Hub。
    const fullArtifactText =
      ev.kind === 'diff' || ev.kind === 'tool_call'
        ? ev.fullDiffText ?? ev.fullContent
        : undefined;
    const artifact = fullArtifactText
      ? writeEventArtifact(sessionId, event.eventId, fullArtifactText)
      : undefined;
    this.sendRaw({
      type: 'code.stream',
      payload: {
        sessionId,
        eventId: event.eventId,
        kind: event.kind,
        content: event.content,
        title: event.title,
        targetPath: event.targetPath,
        diffText: event.diffText,
        commandText: event.commandText,
        payload: event.payload,
        ...identity,
        providerItemId: event.providerItemId,
        itemId: event.providerItemId ?? undefined,
        offset: event.offset,
        parentId: event.parentId,
        ...(artifact ? { artifact } : {}),
        externalSessionRef:
          event.kind === 'done' || event.kind === 'error'
            ? externalSessionRef
            : undefined,
      },
    });
  }

  /** 原生提问挂起：Hub 回答后经 code.answer_question RPC 解除；断线/中止时拒绝 */
  private async awaitNativeQuestion(
    sessionId: string,
    req: NativeQuestionRequest,
    identity: TurnIdentity
  ): Promise<QuestionAnswerInput> {
    const key = `${sessionId}:${req.reqId}`;
    this.sessionManager.markQuestionPending(sessionId, req.reqId);
    this.sendRaw({
      type: 'code.question.requested',
      payload: {
        sessionId,
        ...identity,
        reqId: req.reqId,
        title: req.title,
        questions: req.questions,
        responseMode: req.responseMode,
      },
    });
    return new Promise<QuestionAnswerInput>((resolve, reject) => {
      this.pendingQuestions.set(key, { resolve, reject });
    });
  }

  private rejectPendingQuestions(sessionId?: string): void {
    for (const [key, waiter] of [...this.pendingQuestions.entries()]) {
      if (sessionId && !key.startsWith(`${sessionId}:`)) continue;
      this.pendingQuestions.delete(key);
      waiter.reject(new Error('提问已因断线或任务中止而失效'));
    }
  }

  private async handleRpcRequest(
    reqId: string,
    method: string,
    params: Record<string, unknown>,
    socket?: WebSocket
  ): Promise<void> {
    const respond = (message: Record<string, unknown>) => {
      if (!socket || this.ws === socket) this.sendRaw(message);
    };
    // M2/S10：直发、队列与可执行 RPC 共用同一执行门；控制/对账类方法白名单与 Hub 保持一致。
    if (!this.executionRpcAllowed(method) && !this.isExecutionGateOpen()) {
      respond({
        type: 'rpc.response',
        reqId,
        ok: false,
        error: '执行许可尚未确认或已到期，不能执行本机操作',
      });
      return;
    }
    try {
      if (method === 'workflow.preview_injection') {
        const rawSkill =
          typeof params.skill === 'string' ? params.skill : 'auto';
        const skill = WorkflowSkillIdSchema.safeParse(rawSkill);
        if (!skill.success) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: `未知工作流技能：${rawSkill}`,
          });
          return;
        }
        const cwd = typeof params.cwd === 'string' ? params.cwd.trim() : '';
        const preview = buildWorkflowInjectionPreview({
          ...this.workflowPromptContext(cwd, skill.data, readWorkflowMode(params.workflowMode)),
          userPrompt: typeof params.userPrompt === 'string' ? params.userPrompt : undefined,
        });
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: preview,
        });
        return;
      }
      if (method === 'workflow.state') {
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: {
            state: this.workflowState,
            skills: this.bundle.skills,
          },
        });
        return;
      }
      if (method === 'workflow.refresh') {
        if (this.workflowCheckInFlight) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: '正在检查工作流更新，请稍候',
          });
          return;
        }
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
        // 本地源可随时被改写。先固定完整只读副本，再写状态、切换内存。
        this.prepareWorkflowDirectory(result.bundle);
        const state = makeLocalWorkflowState(
          result.bundle,
          new Date().toISOString()
        );
        try {
          this.writeWorkflowState(state);
        } catch {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: '工作流状态写入失败，已保留当前版本',
          });
          return;
        }
        this.bundle = result.bundle;
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: {
            sourcePath: result.bundle.sourcePath,
            bundleVersion: result.bundle.bundleVersion,
            skills: result.bundle.skills,
            state,
          },
        });
        return;
      }

      if (method === 'workflow.check_github') {
        try {
          const data = await this.checkGithubWorkflow();
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: true,
            data,
          });
        } catch (err) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error:
              err instanceof Error
                ? err.message
                : '从 GitHub 检查更新失败，已保留当前版本',
          });
        }
        return;
      }

      if (method === 'workflow.use_builtin') {
        try {
          const data = this.useBuiltinWorkflow();
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: true,
            data,
          });
        } catch (err) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error:
              err instanceof Error ? err.message : '回滚随仓内置工作流失败',
          });
        }
        return;
      }

      if (method === 'workflow.upgrade_preview') {
        try {
          const targetDir = String(params.targetDir ?? '');
          const previousManifest =
            typeof params.previousManifest === 'object' &&
            params.previousManifest !== null
              ? (params.previousManifest as Record<string, string>)
              : {};
          const report = previewWorkflowUpgrade({
            targetDir,
            sourceDir: this.bundle.sourcePath,
            bundleVersion: this.bundle.bundleVersion,
            previousManifest,
            pathGuard: this.pathGuard,
          });
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: true,
            data: report,
          });
        } catch (err) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error:
              err instanceof Error ? err.message : '预览工作流升级失败',
          });
        }
        return;
      }

      if (method === 'workflow.upgrade') {
        try {
          const targetDir = String(params.targetDir ?? '');
          const expectedBundleVersion =
            typeof params.expectedBundleVersion === 'string'
              ? params.expectedBundleVersion
              : '';
          if (!expectedBundleVersion) {
            throw new WorkflowUpgradeError(
              'WORKFLOW_UPGRADE_VERSION_CHANGED',
              '缺少预览版本，请重新预览'
            );
          }
          const previousManifest =
            typeof params.previousManifest === 'object' &&
            params.previousManifest !== null
              ? (params.previousManifest as Record<string, string>)
              : {};
          const report = applyWorkflowUpgrade({
            targetDir,
            sourceDir: this.bundle.sourcePath,
            bundleVersion: this.bundle.bundleVersion,
            previousManifest,
            pathGuard: this.pathGuard,
            expectedBundleVersion,
          });
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: true,
            data: report,
          });
        } catch (err) {
          const message =
            err instanceof Error ? err.message : '执行工作流升级失败';
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error:
              err instanceof WorkflowUpgradeError &&
              err.code === 'WORKFLOW_UPGRADE_VERSION_CHANGED'
                ? `WORKFLOW_UPGRADE_VERSION_CHANGED|${message}`
                : message,
          });
        }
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

      if (method === 'code.artifact.read') {
        const sessionId = String(params.sessionId ?? '');
        const eventId = String(params.eventId ?? '');
        const artifact =
          sessionId && eventId
            ? readEventArtifact(sessionId, eventId)
            : null;
        if (!artifact) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: 'ARTIFACT_NOT_FOUND',
          });
          return;
        }
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: artifact,
        });
        return;
      }

      if (method === 'projects.add_dir') {
        const absPath = String(params.absPath ?? '');
        if (absPath.trim()) {
          // 显式增量授权可重新开放先前清理过的目录（含别名），清除对应清理标记。
          this.removedWorktreeDirs.delete(this.worktreeDirKey(absPath.trim()));
          const next = Array.from(
            new Set([...this.pathGuard.getAuthorizedDirs(), absPath.trim()])
          );
          this.updateAuthorizedDirs(next);
        }
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: { authorizedDirs: this.pathGuard.getAuthorizedDirs() },
        });
        return;
      }

      if (method === 'worktree.create') {
        const repoPath = String(params.repoPath ?? '');
        const sessionId = String(params.sessionId ?? '');
        if (!repoPath || !sessionId) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: 'worktree.create 缺少 repoPath/sessionId',
          });
          return;
        }
        if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) {
          throw new Error('worktree.create 的 sessionId 非法');
        }
        const projectId = typeof params.projectId === 'string' ? params.projectId : '';
        const current = () => !this.stopped && (!socket || (this.ws === socket && socket.readyState === WebSocket.OPEN)) &&
          !this.revokedCodeSessions.has(sessionId) && !this.revokedCodeProjects.has(projectId);
        if (!current()) throw new Error('工作区授权已撤回或连接已变化');
        const previous = this.creatingWorktrees.get(sessionId);
        const preparation = (async () => {
          await previous?.catch(() => undefined);
          if (!current()) throw new Error('隔离目录准备期间工作区授权已变化');
          this.assertAuthorizedWorktreeRepo(repoPath);
          const canonicalRepo = resolveCanonicalPath(repoPath);
          const nbotHome = this.options.nbotHome ?? process.env.NBOT_HOME ?? path.join(os.homedir(), '.nbot');
          const result = await createWorktree({ repoPath: canonicalRepo, sessionId, nbotHome, reuseExisting: params.prepareOnly === true });
          if (!result.ok || !result.path) return result;
          if (!current() || resolveCanonicalPath(repoPath) !== canonicalRepo || !this.pathGuard.isPathAuthorized(canonicalRepo)) {
            if (result.created && result.branch && result.baseRef && result.baseBranch) {
              const cleanup = await removeWorktree({ repoPath: canonicalRepo, worktreePath: result.path,
                branch: result.branch, baseRef: result.baseRef, baseBranch: result.baseBranch, preparedOnly: true });
              if (!cleanup.removed) return { ...result, ok: false, error: `已保留隔离目录：${cleanup.reasons.join('，')}` };
            }
            throw new Error('隔离目录准备期间工作区授权已变化');
          }
          // 新 Hub 在隔离目录归属落库后才授权，旧 Hub 继续使用原来的创建回包契约。
          if (params.prepareOnly !== true) {
            this.removedWorktreeDirs.delete(this.worktreeDirKey(result.path));
            this.updateAuthorizedDirs([...this.pathGuard.getAuthorizedDirs(), result.path]);
          }
          return result;
        })();
        this.creatingWorktrees.set(sessionId, preparation);
        const result = await preparation.finally(() => {
          if (this.creatingWorktrees.get(sessionId) === preparation) this.creatingWorktrees.delete(sessionId);
        });
        respond({
          type: 'rpc.response',
          reqId,
          ok: result.ok,
          // R8-ENG-4：失败回包也携带已保留目录信息，供 Hub 落盘待人工处理清理意图，绝不丢失路径。
          ...(result.ok ? { data: result } : { error: result.error, data: result }),
        });
        return;
      }

      if (method === 'worktree.status') {
        const repoPath = String(params.repoPath ?? '');
        const worktreePath = String(params.worktreePath ?? '');
        const branch = String(params.branch ?? '');
        const sessionId = String(params.sessionId ?? '');
        this.assertAuthorizedWorktreeRepo(repoPath);
        this.assertAuthorizedWorktreePath(worktreePath, sessionId);
        this.assertNbotBranch(branch, sessionId);
        const result = await getWorktreeStatus({
          repoPath,
          worktreePath,
          branch,
          baseRef: String(params.baseRef ?? ''),
          baseBranch: String(params.baseBranch ?? ''),
        });
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: result.ok,
          ...(result.ok ? { data: result } : { error: result.error }),
        });
        return;
      }

      if (method === 'worktree.merge') {
        const repoPath = String(params.repoPath ?? '');
        const branch = String(params.branch ?? '');
        const sessionId = String(params.sessionId ?? '');
        this.assertAuthorizedWorktreeRepo(repoPath);
        this.assertNbotBranch(branch, sessionId);
        const result = await mergeWorktree({
          repoPath,
          branch,
          baseBranch: String(params.baseBranch ?? ''),
          message: String(params.message ?? 'NBot merge'),
        });
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: result,
        });
        return;
      }

      if (method === 'worktree.remove') {
        const repoPath = String(params.repoPath ?? '');
        const worktreePath = String(params.worktreePath ?? '');
        const branch = String(params.branch ?? '');
        const sessionId = String(params.sessionId ?? '');
        const preparedOnly = params.preparedOnly === true;
        const requestedVersion = this.readAuthorizationVersion(params.authorizationVersion);
        const canonicalTarget = worktreePath.trim() ? resolveCanonicalPath(worktreePath) : '';
        let baseRef = String(params.baseRef ?? '');
        let baseBranch = String(params.baseBranch ?? '');
        const keepPrepared = (reasons: string[], removed = false) => {
          if (requestedVersion !== null) {
            this.authorizationVersion = Math.max(this.authorizationVersion, requestedVersion);
          }
          this.sendRaw({
            type: 'rpc.response', reqId, ok: true,
            data: { ok: removed, removed, kept: !removed, reasons,
              authorizedDirs: this.pathGuard.getAuthorizedDirs() },
          });
        };
        if (preparedOnly) {
          // R8-ENG-4：撤权/取消围栏后的无主准备目录清理只接受受管根内、身份匹配且干净的目录。
          if (!worktreePath.trim()) {
            keepPrepared(['Worktree RPC 缺少 worktreePath']);
            return;
          }
          if (!fs.existsSync(canonicalTarget)) {
            keepPrepared([], true);
            return;
          }
          const prepared = this.preparedOnlyWorktreeProblem(repoPath, worktreePath, branch, sessionId);
          if ('problem' in prepared) {
            keepPrepared([prepared.problem]);
            return;
          }
          baseRef = baseRef || prepared.baseRef;
          baseBranch = baseBranch || prepared.baseBranch;
        } else {
          this.assertAuthorizedWorktreeRepo(repoPath);
          this.assertAuthorizedWorktreePath(worktreePath, sessionId);
          this.assertNbotBranch(branch, sessionId);
        }
        const normalizedRemoving = this.normalizeWorktreePath(worktreePath);
        if (
          this.isWorktreePathInUse(worktreePath) ||
          this.removingWorktrees.has(normalizedRemoving)
        ) {
          if (preparedOnly) {
            keepPrepared(['隔离目录仍有本机任务运行或排队']);
            return;
          }
          throw new Error('隔离目录仍有本机任务运行或排队，已拒绝删除');
        }
        // R6/S-B16：检查后立即占用删除标记，直到 Git 删除结束；
        // 期间到达的派活/入队/恢复请求一律拒绝，封堵检查与删除之间的空档。
        this.removingWorktrees.add(normalizedRemoving);
        let result: Awaited<ReturnType<typeof removeWorktree>>;
        try {
          result = await removeWorktree({
            repoPath,
            worktreePath,
            branch,
            baseRef,
            baseBranch,
            ...(preparedOnly ? { preparedOnly: true } : {}),
          });
        } finally {
          this.removingWorktrees.delete(normalizedRemoving);
        }
        if (result.removed && worktreePath) {
          // R8-ENG-6：按规范路径/别名等价剔除授权根并登记清理标记，旧快照不得复装已清理目录。
          const removedPath = canonicalTarget || worktreePath;
          const removedKey = this.worktreeDirKey(removedPath);
          this.rememberRemovedWorktreeDir(removedPath);
          this.updateAuthorizedDirs(
            this.pathGuard
              .getAuthorizedDirs()
              .filter((dir) => this.worktreeDirKey(dir) !== removedKey)
          );
        }
        if (requestedVersion !== null) {
          this.authorizationVersion = Math.max(this.authorizationVersion, requestedVersion);
        }
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: { ...result, authorizedDirs: this.pathGuard.getAuthorizedDirs() },
        });
        return;
      }

      if (method === 'projects.revoke') {
        // R8-ENG-6：低于本连接已应用授权版本的迟到撤权旧清单不得收紧覆盖当前授权，交 Hub 重新对账。
        const requestedVersion = this.readAuthorizationVersion(params.authorizationVersion);
        if (this.acceptAuthorizationVersion(requestedVersion) === 'stale') {
          respond({ type: 'rpc.response', reqId, ok: true,
            data: { projectId: params.projectId, authorizationApplied: false, directoriesApplied: false,
              stoppedSessionIds: [], stale: true, authorizedDirs: this.pathGuard.getAuthorizedDirs() } });
          return;
        }
        const stoppedSessionIds = await this.revokeProject(params);
        // 目录收紧证明独立立即返回；未完成停止由后台清理后逐个回 code.abort_ack（精确 stopEpoch）。
        respond({ type: 'rpc.response', reqId, ok: true,
          data: { projectId: params.projectId, authorizationApplied: true, directoriesApplied: true,
            stoppedSessionIds, authorizedDirs: this.pathGuard.getAuthorizedDirs() } });
        return;
      }

      if (method === 'projects.sync_dirs') {
        const raw = params.sessionPermissions;
        if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
          throw new Error('Worker 权限快照无效');
        }
        const requestedVersion = this.readAuthorizationVersion(params.authorizationVersion);
        if (this.acceptAuthorizationVersion(requestedVersion) === 'stale') {
          // 清理前计算、迟到的旧快照不得复装已清理隔离目录；交 Hub 按当前代际重取。
          this.sendRaw({
            type: 'rpc.response', reqId, ok: true,
            data: { authorizedDirs: this.pathGuard.getAuthorizedDirs(), authorizationApplied: false, stale: true },
          });
          return;
        }
        const snapshot = raw as Record<string, unknown> | undefined;
        const dirs = this.filterRemovedWorktreeDirs(Array.isArray(params.authorizedDirs)
          ? params.authorizedDirs.filter((d): d is string => typeof d === 'string')
          : []);
        // 先按同一规范化规则计算期望授权根：实际 PathGuard 未落到期望清单时不得回报 authorizationApplied。
        const expectedDirs = new PathGuard(dirs).getAuthorizedDirs();
        const expectedReadDirs = new PathGuard([...expectedDirs, ...(this.options.readOnlyDirs ?? [])]).getAuthorizedDirs();
        this.updateAuthorizedDirs(dirs);
        if (!this.sameAuthorizedDirectories(this.pathGuard.getAuthorizedDirs(), expectedDirs) ||
            !this.sameAuthorizedDirectories(this.readGuard.getAuthorizedDirs(), expectedReadDirs)) {
          throw new Error('本机授权目录未完成同步');
        }
        // 整份快照在同一 WS 消息处理内生效，随后才允许旧准备继续。
        for (const [sessionId, mode] of Object.entries(snapshot ?? {})) this.applySessionPermission(sessionId, mode);
        for (const [sessionId, cwd] of this.sessionCwds) {
          if (this.pathGuard.isPathAuthorized(cwd)) continue;
          const epochs = this.permissionEpochs.get(sessionId) ?? { full: 0, approval: 0, readonly: 0 };
          this.permissionEpochs.set(sessionId, { full: epochs.full + 1, approval: epochs.approval + 1, readonly: epochs.readonly + 1 });
          this.cancelSessionWaiters(sessionId);
          for (const turn of this.runningBySession.get(sessionId) ?? []) turn.controller.abort();
          void this.sessionManager.cancel(sessionId).catch(() => undefined);
        }
        if (params.registrationComplete === true && snapshot) {
          this.expectsAuthorizationSnapshot = true;
          this.releaseReconnectAuthorization();
        }
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: { authorizedDirs: this.pathGuard.getAuthorizedDirs(), authorizationApplied: true },
        });
        return;
      }

      if (method === 'code.answer_question') {
        const sessionId = String(params.sessionId ?? '');
        const questionReqId = String(params.reqId ?? '');
        const answers = Array.isArray(params.answers)
          ? (params.answers as QuestionAnswerInput['answers'])
          : [];
        const key = `${sessionId}:${questionReqId}`;
        const waiter = this.pendingQuestions.get(key);
        if (!waiter) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: '该提问已关闭或不属于当前会话',
          });
          return;
        }
        this.pendingQuestions.delete(key);
        this.sessionManager.clearQuestionPending(sessionId, questionReqId);
        waiter.resolve({ answers });
        this.sendRaw({ type: 'rpc.response', reqId, ok: true, data: { answered: true } });
        return;
      }

      if (method === 'code.recovery.resume') {
        const result = await this.resumeSessionForRecovery(params, socket);
        respond({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: result,
        });
        return;
      }

      if (method === 'code.capabilities') {
        const agentId = String(params.agentId ?? '') as CodeAgentId;
        const runtime = this.runtimeRegistry.resolve(agentId);
        if (!runtime) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: '该助手未注册原生能力目录',
          });
          return;
        }
        // 探测目录也必须在授权目录内；未传时用临时目录，绝不在任意 cwd 起进程
        const requestedCwd =
          typeof params.cwd === 'string' ? params.cwd.trim() : '';
        let cwd: string;
        try {
          cwd = requestedCwd
            ? this.pathGuard.assertAuthorized(requestedCwd)
            : os.tmpdir();
        } catch {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: '模型目录探测目录未授权，请在已授权工作区内重试',
          });
          return;
        }
        const capabilities = await runtime.listCapabilities({
          cwd,
          refresh: params.refresh === true,
        });
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: capabilities,
        });
        return;
      }

      if (method === 'chat.read_file') {
        let handle: fs.promises.FileHandle | null = null;
        try {
          const rawPath = String(params.path ?? '').trim();
          if (!rawPath || !path.isAbsolute(rawPath)) {
            throw new Error('CHAT_READ_FILE_RELATIVE|文件路径必须是绝对路径');
          }
          const canonical = resolveCanonicalPath(rawPath);
          const realPathBefore = await fs.promises.realpath(canonical);
          this.readGuard.assertAuthorized(realPathBefore);
          const statBefore = await fs.promises.lstat(realPathBefore);
          if (!statBefore.isFile() || statBefore.isSymbolicLink()) {
            throw new Error('CHAT_READ_FILE_NOT_FILE|目标不是普通文件');
          }
          const maxBytes = 200 * 1024;
          if (statBefore.size > maxBytes) {
            throw new Error('CHAT_READ_FILE_TOO_LARGE|文件超过 200KB，暂不读取');
          }
          handle = await fs.promises.open(realPathBefore, 'r');
          const fhStat = await handle.stat();
          if (!fhStat.isFile()) {
            throw new Error('CHAT_READ_FILE_NOT_FILE|目标不是普通文件');
          }
          // R6/E-B02：句柄与打开前授权路径必须是同一文件对象；平台不提供 ino 时直接拒绝。
          const identityKnown =
            fhStat.dev !== 0 &&
            fhStat.ino !== 0 &&
            statBefore.dev !== 0 &&
            statBefore.ino !== 0;
          if (
            !identityKnown ||
            fhStat.dev !== statBefore.dev ||
            fhStat.ino !== statBefore.ino
          ) {
            throw new Error(
              'CHAT_READ_FILE_RACE|文件在校验过程中发生变化，已拒绝读取'
            );
          }
          // R7/E-B02：打开后再次 realpath + 授权 + 非符号链接复核，
          // 确保句柄绑定的就是最初获得授权的最终路径，封堵校验与打开之间的替换窗口。
          const realPathAfter = await fs.promises.realpath(realPathBefore);
          this.readGuard.assertAuthorized(realPathAfter);
          if (realPathAfter !== realPathBefore) {
            throw new Error(
              'CHAT_READ_FILE_RACE|文件在校验过程中发生变化，已拒绝读取'
            );
          }
          const statAfter = await fs.promises.lstat(realPathAfter);
          if (
            statAfter.isSymbolicLink() ||
            !statAfter.isFile() ||
            statAfter.dev !== fhStat.dev ||
            statAfter.ino !== fhStat.ino
          ) {
            throw new Error(
              'CHAT_READ_FILE_RACE|文件在校验过程中发生变化，已拒绝读取'
            );
          }
          // R6/E-B02：循环读至 EOF 或 MAX_BYTES+1，文件在读取期间增长也绝不截半返回。
          const chunks: Buffer[] = [];
          let total = 0;
          const chunkSize = 64 * 1024;
          for (;;) {
            const chunk = Buffer.alloc(chunkSize);
            const { bytesRead } = await handle.read(
              chunk,
              0,
              chunk.length,
              null
            );
            if (bytesRead <= 0) break;
            total += bytesRead;
            if (total > maxBytes) {
              throw new Error(
                'CHAT_READ_FILE_TOO_LARGE|文件超过 200KB，暂不读取'
              );
            }
            chunks.push(chunk.subarray(0, bytesRead));
          }
          const buffer = Buffer.concat(chunks, total);
          let content: string;
          try {
            content = new TextDecoder('utf-8', { fatal: true }).decode(
              buffer.subarray(0, total)
            );
          } catch {
            throw new Error(
              'CHAT_READ_FILE_NOT_UTF8|文件不是合法 UTF-8 文本，已拒绝读取'
            );
          }
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: true,
            data: {
              path: realPathAfter,
              content: content.slice(0, 200_000),
              truncated: content.length > 200_000,
            },
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: message.startsWith('CHAT_READ_FILE_')
              ? message
              : `CHAT_READ_FILE_FAILED|读取本机文件失败：${message.slice(0, 300)}`,
          });
        } finally {
          await handle?.close().catch(() => undefined);
        }
        return;
      }

      if (method === 'code.context_scan') {
        const scope = ContextScopeKeySchema.safeParse(params.scopeKey);
        const generation = ContextRevisionSchema.safeParse(params.scanGeneration);
        const session = UuidSchema.safeParse(params.sessionId);
        const project = UuidSchema.safeParse(params.projectId);
        const agent = CodeAgentIdSchema.safeParse(params.agentId);
        const mode = CodeWorkflowModeSchema.safeParse(params.workflowMode);
        const skill = WorkflowSkillIdSchema.safeParse(params.workflowSkill);
        if (params.v !== 1 || !scope.success || !generation.success || !session.success || !project.success ||
            !agent.success || !mode.success || !skill.success || typeof params.cwd !== 'string') {
          respond({ type: 'rpc.response', reqId, ok: false, error: 'CONTEXT_UNSUPPORTED' });
          return;
        }
        const cwdParam = params.cwd;
        const envelope = { v: 1 as const, scopeKey: scope.data, scanGeneration: generation.data };
        const scanKey = `${session.data}:${scope.data}`;
        // 同范围旧扫描尚未真实退出或全局名额已满时立即返回受控超时，绝不叠加新扫描。
        if (this.contextScans.has(scanKey) || this.contextScans.size >= this.contextScanConcurrency) {
          respond({ type: 'rpc.response', reqId, ok: true, data: { ...envelope, failure: 'CONTEXT_SCAN_TIMEOUT' } });
          return;
        }
        const controller = new AbortController();
        const deadline = performance.now() + CONTEXT_SCAN_LIMITS.durationMs;
        const current = () => !this.stopped && (!socket || (this.ws === socket && socket.readyState === WebSocket.OPEN)) &&
          !this.revokedCodeSessions.has(session.data) && !this.revokedCodeProjects.has(project.data);
        const entry: { promise: Promise<void>; controller: AbortController } = { promise: Promise.resolve(), controller };
        const run = (async () => {
          try {
            const summary = await scanSessionContext({ ...envelope, cwd: cwdParam, sessionId: session.data,
              projectId: project.data, agentId: agent.data, workflowMode: mode.data, workflowSkill: skill.data },
            this.pathGuard, this.bundle, current, {
              signal: controller.signal, deadline, ...(this.options.contextScanIo ? { io: this.options.contextScanIo } : {}),
            });
            respond({ type: 'rpc.response', reqId, ok: true, data: { ...envelope, summary } });
          } catch (error) {
            const failure = error instanceof ContextScanError ? error.failure : 'CONTEXT_DIR_UNAVAILABLE';
            respond({ type: 'rpc.response', reqId, ok: true, data: { ...envelope, failure } });
          } finally {
            // 槽位只在真实扫描 Promise 结束后释放，不依赖 Hub RPC 超时回收。
            if (this.contextScans.get(scanKey) === entry) this.contextScans.delete(scanKey);
          }
        })();
        entry.promise = run;
        this.contextScans.set(scanKey, entry);
        return;
      }

      if (method === 'code.claude_manifest_refresh') {
        try {
          const result = await refreshClaudeManifest();
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: true,
            data: result,
          });
        } catch (error) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: `Claude 清单更新失败：${
              error instanceof Error ? error.message : String(error)
            }`,
          });
        }
        return;
      }

      if (method === 'code.fork_session') {
        const agentId = String(params.agentId ?? '') as CodeAgentId;
        const runtimeKind = params.runtimeKind as RuntimeKind | undefined;
        const runtime = this.runtimeRegistry.resolve(agentId, runtimeKind);
        if (!runtime?.forkSession) {
          this.sendRaw({
            type: 'rpc.response',
            reqId,
            ok: false,
            error: '该助手当前通道不支持分叉会话',
          });
          return;
        }
        const cwd = this.pathGuard.assertAuthorized(String(params.cwd ?? ''));
        const forked = await runtime.forkSession(String(params.sessionRef ?? ''), {
          nbotSessionId: `${String(params.sessionId ?? 'fork')}-fork`,
          cwd,
          permissionMode:
            params.permissionMode === 'full' ||
            params.permissionMode === 'approval' ||
            params.permissionMode === 'readonly'
              ? params.permissionMode
              : 'approval',
          model:
            typeof params.model === 'string' ? params.model : null,
          reasoningEffort:
            typeof params.reasoningEffort === 'string'
              ? params.reasoningEffort
              : null,
          modelOptions: readModelOptions(params.modelOptions),
        });
        const externalRef = forked.externalRef;
        // 分叉出的原生会话由 provider 持久化；这里只释放本地句柄
        await forked.close().catch(() => undefined);
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: { externalRef },
        });
        return;
      }

      if (method === 'code.attachments.save') {
        const sessionId = String(params.sessionId ?? '');
        const saved = this.attachmentStore.save(sessionId, {
          name: String(params.name ?? 'attachment'),
          mime: String(params.mime ?? 'application/octet-stream'),
          size: Number(params.size ?? 0),
          dataBase64:
            typeof params.dataBase64 === 'string'
              ? params.dataBase64
              : undefined,
        });
        this.attachmentPaths.set(saved.id, saved.localPath);
        // 只回传脱敏元数据；本机绝对路径留在 Worker
        this.sendRaw({
          type: 'rpc.response',
          reqId,
          ok: true,
          data: {
            id: saved.id,
            name: saved.name,
            mime: saved.mime,
            size: saved.size,
            remoteRef: `nbot-attachment:${saved.id}`,
          },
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
      respond({
        type: 'rpc.response',
        reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
