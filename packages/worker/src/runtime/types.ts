/**
 * 原生运行时统一契约（packages/worker）
 * 职责：定义 AgentRuntime / AgentSession / SessionOptions / TurnInput / AgentEvent，
 * 所有 provider 实现（Codex app-server、OpenCode server、Cursor SDK、ACP、dsh SDK）只依赖本文件，
 * 不向 Hub/Web 泄漏 provider 私有类型。
 */
import type {
  CodeAgentActionDto,
  CodeAgentCapabilitiesDto,
  CodeAgentId,
  CodeAgentModelDto,
  CodeApprovalActionType,
  CodeApprovalDecision,
  CodeMcpPolicyDto,
  CodeModelOptionSelection,
  CodePermissionMode,
  CodeWebSearchMode,
  CodeWorkflowMode,
  ContextExclusionSnapshot,
  RuntimeKind,
} from '@nbot/shared';

/** 运行时探测结果 */
export interface RuntimeStatus {
  ready: boolean;
  version?: string;
  reason?: string;
}

/** 原生审批请求（保留 provider 原始请求与选项） */
export interface NativeApprovalRequest {
  /** provider 原始请求 ID */
  reqId: string;
  actionType: CodeApprovalActionType;
  targetPath: string | null;
  diffText: string | null;
  commandText: string | null;
  /** provider 原生选项；至少保留 allow_once/reject_once 等 kind */
  options: Array<{ kind: string; label: string; optionId: string }>;
  /** NBot 内部审批单 ID（由运行时/网关生成，用于 Hub 落库关联） */
  workerReqId: string;
  /** M1 S6：provider 工具调用 ID，用于工具撤回时定位审批 */
  toolCallId?: string | null;
  /** M1 S7：MCP 服务与工具来源；非 MCP 审批为空 */
  mcpServer?: string | null;
  mcpTool?: string | null;
  scope?: 'inside' | 'outside';
  permissionMode?: CodePermissionMode;
  matchKey?: string | null;
}

/** 审批决议（含 provider optionId 与反馈） */
export interface ApprovalDecisionInput {
  decision: CodeApprovalDecision;
  optionId?: string | null;
  feedback?: string | null;
}

/** 结构化问题项 */
export interface NativeQuestionItem {
  id: string;
  title: string;
  message?: string;
  required: boolean;
  multiple: boolean;
  allowCustom: boolean;
  options: Array<{ id: string; label: string; description?: string }>;
}

/** 原生提问请求 */
export interface NativeQuestionRequest {
  reqId: string;
  title: string;
  questions: NativeQuestionItem[];
  responseMode: 'blocking' | 'followup';
}

/** 回答内容 */
export interface QuestionAnswerInput {
  answers: Array<{
    questionId: string;
    optionIds?: string[];
    text?: string;
  }>;
}

/** 统一事件类别（Hub 落库时分配 seq） */
export type AgentEventKind =
  | 'text'
  | 'thought'
  | 'tool_call'
  | 'diff'
  | 'done'
  | 'error'
  | 'plan'
  | 'usage'
  | 'question'
  | 'subagent'
  | 'approval_request'
  | 'capability_update'
  | 'status';

/** 统一 Agent 事件；eventId 重发时保持同一标识 */
export interface AgentEvent {
  eventId: string;
  kind: AgentEventKind;
  content?: string;
  title?: string;
  targetPath?: string;
  diffText?: string;
  commandText?: string;
  payload?: Record<string, unknown>;
  runId?: string | null;
  providerItemId?: string | null;
  /** 文本已累计长度（UTF-16）；由 Worker 在发送前补齐 */
  offset?: number;
  parentId?: string | null;
  /** M1 S21：被预览上限截断前的完整内容；只供 Worker 落 artifact，不直接发给 Hub */
  fullContent?: string;
  fullDiffText?: string;
}

/** 附件输入（S11 完整校验） */
export interface TurnAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  localPath?: string;
  remoteRef?: string;
}

/** 单轮输入 */
export interface TurnInput {
  text: string;
  attachments?: TurnAttachment[];
  workflowSkill: string;
  systemContext?: string;
  runId?: string;
  signal?: AbortSignal;
  /** 审批回调：阻塞等待 NBot 决策；断线/拒绝时返回 reject/abort */
  requestApproval?: (
    req: NativeApprovalRequest
  ) => Promise<ApprovalDecisionInput>;
  /** M1 S6：provider 撤回工具调用时通知 Hub 关闭对应审批卡 */
  withdrawApproval?: (workerReqId: string, reason: string) => void;
  /** 结构化提问回调；不支持提问的通道不调用 */
  requestQuestion?: (
    req: NativeQuestionRequest
  ) => Promise<QuestionAnswerInput>;
  /** 适配器确认接收本条任务时调用，用于在真实送达时生成排除回执；可等待且只调用一次 */
  onAccepted?: () => void | Promise<void>;
}

/** 会话打开参数 */
export interface SessionOptions {
  nbotSessionId: string;
  cwd: string;
  permissionMode: CodePermissionMode;
  model?: string | null;
  reasoningEffort?: string | null;
  /** 模型级档位选择；由 Hub 透传，缺省表示使用助手默认值 */
  modelOptions?: CodeModelOptionSelection[];
  /** O9：工作流 / 联网 / MCP 策略；仅支持原生运行时的部分生效 */
  workflowMode?: CodeWorkflowMode;
  webSearchMode?: CodeWebSearchMode;
  mcpPolicy?: CodeMcpPolicyDto;
  mcpServers?: unknown[];
  additionalDirectories?: string[];
  workflowBundleDir?: string;
  attachmentsDir?: string;
  /** 本次任务冻结的排除项；有排除时不得挂载完整工作流目录 */
  contextExclusion?: ContextExclusionSnapshot | null;
  providerMeta?: Record<string, unknown>;
  /** 持久化事件绑定：首轮拿到原生 ID 时尽早回调保存 */
  onExternalRef?: (ref: string) => void | Promise<void>;
  onApprovalRequest?: (req: NativeApprovalRequest) => void;
  onQuestionRequest?: (req: NativeQuestionRequest) => void;
}

/** 统一会话接口 */
export interface AgentSession {
  readonly externalRef: string;
  readonly runtimeKind: RuntimeKind;
  readonly implementation: string;
  /** B2-4：原生子进程 PID；无独立进程的运行时为空 */
  readonly processId?: number | null;
  /** B2-4：当前会话所属 provider 账号指纹；无法获取返回 null */
  getAccountFingerprint?(): Promise<{ fingerprint: string; label?: string } | null>;
  send(input: TurnInput): AsyncIterable<AgentEvent>;
  /** 会话内改模型/档位：能原地切就原地切；不支持时抛 OPTIONS_UNSUPPORTED 由管理器续接/重建 */
  setOptions?(input: {
    model?: string | null;
    reasoningEffort?: string | null;
    modelOptions?: CodeModelOptionSelection[];
  }): Promise<void>;
  respondApproval(
    reqId: string,
    decision: ApprovalDecisionInput
  ): Promise<void>;
  respondQuestion?(reqId: string, answer: QuestionAnswerInput): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
  listCapabilities?(): Promise<CodeAgentCapabilitiesDto>;
}

/** 统一运行时接口 */
export interface AgentRuntime {
  readonly id: CodeAgentId;
  readonly runtimeKind: RuntimeKind;
  readonly implementation: string;
  detect(): Promise<RuntimeStatus>;
  openSession(options: SessionOptions): Promise<AgentSession>;
  /** ref 为空/失效时显式报错，绝不静默新建 */
  resumeSession(ref: string, options: SessionOptions): Promise<AgentSession>;
  /** 可选：分叉会话（OpenCode 等）；失败时显式报错，父会话不受影响 */
  forkSession?(ref: string, options: SessionOptions): Promise<AgentSession>;
  /** B2-4：provider 账号指纹；无法获取返回 null（恢复时默认阻止） */
  getAccountFingerprint?(): Promise<{
    fingerprint: string;
    label?: string;
  } | null>;
  listCapabilities(options?: {
    cwd?: string;
    /** true 时绕过 Worker 侧 TTL 缓存，强制重新探测 */
    refresh?: boolean;
  }): Promise<CodeAgentCapabilitiesDto>;
}

/** 能力目录默认值：provider 不支持或探测失败时返回默认 + 原因 */
export function buildDefaultCapabilities(input: {
  agentId: CodeAgentId;
  runtimeKind: RuntimeKind;
  implementation: string;
  providerLabel: string;
  reason?: string;
  models?: CodeAgentModelDto[];
  modes?: string[];
  efforts?: string[];
  actions?: CodeAgentActionDto[];
  supportsQuestions?: boolean;
  supportsFork?: boolean;
  supportsResume?: boolean;
}): CodeAgentCapabilitiesDto {
  return {
    agentId: input.agentId,
    runtimeKind: input.runtimeKind,
    implementation: input.implementation,
    providerLabel: input.providerLabel,
    models: input.models ?? [],
    modes: input.modes ?? [],
    efforts: input.efforts ?? [],
    actions: input.actions ?? [],
    supportsQuestions: input.supportsQuestions ?? false,
    supportsFork: input.supportsFork ?? false,
    supportsResume: input.supportsResume ?? false,
    reason: input.reason,
    fetchedAt: new Date().toISOString(),
    source: input.reason ? 'default' : 'worker',
  };
}

/** 统一错误码：显式区分不可用原因，供 Hub 展示 */
export class RuntimeError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
  }
}
