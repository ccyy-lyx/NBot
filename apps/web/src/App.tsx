/**
 * NBot 前端应用根组件（apps/web）
 * 职责：挂载 AuthProvider、管理轻量 History 路由、深浅色主题与实时三端同步会话流，
 * 串联认证页、双视角主框架、手机/桌面侧栏直开多助手单聊、流式对话（带 streamId 防交错与主人重试）及设置页。
 */
import { Bell, Sparkles } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  BUILTIN_WORKFLOW_SKILLS,
  CODE_AGENT_DISPLAY_NAMES,
  type AuthorizedProjectCreateReq,
  type AvatarColor,
  type BareModelOption,
  type BotAvatarId,
  type BotDto,
  type ChatConversationSummaryDto,
  type ChatImageAttachment,
  type ChatMessageDto,
  type ChatToolCallInfo,
  type ChatSearchHitDto,
  type CodeAgentId,
  type CodeAgentActivityDto,
  type CodeAgentQueueStateDto,
  type CodeAgentStatusDto,
  type CodeApprovalDto,
  type CodeAttachmentMetaDto,
  type CodeApprovalStatus,
  type CodeAttentionEventDto,
  type CodeMessageDto,
  type CodePermissionRuleDto,
  type CodeQuestionDto,
  type CodeRecoveryDto,
  type CodeSessionDto,
  type CodeSessionSettingsReq,
  type CodeStreamEventDto,
  type CodeSubagentRunDto,
  type CodeWorktreeStatusDto,
  type CodeWorkspaceStatusDto,
  type ConversationDto,
  type ConversationOptionsResp,
  type GroupCollabStateDto,
  type GroupMode,
  type MemoryDto,
  type RuntimeKind,
  type WorkflowSkillId,
  type WorkflowUpgradeReport,
  type WorkflowSkillMeta,
  type WorkerDeviceStatus,
  type WsMemoryExtractedPayload,
} from '@nbot/shared';
import { AddWorkspaceDialog } from './components/AddWorkspaceDialog';
import {
  clearLastCodeSession,
  readLastCodeSession,
  writeLastCodeSession,
} from './lib/lastCodeSession';
import type { CodeAgentSettingsParams } from './components/AgentModelControl';
import { AppShell } from './components/AppShell';
import { ArchivedConversationsSheet } from './components/ArchivedConversationsSheet';
import { BotAvatar } from './components/BotAvatar';
import { ChatThread, type ChatDisplayError } from './components/ChatThread';
import { ChatSearchModal } from './components/ChatSearchModal';
import { ChatToCodeModal } from './components/ChatToCodeModal';
import { CodeAttentionInbox } from './components/CodeAttentionInbox';
import type { CodeDraftCreateParams } from './components/CodeDraftSession';
import { CodeWorkbench } from './components/CodeWorkbench';
import { CodeWorkspaceList } from './components/CodeWorkspaceList';
import { WorkflowUpgradeModal } from './components/WorkflowUpgradeModal';
import { CreateGroupModal } from './components/CreateGroupModal';
import { DeleteConversationDialog } from './components/DeleteConversationDialog';
import { CodeArchivedSheet } from './components/CodeArchivedSheet';
import { DeleteCodeSessionDialog } from './components/DeleteCodeSessionDialog';
import { GroupCollabPopover } from './components/GroupCollabPopover';
import { LegacyProjectClaimDialog } from './components/LegacyProjectClaimDialog';
import { MemoryInlineToast } from './components/MemoryInlineToast';
import { MentionPicker } from './components/MentionPicker';
import { NewConversationModal } from './components/NewConversationModal';
import { RenameConversationDialog } from './components/RenameConversationDialog';
import { WorkerDevicePicker } from './components/WorkerDevicePicker';
import { WorkerStatusPopover } from './components/WorkerStatusPopover';
import type { SidebarItem } from './components/Sidebar';
import { ToastHost, type ToastState } from './components/ToastHost';
import {
  AuthProvider,
  isPathForbiddenForUser,
  useAuth,
  type StoredSession,
} from './context/AuthContext';
import { useTheme } from './hooks/useTheme';
import { pdfSendError } from './hooks/useChatPdfDraft';
import { buildAttentionOwnershipKey, useCodeAttention, type AttentionClickInput, type AttentionRenderedEntry, type AttentionVisit, type AttentionVisitSync } from './hooks/useCodeAttention';
import { useCodeSessionContext } from './hooks/useCodeSessionContext';
import { useCodeSendQueue, type ContextQueuedSend } from './hooks/useCodeSendQueue';
import {
  describeChatTargetSendError,
  describeWorkerDeviceListError,
  isLocalFileReadCommand,
  useChatWorkerTarget,
} from './hooks/useChatWorkerTarget';
import {
  adoptPermissionGeneration,
  ApiClientError,
  codeActivityConflictMessage,
  freezeQueueRequestIdentity,
  getApiBaseGeneration,
  getApiBaseUrl,
  getQueueRequestIdentityKey,
  isAuthReplayBlockedError,
  legacyClaimableProjectId,
  ProjectDeleteUnconfirmedError,
  subscribeApiBaseChange,
  type NBotApiClient,
  type QueueRequestIdentity,
  type RequestIdentity,
} from './lib/api';
import {
  isTauriDesktop,
  LocalDirectoryTargetBlockedError,
  pickAndAuthorizeProject,
  resolveLocalDirectoryTarget,
} from './lib/desktopBridge';
import {
  CodeStatusRequestStaleError,
  normalizeCodeInstallId,
  resolveRemoteCodeStatus,
  type CodeStatusSource,
} from './lib/codeStatusSource';
import {
  LEGACY_CLAIM_TARGET_CHANGED_NOTICE,
  WORKER_SESSION_NOT_ON_TARGET_HINT,
  workerOfflineGateDetail,
  workerOfflineGateTitle,
  workerOfflinePillLabel,
  workerOnlinePillLabel,
  workerPermitPendingGateDetail,
  workerPermitPendingGateTitle,
  workerSurfaceFromLocal,
  type WorkerSurfaceMode,
} from './lib/codeWorkerCopy';
import { applyStreamTextPart, createStreamTextState, streamTextOf, type StreamTextState } from './lib/codeEvents';
import {
  attentionGenerationKey as buildAttentionGenerationKey,
  readAccessTokenContext,
  readAttentionContextMetadata,
  readCodeAttentionChange,
  type AttentionContextMetadata,
  type AttentionGenerationContext,
} from './lib/wsClient';
import {
  clearNotificationTargets,
  isNotificationTargetCurrent,
  notificationBindingKey,
  notificationCapability,
  normalizeNotificationKind,
  registerNotificationClickHandler,
  rememberNotificationTarget,
  resolveNotificationTarget,
  showCodeAttentionNotification,
  syncNotificationTargetBinding,
  syncNotificationTargetIdentity,
  type NotificationAttentionSnapshot,
  type NotificationClickPayload,
  type NotificationKind,
  type NotificationTargetBinding,
} from './lib/nativeBridge';
import { AuthPage } from './pages/AuthPage';
import { SettingsPage } from './pages/SettingsPage';

/** S18：活动/历史分类由服务端提供；缺失分类不能按 active 猜测。 */
function hasSourceCardClass(item: { cardClass?: string }): boolean {
  return item.cardClass === 'active' || item.cardClass === 'history';
}

/** 只拦截本页刚结清后迟到的旧 active pending；服务端明确归为历史的结果仍须展示。 */
function isLocallySettledActivePending(
  item: { id: string; status: string; cardClass?: string },
  settled: Set<string>,
): boolean {
  return item.status === 'pending' && item.cardClass !== 'history' && settled.has(item.id);
}

class MissingSourceCardClassError extends Error {
  constructor() {
    super('原事项状态暂不可用');
    this.name = 'MissingSourceCardClassError';
  }
}

/** S24：通知绑定就绪阶段。恢复中/等待权限代暂态保留同登录映射与待消费点击；已知失配、退出、撤权、切服立即清退。 */
type NotificationBindingPhase = 'hydrating' | 'awaiting' | 'ready' | 'family' | 'signed-out' | 'invalid';

type NotificationVersionState = {
  key: string;
  revision: string | null;
  marker: number;
  requestMarker: number | null;
  inFlight: Promise<{ revision: string | null; counts: unknown; denied: boolean }> | null;
  controller: AbortController | null;
};

function emptyNotificationVersionState(): NotificationVersionState {
  return { key: '', revision: null, marker: 0, requestMarker: null, inFlight: null, controller: null };
}

type SourceReadScope = {
  generationKey: string;
  epoch: number;
  globalRequest: number;
  revision: bigint;
  settledApprovals: Set<string>;
  settledQuestions: Set<string>;
};

function createSourceReadScope(generationKey: string): SourceReadScope {
  return {
    generationKey, epoch: 0, globalRequest: 0, revision: 0n,
    settledApprovals: new Set<string>(), settledQuestions: new Set<string>(),
  };
}

/**
 * V5-WIN-02 r9：最近一次已确认的远程目标快照。
 * 写操作（添加目录、新建会话、发消息、接管确认）只读取与提交校验此快照，
 * 绝不复用可能被迟到响应改写的界面状态。
 */
type ConfirmedCodeTarget = {
  mode: 'local' | 'remote';
  installId: string | null;
  dispatchReady: boolean;
  selectionEpoch: number;
  scope: SourceReadScope;
  /** V5-WIN-02 r10（M3-SPEC-09）：同快照目标节点已授权项目 ID，用于按会话实际归属核对执行许可。 */
  projectIds: string[];
};

/**
 * V5-WIN-02 r11（M3-SPEC-09）：发送/重试/创建/接管等跨 await 写路径的固定来源与目标指纹。
 * 捕获时冻结身份作用域、切机代次、本地/远程模式、归一化安装号（CLI 回退的 null 仍以 remote 模式区分）
 * 与发起请求时的 API 身份；校验时允许同一目标的正常刷新产生新快照，但拒绝旧作用域/代次、换目标或权限来源变化。
 */
type CodeTargetFingerprint = {
  scope: SourceReadScope;
  selectionEpoch: number;
  mode: 'local' | 'remote';
  installId: string | null;
  requestIdentity: RequestIdentity | null;
  queueIdentity: QueueRequestIdentity | null;
};

/** V5-WIN-02 r11（M3-ENG-09）：刷新独立状态分支统一的结果形状（本地/远程共用）。 */
type CodeStatusOutcome = {
  source: CodeStatusSource;
  status: CodeWorkspaceStatusDto | null;
  devices?: WorkerDeviceStatus[] | null;
  devicesError?: string | null;
  selectedInstallId?: string | null;
  dispatchReady?: boolean;
  onlineDeviceCount?: number;
};

type LegacyClaimRequestInput = {
  projectId: string;
  name: string;
  absPath: string;
  installId: string;
  origin: 'add-workspace' | 'popover-authorize';
};

/** V5-WIN-02 r10（M3-ENG-09/M3-SPEC-09）：接管确认打开瞬间的目标模式、身份作用域与切机代次快照。 */
type LegacyClaimRequest = LegacyClaimRequestInput & {
  mode: 'local' | 'remote';
  scope: SourceReadScope;
  selectionEpoch: number;
};

type CodeSessionWriteGate = {
  ok: boolean;
  waitingPermit: boolean;
  /** 会话所属项目不在当前已确认目标电脑名下（另一台电脑/节点的历史会话只读）。 */
  notOnTarget: boolean;
  targetInstallId: string | null;
};

type LegacyClaimTargetCheck =
  | { ok: true }
  | { ok: false; reason: 'changed' | 'permit' | 'offline' };

/** V5-WIN-02 r10：写门禁拒绝时按会话归属/等待许可/离线给出统一大白话提示。 */
function describeCodeWriteBlock(
  gate: { waitingPermit?: boolean; notOnTarget?: boolean },
  surface: WorkerSurfaceMode
): { title: string; message: string } {
  if (gate.notOnTarget) {
    return { title: '该会话暂不可写入', message: WORKER_SESSION_NOT_ON_TARGET_HINT };
  }
  return gate.waitingPermit
    ? { title: workerPermitPendingGateTitle(surface), message: workerPermitPendingGateDetail(surface) }
    : { title: workerOfflineGateTitle(surface), message: workerOfflineGateDetail(surface) };
}

/** V5-WIN-02 r10（M3-ENG-10）：状态浮层触发的接管确认关闭后，焦点回侧栏电脑状态触发按钮。 */
function statusPopoverTriggerElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector<HTMLElement>('button[aria-label="电脑与 7 大外部助手状态"]');
}

type CodeMessageLoadState = Readonly<{
  sessionId: string;
  viewVersion: number;
  navigationVersion: number;
  identityGeneration: number;
  status: 'loading' | 'ready' | 'failed';
  message: string | null;
}>;

/** M2-BIZ-15：目标会话消息历史失败要明确告知，不把失败伪装成空会话，也不写标读。 */
function codeMessageFailureText(error: unknown): string {
  if (error instanceof ApiClientError && error.status === 403) {
    return '无权读取目标会话消息，未标记为已读。请检查账号与会话权限后重试。';
  }
  if (error instanceof ApiClientError && error.status === 404) {
    return '目标会话不存在或已无法访问，未标记为已读。';
  }
  return '暂时无法读取目标会话消息，未标记为已读。请检查网络后重新进入会话。';
}

/**
 * V5-WIN-02 r12（M3-SPEC-10）：首条消息发送失败是否「确定未被 Hub 接受」。
 * 仅 401 重放阻断与 Hub 明确的 4xx 拒绝（不含超时 408、限流 429 与响应截断 outcomeUnknown）
 * 可确认首次请求未生效；网络中断/超时/5xx 结果未知，必须保留原 clientMsgId 对账，
 * 绝不能把可能已提交的正文恢复成可新键重提的草稿。
 */
function isCodeSendDefiniteRejection(error: unknown): boolean {
  if (isAuthReplayBlockedError(error)) return true;
  if (!(error instanceof ApiClientError)) return false;
  if (error.outcomeUnknown) return false;
  return error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}


interface AppRouterProps {
  initialPath?: string;
}

interface StreamSlot {
  streamId?: number;
  pendingClientMsgId?: string;
  pending: boolean;
  text: string;
  botName?: string;
  botColor?: AvatarColor;
  botAvatarId?: BotAvatarId;
  /** B1-4 S5：本轮实时工具调用卡 */
  toolCalls?: ChatToolCallInfo[];
}

/** PDF 的 HTTP 回执为十进制字符串，实时事件和旧回执沿用数字。 */
function normalizeChatStreamId(value: unknown): number | undefined {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** B2-2 S3：agy 排队态；full=true 表示队列已满 */

function makeRetryMsgId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `retry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 合并会话更新：置顶字段是按用户查询的，未返回时保留本地已有值，避免改名/切模式把置顶弄丢 */
function mergeConversationDto(
  previous: ConversationDto,
  updated: ConversationDto
): ConversationDto {
  return {
    ...previous,
    ...updated,
    pinnedAt:
      updated.pinnedAt === undefined ? previous.pinnedAt : updated.pinnedAt,
  };
}

/** 置顶优先、其余按最近更新时间排序；与后端列表 ORDER BY 保持一致 */
function sortConversations(list: ConversationDto[]): ConversationDto[] {
  return [...list].sort((a, b) => {
    const aPinned = a.pinnedAt ? Date.parse(a.pinnedAt) : 0;
    const bPinned = b.pinnedAt ? Date.parse(b.pinnedAt) : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

/** 从 /chat/<uuid> 深链里取出会话 ID；其他路径返回 null */
function conversationIdFromPath(path: string): string | null {
  const normalized = path.replace(/\/+$/, '') || '/';
  const match = /^\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
    normalized
  );
  return match?.[1] ?? null;
}

/**
 * S24/S22 第 31 轮：通知打开成功提示跟随真实自动标读结果，自动标读发生时不再固定声称「未自动标为已读」。
 * S22 第 32 轮：提示必须跟随服务端确认的实际改读数与关闭原因——确有更新、零变更无需重复标记、未完成/其他终态分别表达。
 */
function notificationOpenDetail(
  autoReadPlanned: boolean,
  sync: AttentionVisitSync | null,
  visitId: number | null,
): string {
  if (!autoReadPlanned) return '仅展示原事项，未自动标为已读。';
  const current = sync && visitId !== null && sync.visitId === visitId ? sync : null;
  if (current?.state === 'closed') {
    if (current.closedReason === 'changed') return '已自动核对并标记已读。';
    if (current.closedReason === 'no-change') return '当前无未读变更，无需重复标记。';
    return '自动标读未能完成，请打开收件箱查看或重新进入会话。';
  }
  if (current?.state === 'partial') return '部分事项未能自动标为已读，请打开收件箱查看。';
  if (current?.state === 'stale' || current?.state === 'unknown') return '未能自动标为已读，请打开收件箱查看或重新进入会话。';
  return '正在核对并标记已读…';
}

/** R8-BIZ-5：工作区删除核对项绑定请求发起时的账号与服务来源归属，身份切换后旧结果不得写入新状态。 */
type ProjectDeleteOwnership = {
  apiBase: string;
  serviceGeneration: number;
  userId: string;
  loginInstanceId: string;
  authGeneration: number;
};

type ProjectDeleteFollowup = {
  projectId: string;
  projectName: string;
  ownership: ProjectDeleteOwnership;
  /** not_deleted=项目仍在列表；cleanup_pending=已删除待 Worker 确认清理；unverified=核对结果暂不可用 */
  state: 'not_deleted' | 'cleanup_pending' | 'unverified';
  error: string | null;
};

function sameProjectDeleteOwnership(a: ProjectDeleteOwnership, b: ProjectDeleteOwnership): boolean {
  return (
    a.apiBase === b.apiBase &&
    a.serviceGeneration === b.serviceGeneration &&
    a.userId === b.userId &&
    a.loginInstanceId === b.loginInstanceId &&
    a.authGeneration === b.authGeneration
  );
}

export function AppContent({ initialPath }: AppRouterProps) {
  const {
    user,
    accessToken,
    authGeneration,
    authHydrating,
    loginInstanceId,
    apiBase: authApiBase,
    serviceGeneration: authServiceGeneration,
    api,
    desktopWorker,
    subscribeWs,
    subscribeWsState,
    setWsSyncing,
    wsConnectionState,
    readClickWatermark,
  } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [pathname, setPathname] = useState<string>(
    () => initialPath ?? window.location.pathname
  );
  const userId = user?.id ?? null;
  const isOwnerRole = user?.role === 'owner';
  // V5-WIN-02：桌面端本地模式只看壳/本机 installId 与 desktopWorker.localOnline + hubStatus，
  // 不再读取无 installId 的旧 CLI 全局 online；浏览器/手机保持远程选机模式。
  const desktopLocalMode = Boolean(isOwnerRole && desktopWorker.localMode);
  const workerSurface: WorkerSurfaceMode = workerSurfaceFromLocal(desktopLocalMode);
  const localShellInstallId = desktopLocalMode
    ? normalizeCodeInstallId(desktopWorker.status?.installId)
    : null;
  // S11：仅桌面主窗口主人身份且本机已获中枢确认在线时可携带本机安装号作为目录授权目标；Web/手机/等待确认恒为 null。
  const localWorkerInstallId =
    isOwnerRole && desktopWorker.supported && desktopWorker.localOnline
      ? desktopWorker.status?.installId ?? null
      : null;
  // S11 回修：提交瞬间通过最新桌面视图再次核验本机身份，绝不使用旧闭包或退回无选择器请求。
  const desktopWorkerRef = useRef(desktopWorker);
  desktopWorkerRef.current = desktopWorker;
  const resolveCurrentDirectoryTarget = useCallback(
    () => resolveLocalDirectoryTarget(desktopWorkerRef.current, isTauriDesktop()),
    []
  );
  const localDirectoryTarget = resolveLocalDirectoryTarget(
    desktopWorker,
    isTauriDesktop()
  );
  const prevUserIdRef = useRef<string | null>(userId);
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const [bots, setBots] = useState<BotDto[]>([]);
  const [conversations, setConversations] = useState<ConversationDto[]>([]);
  const [bareModels, setBareModels] = useState<BareModelOption[]>([]);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastSeqRef = useRef(0);
  const [renameTarget, setRenameTarget] = useState<ConversationDto | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [archivedConversations, setArchivedConversations] = useState<
    ConversationDto[]
  >([]);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedBusyId, setArchivedBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ConversationDto | null>(null);
  const [deleteSaving, setDeleteSaving] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [activeConvId, setActiveConvId] = useState<string | null>(() =>
    conversationIdFromPath(initialPath ?? window.location.pathname)
  );
  const activeConvIdRef = useRef(activeConvId);
  activeConvIdRef.current = activeConvId;
  const [newConversationOpen, setNewConversationOpen] = useState(false);
  const [newConversationError, setNewConversationError] = useState<
    string | null
  >(null);
  const [messagesByConv, setMessagesByConv] = useState<
    Record<string, ChatMessageDto[]>
  >({});
  const messagesByConvRef = useRef(messagesByConv);
  messagesByConvRef.current = messagesByConv;
  const [chatSummaryByConv, setChatSummaryByConv] = useState<
    Record<string, ChatConversationSummaryDto | null>
  >({});
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [chatToCodeSource, setChatToCodeSource] = useState<{
    title: string;
    content: string;
  } | null>(null);
  const [codeInboxOwner, setCodeInboxOwner] = useState<string | null>(null);
  const attentionNavigation = useRef(0);
  const stagedAttentionVisit = useRef<AttentionVisit | null>(null);
  const attentionVisitRef = useRef<AttentionVisit | null>(null);
  const [attentionVisit, setAttentionVisit] = useState<AttentionVisit | null>(null);
  /** S24：通知点击导航不触发旧自动标读；版本合并状态绑定完整身份与代际。 */
  const notificationNavigationRef = useRef(false);
  const notificationVersionMarkerRef = useRef(0);
  const notificationClickHandlerRef = useRef<(payload: NotificationClickPayload, frozenClickInput?: AttentionClickInput | null) => void>(() => undefined);
  const notificationVersionRef = useRef<NotificationVersionState>(emptyNotificationVersionState());
  /** 统一收口的通知生命周期代际：显式 403/撤权、切服、换代与卸载先递增代际再中止旧请求。 */
  const notificationLifecycleRef = useRef<{ epoch: number; confirmedKey: string | null }>({ epoch: 0, confirmedKey: null });
  /** S22 第 31 轮：暂存点击连同点击接收瞬间冻结的点击前输入；消费时绝不重新采样更高水位。 */
  const notificationPendingClickRef = useRef<{ payload: NotificationClickPayload; clickInput: AttentionClickInput | null } | null>(null);
  const notificationClickControllerRef = useRef<AbortController | null>(null);
  const notificationRenderPendingRef = useRef<{ targetId: string; kind: NotificationKind; sessionId: string } | null>(null);
  /** S24：已弹出的通知成功提示标识，用于按真实自动标读结果更新提示语。 */
  const notificationOpenToastRef = useRef<{ toastId: number; visitId: number | null } | null>(null);
  const [attentionTarget, setAttentionTarget] = useState<CodeAttentionEventDto>();
  /** S22 第 31 轮：通知直达原卡须经工作台第二次查询确认活动后才放行自动标读。 */
  const [attentionSourceGateState, setAttentionSourceGate] = useState<{
    targetId: string; sessionId: string; kind: NotificationKind; status: 'pending' | 'confirmed';
  } | null>(null);
  const attentionTargetRef = useRef(attentionTarget);
  attentionTargetRef.current = attentionTarget;
  const attentionDeniedRef = useRef<() => void>(() => undefined);
  const onAttentionDenied = useCallback(() => attentionDeniedRef.current(), []);
  const attentionUnavailableRef = useRef<(sessionId: string) => void>(() => undefined);
  const onAttentionSessionUnavailable = useCallback((sessionId: string) => attentionUnavailableRef.current(sessionId), []);
  const explicitAttentionDeniedRef = useRef(false);
  const directAttention = /^\/code\/attention\/?$/i.test(pathname);
  const codeInboxOpen = isOwnerRole && (directAttention || (userId !== null && codeInboxOwner === userId));
  const [chatFocusByConv, setChatFocusByConv] = useState<
    Record<string, string | null>
  >({});
  const [streamingByConv, setStreamingByConv] = useState<
    Record<string, StreamSlot>
  >({});
  const [draftByConv, setDraftByConv] = useState<Record<string, string>>({});
  const [errorByConv, setErrorByConv] = useState<
    Record<string, ChatDisplayError | null>
  >({});
  const [lastUserMsgByConv, setLastUserMsgByConv] = useState<
    Record<string, string>
  >({});
  /** 按消息 ID 绑定后台静默提炼的记忆轻提示，支持对话内一键修改/删除 */
  const [extractedByMsgId, setExtractedByMsgId] = useState<
    Record<string, MemoryDto[]>
  >({});
  /** 群聊实时协作进度、多人发起讨论开关、已选 @ 助手与新建群聊弹窗开关 */
  const [collabByConv, setCollabByConv] = useState<
    Record<string, GroupCollabStateDto | null>
  >({});
  const [triggerCollabArmedByConv, setTriggerCollabArmedByConv] = useState<
    Record<string, boolean>
  >({});
  const [mentionsByConv, setMentionsByConv] = useState<
    Record<string, string[]>
  >({});
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  /** 主人专属 Code 远程工作台状态（家人角色绝不拉取或挂载） */
  const [codeStatus, setCodeStatus] = useState<CodeWorkspaceStatusDto | null>(
    null
  );
  /** V5-WIN-02：工作台状态来源（local=桌面本机；desktop=远程选定电脑；global=旧 CLI/全局回退）。 */
  const [codeStatusSource, setCodeStatusSource] = useState<CodeStatusSource>('global');
  const codeStatusSourceRef = useRef<CodeStatusSource>('global');
  codeStatusSourceRef.current = codeStatusSource;
  /** V5-WIN-02 远程模式：已配对电脑列表与当前操作目标（身份切换时清空，迟到响应不得写入）。 */
  const [remoteDevices, setRemoteDevices] = useState<WorkerDeviceStatus[] | null>(null);
  const [remoteDevicesError, setRemoteDevicesError] = useState<string | null>(null);
  const [remoteDevicesLoading, setRemoteDevicesLoading] = useState(false);
  const [, setManualRemoteInstallId] = useState<string | null>(null);
  const manualRemoteInstallIdRef = useRef<string | null>(null);
  const [selectedRemoteInstallId, setSelectedRemoteInstallId] = useState<string | null>(null);
  const [onlineDeviceCount, setOnlineDeviceCount] = useState(0);
  /** V5-WIN-02 r9：远程写入许可门禁（同快照 online && canDispatch===true 且定向状态在线；旧 CLI 回退按 online）。 */
  const [remoteDispatchReady, setRemoteDispatchReady] = useState(false);
  /** V5-WIN-02 r11（M3-ENG-09）：本机模式写入许可只在当前完整确认的状态响应提交后才为 true；查询失败立即降级。 */
  const [localDispatchReady, setLocalDispatchReady] = useState(false);
  const localDispatchReadyRef = useRef(false);
  /** V5-WIN-02 r11：已确认目标/许可每次发布或撤销递增，驱动空闲自动排空 effect 在 sessions 单独失败时也能重评。 */
  const [codeTargetRevision, setCodeTargetRevision] = useState(0);
  const bumpCodeTargetRevision = useCallback(() => {
    setCodeTargetRevision((revision) => revision + 1);
  }, []);
  /** V5-WIN-02：旧命令行遗留同路径工作区接管确认。 */
  const [legacyClaimRequest, setLegacyClaimRequest] = useState<LegacyClaimRequest | null>(null);
  const legacyClaimRequestRef = useRef<LegacyClaimRequest | null>(legacyClaimRequest);
  legacyClaimRequestRef.current = legacyClaimRequest;
  const legacyClaimTokenRef = useRef(0);
  const legacyClaimInFlightRef = useRef(false);
  const [legacyClaimBusy, setLegacyClaimBusy] = useState(false);
  const [legacyClaimError, setLegacyClaimError] = useState<string | null>(null);
  /**
   * 有效工作台状态：桌面本地模式强制以 desktopWorker.localOnline 为在线依据，
   * 数据优先取最新一次 `?installId=<本机>` 查询结果，其次取壳核验通过的 hubStatus；
   * 远程模式直接使用解析后的 codeStatus。
   */
  const effectiveCodeStatus = useMemo<CodeWorkspaceStatusDto | null>(() => {
    if (desktopLocalMode) {
      const base = codeStatus ?? desktopWorker.hubStatus;
      if (!base) return null;
      return { ...base, online: desktopWorker.localOnline };
    }
    return codeStatus;
  }, [desktopLocalMode, codeStatus, desktopWorker.hubStatus, desktopWorker.localOnline]);
  const effectiveOnline = desktopLocalMode
    ? desktopWorker.localOnline
    : Boolean(effectiveCodeStatus?.online);
  /**
   * V5-WIN-02 r9：写入许可与「在线展示」分离。
   * - 本地：本机壳/中枢确认在线（localOnline）且当前状态分支已完整确认本机可写（localDispatchReady）；
   * - 远程：仅选定设备同快照 online && canDispatch===true 且定向状态在线才解锁；旧 CLI 回退同样经 remoteDispatchReady
   *   （真实设备列表 + 旧 CLI 在线才为 true，设备列表失败绝不放行）；
   * - 仅在线但 canDispatch 非 true 或未知时保留在线显示与只读浏览，但新建/草稿提交/发消息全部禁用。
   */
  const effectiveDispatchReady = desktopLocalMode
    ? Boolean(desktopWorker.localOnline) && localDispatchReady
    : Boolean(effectiveCodeStatus?.online) && remoteDispatchReady;
  const desktopLocalModeRef = useRef(desktopLocalMode);
  desktopLocalModeRef.current = desktopLocalMode;
  const effectiveOnlineRef = useRef(effectiveOnline);
  effectiveOnlineRef.current = effectiveOnline;
  const effectiveCodeStatusRef = useRef(effectiveCodeStatus);
  effectiveCodeStatusRef.current = effectiveCodeStatus;
  const effectiveDispatchReadyRef = useRef(effectiveDispatchReady);
  effectiveDispatchReadyRef.current = effectiveDispatchReady;
  /** B2-2：agy 等活动锁实时状态；null 表示当前空闲 */
  const [codeAgentActivity, setCodeAgentActivity] =
    useState<CodeAgentActivityDto | null>(null);
  /** B2-2 S3：按 Code 会话记录 agy 排队态 */
  const [codeAgentQueueBySession, setCodeAgentQueueBySession] = useState<
    Record<string, CodeAgentQueueStateDto>
  >({});
  // 排队事件按会话和轮次归属；旧轮次的迟到终态不能清掉新队列。
  const codeAgentQueueRunRef = useRef<
    Record<string, { runId: string | null; clientMsgId?: string; seq?: number }>
  >({});
  // 开始或退出队列的轮次不能因迟到的位置广播重新进入排队态。
  const codeRetiredQueueRunsRef = useRef<Record<string, Set<string>>>({});
  // 终态可能先于发送回执到达，按消息标识记住已结束的请求。
  const codeSettledMessageIdsRef = useRef<Record<string, Set<string>>>({});
  const codeTerminalVersionRef = useRef<Record<string, number>>({});
  const codeSendStartVersionsRef = useRef<Record<string, Record<string, number>>>({});
  /** B2-1：按父会话缓存子任务 */
  const [codeSubagentsByParent, setCodeSubagentsByParent] = useState<
    Record<string, CodeSubagentRunDto[]>
  >({});
  /** B2-3：按会话缓存 worktree 状态 */
  const [codeWorktreeBySession, setCodeWorktreeBySession] = useState<
    Record<string, CodeWorktreeStatusDto>
  >({});
  /** 保留、合并和清理互斥，避免保留设置尚未生效就清理目录。 */
  const [codeWorktreeBusyBySession, setCodeWorktreeBusyBySession] = useState<
    Record<string, boolean>
  >({});
  const codeWorktreeVersionRef = useRef<Record<string, number>>({});
  /** B2-4：按会话缓存原生恢复状态 */
  const [codeRecoveryBySession, setCodeRecoveryBySession] = useState<
    Record<string, CodeRecoveryDto>
  >({});
  // 恢复读取和实时事件按会话比对版本，防止旧响应回滚已确认状态。
  const codeRecoveryVersionRef = useRef<Record<string, number>>({});
  const codeRecoverySnapshotRef = useRef<Record<string, CodeRecoveryDto>>({});
  const codeRecoverySyncPromiseRef = useRef<
    Record<string, { version: number; promise: Promise<CodeRecoveryDto | null> }>
  >({});
  const [codeRecoveryBusy, setCodeRecoveryBusy] = useState(false);
  const [codeSessions, setCodeSessions] = useState<CodeSessionDto[]>([]);
  // V5-WIN-02 r10：写门禁同步读取最新会话列表（按会话实际归属项目核对执行许可），不等下一次重渲染。
  const codeSessionsRef = useRef(codeSessions);
  codeSessionsRef.current = codeSessions;
  /** B2-6：子会话/直达会话不在主列表时按 id 缓存 */
  const [codeExtraSessions, setCodeExtraSessions] = useState<
    Record<string, CodeSessionDto>
  >({});
  const codeExtraSessionsRef = useRef(codeExtraSessions);
  codeExtraSessionsRef.current = codeExtraSessions;
  const [archivedCodeSessions, setArchivedCodeSessions] = useState<
    CodeSessionDto[]
  >([]);
  const archivedCodeSessionsRef = useRef(archivedCodeSessions);
  archivedCodeSessionsRef.current = archivedCodeSessions;
  const [archivedCodeOpen, setArchivedCodeOpen] = useState(false);
  const [archivedCodeError, setArchivedCodeError] = useState<string | null>(
    null
  );
  const [archivedCodeBusyId, setArchivedCodeBusyId] = useState<string | null>(
    null
  );
  const [deleteCodeTarget, setDeleteCodeTarget] =
    useState<CodeSessionDto | null>(null);
  const [deleteCodeBusy, setDeleteCodeBusy] = useState(false);
  const [deleteCodeError, setDeleteCodeError] = useState<string | null>(null);
  const [activeCodeSessionId, setActiveCodeSessionId] = useState<string | null>(
    null
  );
  const activeCodeSessionIdRef = useRef(activeCodeSessionId);
  activeCodeSessionIdRef.current = activeCodeSessionId;
  const [codeMessagesBySession, setCodeMessagesBySession] = useState<
    Record<string, CodeMessageDto[]>
  >({});
  const [codeMessageLoad, setCodeMessageLoad] = useState<CodeMessageLoadState | null>(null);
  const codeMessageLoadRef = useRef<CodeMessageLoadState | null>(null);
  const codeMessageRequestRef = useRef(0);
  const applyCodeMessageLoad = useCallback((next: CodeMessageLoadState | null) => {
    codeMessageLoadRef.current = next;
    setCodeMessageLoad(next);
  }, []);
  // 异步放弃响应应使用刚加载完成的消息，而不是点击时的旧闭包。
  const codeMessagesBySessionRef = useRef(codeMessagesBySession);
  codeMessagesBySessionRef.current = codeMessagesBySession;
  const [codeApprovals, setCodeApprovals] = useState<CodeApprovalDto[]>([]);
  // V5-WIN-02 r11（M3-SPEC-09）：审批/提问写入口按卡片 ID 从最新数据解析真实会话，绝不凭演示状态放行或回退旧闭包。
  const codeApprovalsRef = useRef(codeApprovals);
  codeApprovalsRef.current = codeApprovals;
  /** S3：按会话缓存的原生结构化提问与持久事件 */
  const [codeQuestionsBySession, setCodeQuestionsBySession] = useState<
    Record<string, CodeQuestionDto[]>
  >({});
  const codeQuestionsBySessionRef = useRef(codeQuestionsBySession);
  codeQuestionsBySessionRef.current = codeQuestionsBySession;
  const [codeRuntimeEventsBySession, setCodeRuntimeEventsBySession] = useState<
    Record<string, CodeStreamEventDto[]>
  >({});
  const codeRuntimeEventsRef = useRef(codeRuntimeEventsBySession);
  codeRuntimeEventsRef.current = codeRuntimeEventsBySession;
  /** M9 S6：按工作区隔离的「总是允许」规则（全部未撤销规则） */
  const [codeRules, setCodeRules] = useState<CodePermissionRuleDto[]>([]);
  const [codeWorkflowSkills, setCodeWorkflowSkills] = useState<
    readonly WorkflowSkillMeta[]
  >(BUILTIN_WORKFLOW_SKILLS);
  const [codeStreamBySession, setCodeStreamBySession] = useState<
    Record<string, string>
  >({});
  const [codeThoughtBySession, setCodeThoughtBySession] = useState<
    Record<string, string>
  >({});
  const [codeDraftBySession, setCodeDraftBySession] = useState<
    Record<string, string>
  >({});
  const [codeSkillBySession, setCodeSkillBySession] = useState<
    Record<string, WorkflowSkillId>
  >({});
  const [codeErrorBySession, setCodeErrorBySession] = useState<
    Record<string, string | null>
  >({});
  const [codeQueueSyncErrorBySession, setCodeQueueSyncErrorBySession] = useState<
    Record<string, string | null>
  >({});
  const [codeConcurrentBySession, setCodeConcurrentBySession] = useState<
    Record<string, number>
  >({});
  /** S5：新会话草稿态（不落库）与添加工作区弹窗 */
  const [codeDraftOpen, setCodeDraftOpen] = useState(false);
  const [codeDraftProjectId, setCodeDraftProjectId] = useState<string | null>(
    null
  );
  const [codeDraftAgentId, setCodeDraftAgentId] = useState<CodeAgentId | null>(
    null
  );
  const [codeDraftRuntimeKind, setCodeDraftRuntimeKind] =
    useState<RuntimeKind | null>(null);
  const [codeDraftInitialContent, setCodeDraftInitialContent] = useState('');
  const activeCodeSession = activeCodeSessionId
    ? codeSessions.find((session) => session.id === activeCodeSessionId) ??
      archivedCodeSessions.find((session) => session.id === activeCodeSessionId) ??
      codeExtraSessions[activeCodeSessionId] ?? null
    : null;
  const activeWorktree = activeCodeSessionId ? codeWorktreeBySession[activeCodeSessionId] : null;
  /** R8-BIZ-5：删除未确认的工作区续查项；按发起时身份归属隔离，切换账号/登录/服务即清除。 */
  const [projectDeleteFollowups, setProjectDeleteFollowups] = useState<Record<string, ProjectDeleteFollowup>>({});
  const [projectDeleteRecheckingId, setProjectDeleteRecheckingId] = useState<string | null>(null);
  const projectDeleteInflightRef = useRef<Set<string>>(new Set());
  const [contextResubmissions, setContextResubmissions] = useState<Record<string, ContextQueuedSend[]>>({});
  // 账号变化后，旧请求不能使用新账号凭据继续读取旧会话。
  const codeAccountRef = useRef({ userId, version: 0 });
  if (codeAccountRef.current.userId !== userId) {
    codeAccountRef.current = { userId, version: codeAccountRef.current.version + 1 };
  }
  // 放弃请求期间主人可以离开会话；迟到结果不能替他切换页面或覆盖草稿。
  const codeViewRef = useRef({
    userId,
    sessionId: activeCodeSessionId,
    draftOpen: codeDraftOpen,
    pathname,
    version: 0,
  });
  if (
    codeViewRef.current.userId !== userId ||
    codeViewRef.current.sessionId !== activeCodeSessionId ||
    codeViewRef.current.draftOpen !== codeDraftOpen ||
    codeViewRef.current.pathname !== pathname
  ) {
    codeViewRef.current = {
      userId,
      sessionId: activeCodeSessionId,
      draftOpen: codeDraftOpen,
      pathname,
      version: codeViewRef.current.version + 1,
    };
  }
  // 原事项终态缓存与请求快照按服务地址、账号、登录代、权限代和数据代共同换代；
  // 任一变化同步丢弃在途请求与结清记忆，避免恢复后同 UUID 待办被旧代结果挡住。
  const apiBaseUrl = authApiBase || getApiBaseUrl();
  // R8-BIZ-5：项目删除与续查绑定发起时的账号与服务来源归属；身份切换立即换代并清除旧续查入口。
  const projectDeleteOwnership = useMemo<ProjectDeleteOwnership | null>(() => {
    if (!isOwnerRole || !userId || !loginInstanceId) return null;
    return { apiBase: apiBaseUrl, serviceGeneration: authServiceGeneration, userId, loginInstanceId, authGeneration };
  }, [isOwnerRole, userId, loginInstanceId, apiBaseUrl, authServiceGeneration, authGeneration]);
  const projectDeleteOwnershipRef = useRef<ProjectDeleteOwnership | null>(projectDeleteOwnership);
  projectDeleteOwnershipRef.current = projectDeleteOwnership;
  const projectDeleteOwnershipKey = projectDeleteOwnership
    ? JSON.stringify([
        projectDeleteOwnership.apiBase,
        projectDeleteOwnership.serviceGeneration,
        projectDeleteOwnership.userId,
        projectDeleteOwnership.loginInstanceId,
        projectDeleteOwnership.authGeneration,
      ])
    : null;
  const projectDeleteOriginRef = useRef<{ key: string | null; epoch: number }>({
    key: projectDeleteOwnershipKey,
    epoch: 0,
  });
  if (projectDeleteOriginRef.current.key !== projectDeleteOwnershipKey) {
    projectDeleteOriginRef.current = {
      key: projectDeleteOwnershipKey,
      epoch: projectDeleteOriginRef.current.epoch + 1,
    };
  }
  const projectDeleteEpochRef = useRef(projectDeleteOriginRef.current.epoch);
  projectDeleteEpochRef.current = projectDeleteOriginRef.current.epoch;
  useEffect(() => {
    setProjectDeleteFollowups((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setProjectDeleteRecheckingId(null);
    projectDeleteInflightRef.current.clear();
  }, [projectDeleteOwnershipKey]);
  const visibleProjectDeleteFollowups = useMemo(
    () => (projectDeleteOwnership
      ? Object.values(projectDeleteFollowups).filter((entry) =>
          sameProjectDeleteOwnership(entry.ownership, projectDeleteOwnership))
      : []),
    [projectDeleteFollowups, projectDeleteOwnership]
  );
  const tokenContext = readAccessTokenContext(accessToken);
  const tokenBindingKey = JSON.stringify([
    apiBaseUrl, authServiceGeneration, userId ?? '', authGeneration, tokenContext.sid ?? '', tokenContext.dataEpoch ?? '',
  ]);
  const attentionContextRef = useRef<(AttentionGenerationContext & { bindingKey: string }) | null>(null);
  let attentionContext = attentionContextRef.current;
  if (!attentionContext || attentionContext.bindingKey !== tokenBindingKey) {
    attentionContext = {
      bindingKey: tokenBindingKey,
      apiBase: apiBaseUrl,
      serviceGeneration: authServiceGeneration,
      userId,
      authGeneration,
      sid: tokenContext.sid,
      dataEpoch: tokenContext.dataEpoch,
      permissionGeneration: null,
    };
    attentionContextRef.current = attentionContext;
  }
  const attentionGeneration = buildAttentionGenerationKey(attentionContext);
  const attentionOwnershipKey = buildAttentionOwnershipKey({
    apiBase: apiBaseUrl,
    serviceGeneration: authServiceGeneration,
    loginInstanceId,
    authGeneration,
    userId,
    role: user?.role ?? null,
    sid: tokenContext.sid,
    dataEpoch: tokenContext.dataEpoch,
  });
  // S24：通知映射严格绑定当前服务、账号、登录、权限代与数据代；任一变化立即清退旧引用。
  const notificationBinding = useMemo<NotificationTargetBinding | null>(() => {
    if (!isOwnerRole || !userId || !user?.role || !loginInstanceId || !attentionContext) return null;
    const candidate: NotificationTargetBinding = {
      apiBase: apiBaseUrl,
      serviceGeneration: authServiceGeneration,
      userId,
      role: user.role,
      loginInstanceId,
      sid: attentionContext.sid ?? '',
      dataEpoch: attentionContext.dataEpoch ?? '',
      permissionGeneration: attentionContext.permissionGeneration ?? '',
    };
    return notificationBindingKey(candidate) ? candidate : null;
  }, [isOwnerRole, userId, user?.role, loginInstanceId, apiBaseUrl, authServiceGeneration, attentionContext]);
  // 恢复中/权限代未到齐的暂态保留同登录映射、冻结版本与待消费点击；身份或代际已知失配立即清退。
  const notificationBindingPhase: NotificationBindingPhase = authHydrating
    ? 'hydrating'
    : (!userId || !user?.role || !loginInstanceId)
      ? 'signed-out'
      : !isOwnerRole
        ? 'family'
        : !notificationBinding
          ? 'invalid'
          : !attentionContext?.permissionGeneration
            ? 'awaiting'
            : 'ready';
  const notificationBindingRef = useRef<NotificationTargetBinding | null>(notificationBinding);
  notificationBindingRef.current = notificationBindingPhase === 'ready' ? notificationBinding : null;
  const notificationBindingPhaseRef = useRef<NotificationBindingPhase>(notificationBindingPhase);
  notificationBindingPhaseRef.current = notificationBindingPhase;
  /** 统一失效通知任务与点击任务：先递增代际并摘掉旧状态，再中止旧请求控制器；不匹配的旧结果零写零发。 */
  const invalidateNotificationLifecycle = useCallback((options?: { clearMappings?: boolean; keepPendingClick?: boolean }) => {
    notificationLifecycleRef.current.epoch += 1;
    if (!options?.keepPendingClick) notificationPendingClickRef.current = null;
    notificationRenderPendingRef.current = null;
    notificationClickControllerRef.current?.abort();
    notificationClickControllerRef.current = null;
    if (options?.clearMappings) clearNotificationTargets();
    const previous = notificationVersionRef.current;
    notificationVersionRef.current = emptyNotificationVersionState();
    previous.controller?.abort();
  }, []);
  const [, setAttentionContextVersion] = useState(0);
  const codeSourceReadRef = useRef<SourceReadScope>(createSourceReadScope(attentionGeneration));
  /** V5-WIN-02 r9：切机/身份切换版本号；每次手动切机或身份变化立即推进，使所有在途旧刷新作废。 */
  const selectionEpochRef = useRef(0);
  /** V5-WIN-02 r9：最近一次通过三重要素校验后提交的目标快照；写操作只认它。 */
  const confirmedCodeTargetRef = useRef<ConfirmedCodeTarget | null>(null);
  if (codeSourceReadRef.current.generationKey !== attentionGeneration) {
    selectionEpochRef.current += 1;
    confirmedCodeTargetRef.current = null;
    localDispatchReadyRef.current = false;
    legacyClaimTokenRef.current += 1;
    legacyClaimInFlightRef.current = false;
    legacyClaimRequestRef.current = null;
    codeSourceReadRef.current = createSourceReadScope(attentionGeneration);
  }
  /**
   * V5-WIN-02 r11（M3-ENG-09）：同步撤销已确认目标与写入许可（保留展示用 codeStatus/projects/历史列表）。
   * ref、UI 许可状态与目标修订号在同一同步块发布，供写门禁、接管确认与空闲自动排空立即读到不可写事实。
   */
  const revokeConfirmedCodeTarget = useCallback(() => {
    confirmedCodeTargetRef.current = null;
    localDispatchReadyRef.current = false;
    setLocalDispatchReady(false);
    setRemoteDispatchReady(false);
    bumpCodeTargetRevision();
  }, [bumpCodeTargetRevision]);
  const activeQueueIdentity = useMemo<QueueRequestIdentity | null>(() => {
    if (!isOwnerRole || !userId || !user?.role || !loginInstanceId || !attentionContext) return null;
    if (attentionContext.apiBase !== apiBaseUrl || (attentionContext.serviceGeneration ?? 0) !== authServiceGeneration) {
      return null;
    }
    return freezeQueueRequestIdentity({
      apiBase: apiBaseUrl,
      serviceGeneration: authServiceGeneration,
      loginInstanceId,
      userId,
      role: user.role,
      ...(attentionContext.sid ? { sid: attentionContext.sid } : {}),
      ...(attentionContext.dataEpoch ? { dataEpoch: attentionContext.dataEpoch } : {}),
    });
  }, [
    isOwnerRole,
    userId,
    user?.role,
    loginInstanceId,
    apiBaseUrl,
    authServiceGeneration,
    attentionContext,
  ]);
  const activeQueueIdentityKey = activeQueueIdentity ? getQueueRequestIdentityKey(activeQueueIdentity) : null;
  const acceptedQueueSessionsRef = useRef<{ scopeKey: string | null; origins: Map<string, QueueRequestIdentity> }>({
    scopeKey: activeQueueIdentityKey,
    origins: new Map(),
  });
  if (acceptedQueueSessionsRef.current.scopeKey !== activeQueueIdentityKey) {
    acceptedQueueSessionsRef.current = { scopeKey: activeQueueIdentityKey, origins: new Map() };
  }
  const [acceptedSessionVersion, setAcceptedSessionVersion] = useState(0);
  const captureCurrentQueueIdentity = useCallback((): QueueRequestIdentity | null => {
    if (!activeQueueIdentity) return null;
    const proven = api.captureQueueRequestIdentity();
    if (!proven) return null;
    if (getQueueRequestIdentityKey(proven) !== getQueueRequestIdentityKey(activeQueueIdentity)) return null;
    return proven;
  }, [activeQueueIdentity, api]);
  const recordAcceptedQueueSessions = useCallback(
    (sessionIds: readonly string[], originIdentity: QueueRequestIdentity | null) => {
      if (!originIdentity || !api.isQueueRequestIdentityCurrent(originIdentity)) return;
      if (acceptedQueueSessionsRef.current.scopeKey !== getQueueRequestIdentityKey(originIdentity)) return;
      let added = false;
      for (const id of sessionIds) {
        if (!id || acceptedQueueSessionsRef.current.origins.has(id)) continue;
        acceptedQueueSessionsRef.current.origins.set(id, originIdentity);
        added = true;
      }
      if (added) setAcceptedSessionVersion((version) => version + 1);
    },
    [api]
  );
  const getAcceptedQueueIdentity = useCallback(
    (sessionId: string): QueueRequestIdentity | null => {
      const origin = acceptedQueueSessionsRef.current.origins.get(sessionId);
      if (!origin || !api.isQueueRequestIdentityCurrent(origin)) return null;
      return origin;
    },
    [api]
  );
  const clearAttentionGenerationState = useCallback(() => {
    setCodeApprovals([]);
    setCodeQuestionsBySession({});
    setAttentionTarget(undefined);
    setAttentionSourceGate(null);
    notificationOpenToastRef.current = null;
    // 身份/代际切换：使在途旧刷新、旧接管确认与目标快照全部失效。
    selectionEpochRef.current += 1;
    revokeConfirmedCodeTarget();
    legacyClaimTokenRef.current += 1;
    legacyClaimInFlightRef.current = false;
    legacyClaimRequestRef.current = null;
    setLegacyClaimRequest(null);
    setLegacyClaimBusy(false);
    setLegacyClaimError(null);
    // 保留旧访问引用与壳状态仅用于阻止同一会话在续期/换代后自动重新发起访问；旧访问控制器已随换代中止。
    stagedAttentionVisit.current = null;
  }, [revokeConfirmedCodeTarget]);
  /** 采纳响应/握手携带的新代际；错代旧帧或旧代低权限代直接返回 stale 丢弃。 */
  const observeAttentionContext = useCallback((
    meta: AttentionContextMetadata,
    source: 'connected' | 'response' | 'frame' = 'response',
  ): 'unchanged' | 'changed' | 'stale' => {
    if (!isOwnerRole || !userId) return 'stale';
    const current = attentionContextRef.current;
    if (!current || current.userId !== userId) return 'stale';
    if (current.apiBase !== getApiBaseUrl() || (current.serviceGeneration ?? 0) !== getApiBaseGeneration()) {
      return 'stale';
    }
    let next: AttentionGenerationContext = current;
    let changed = false;
    if (meta.sid && meta.sid !== current.sid) {
      if (current.sid) return 'stale';
      next = { ...next, sid: meta.sid };
      changed = true;
    }
    if (meta.dataEpoch && meta.dataEpoch !== current.dataEpoch) {
      if (current.dataEpoch && source === 'frame') return 'stale';
      next = { ...next, dataEpoch: meta.dataEpoch };
      changed = true;
    }
    if (meta.permissionGeneration && meta.permissionGeneration !== current.permissionGeneration) {
      // 权限代水位只允许单调向前推进：无论 HTTP 响应、握手还是实时帧，迟到旧代一律丢弃不回退。
      if (current.permissionGeneration &&
          adoptPermissionGeneration(current.permissionGeneration, meta.permissionGeneration) !== meta.permissionGeneration) {
        return 'stale';
      }
      next = { ...next, permissionGeneration: meta.permissionGeneration };
      changed = true;
    }
    if (!changed) return 'unchanged';
    attentionContextRef.current = { ...next, bindingKey: current.bindingKey };
    const nextKey = buildAttentionGenerationKey(next);
    if (codeSourceReadRef.current.generationKey !== nextKey) {
      selectionEpochRef.current += 1;
      confirmedCodeTargetRef.current = null;
      codeSourceReadRef.current = createSourceReadScope(nextKey);
    }
    clearAttentionGenerationState();
    setAttentionContextVersion((version) => version + 1);
    return 'changed';
  }, [isOwnerRole, userId, clearAttentionGenerationState]);
  const codeAttention = useCodeAttention({
    api, ownerId: isOwnerRole ? userId : null, authGeneration, open: codeInboxOpen,
    contextKey: attentionGeneration,
    ownershipKey: attentionOwnershipKey,
    attentionContext: {
      sid: attentionContext.sid ?? undefined,
      dataEpoch: attentionContext.dataEpoch ?? undefined,
      permissionGeneration: attentionContext.permissionGeneration ?? undefined,
    },
    // 已证新版身份（sid/dataEpoch/permissionGeneration 任一存在）显式进入新版模式；
    // 仅三者全无的无代历史夹具保留旧兼容上下文，避免迁移未执行的 S6 断言。
    protocolMode: attentionContext.sid || attentionContext.dataEpoch || attentionContext.permissionGeneration
      ? 'new'
      : 'legacy',
    onObserveAttentionContext: observeAttentionContext,
    getClickWatermark: readClickWatermark,
    subscribeWs, subscribeWsState, onDenied: onAttentionDenied, onSessionUnavailable: onAttentionSessionUnavailable,
  });
  // S22 第 31 轮：新版上下文首轮同绑定能力探测未落定前不自动激活默认会话访问。
  // S22 第 32 轮：只有实际探测在途（probing）才等待；未探测（unknown）或探测失败（failed，如 5xx）不再卡等待，
  // 失败由能力只读提示与访问只读告警明确反馈，保留有效凭证和身份检查，不伪造能力通过。
  const attentionCapabilityPending = Boolean(attentionContext.permissionGeneration) &&
    codeAttention.capability.state === 'probing';
  const attentionPreparationRef = useRef(codeAttention.preparation);
  attentionPreparationRef.current = codeAttention.preparation;
  const attentionCapabilityPendingRef = useRef(attentionCapabilityPending);
  attentionCapabilityPendingRef.current = attentionCapabilityPending;
  const enterAttentionVisit = useCallback((sessionId: string, entry?: AttentionRenderedEntry,
    notificationSnapshot?: NotificationAttentionSnapshot | null) => {
    notificationNavigationRef.current = false;
    setAttentionSourceGate(null);
    const visit = codeAttention.beginVisit(sessionId, entry, notificationSnapshot);
    attentionVisitRef.current = visit;
    setAttentionVisit(visit);
    return visit;
  }, [codeAttention.beginVisit]);
  const leaveAttentionVisit = useCallback(() => {
    attentionNavigation.current += 1;
    notificationNavigationRef.current = false;
    notificationOpenToastRef.current = null;
    setAttentionSourceGate(null);
    stagedAttentionVisit.current = null;
    attentionVisitRef.current = null;
    codeAttention.cancelVisit();
    setAttentionVisit(null);
  }, [codeAttention.cancelVisit]);
  const attentionLifecycleRef = useRef({ enterAttentionVisit, leaveAttentionVisit });
  attentionLifecycleRef.current = { enterAttentionVisit, leaveAttentionVisit };
  attentionDeniedRef.current = () => {
    // 权限拒绝后使原事项的在途读取失效，并移除工作台可能显示的主人待办。
    explicitAttentionDeniedRef.current = true;
    // 撤权/显式 403：先同步置旧通知任务与旧点击失效并清表，再中止旧请求，迟到成功响应也写不回映射或发通知。
    notificationLifecycleRef.current.confirmedKey = null;
    invalidateNotificationLifecycle({ clearMappings: true });
    codeSourceReadRef.current.epoch += 1;
    setCodeApprovals([]);
    setCodeQuestionsBySession({});
    setAttentionTarget(undefined);
  };
  // 卸载时只使旧通知任务与旧点击失效并中止请求；本机映射保留，供同一登录下次冷启核验后只消费一次。
  useEffect(() => () => {
    notificationLifecycleRef.current.epoch += 1;
    notificationPendingClickRef.current = null;
    notificationRenderPendingRef.current = null;
    notificationClickControllerRef.current?.abort();
    notificationClickControllerRef.current = null;
    const state = notificationVersionRef.current;
    notificationVersionRef.current = emptyNotificationVersionState();
    state.controller?.abort();
  }, []);
  attentionUnavailableRef.current = (sessionId) => {
    codeSourceReadRef.current.epoch += 1;
    setCodeApprovals((items) => items.filter((item) => item.codeSessionId !== sessionId));
    setCodeQuestionsBySession((items) => ({ ...items, [sessionId]: [] }));
    setAttentionTarget((item) => item?.sessionId === sessionId ? undefined : item);
  };
  useEffect(() => { explicitAttentionDeniedRef.current = false; }, [userId, authGeneration]);
  // 默认及恢复会话在首个可信服务端版本准备后才激活；失败则允许进入并显示未完成提示。
  // S22 第 31 轮：首轮同绑定能力探测在途时先不激活自动访问，待探测落定后锁定的才是点击前已持有有效 intake；
  // 用户显式点击（侧栏/收件箱/通知）走各自同步入口，不在此等待。
  useEffect(() => {
    if (!isOwnerRole || directAttention || codeInboxOpen || !pathname.startsWith('/code') || codeDraftOpen ||
        !activeCodeSession || codeAttention.preparation === 'pending' || attentionCapabilityPending ||
        stagedAttentionVisit.current) return;
    const current = attentionVisitRef.current;
    if (current && current.ownerId === userId && current.sessionId === activeCodeSession.id) return;
    enterAttentionVisit(activeCodeSession.id);
  }, [isOwnerRole, directAttention, codeInboxOpen, pathname, codeDraftOpen, activeCodeSession, codeAttention.preparation,
    attentionCapabilityPending, userId, authGeneration, enterAttentionVisit]);
  const [addWorkspaceOpen, setAddWorkspaceOpen] = useState(false);
  /** 正在查看「升级已接入工作流」预览的项目 ID */
  const [workflowUpgradeProjectId, setWorkflowUpgradeProjectId] = useState<
    string | null
  >(null);
  /** 仅主人可见的异地加密备份失败告警条（普通家人严禁挂载与接收） */
  const [backupFailedAlert, setBackupFailedAlert] = useState<{
    message: string;
    detail?: string;
  } | null>(null);
  // 记录已收尾与最新看到的 streamId，防止 HTTP 201 回执晚于快速 WS chat.done/chat.error 复活「思考中...」气泡
  const settledStreamIdRef = useRef<Record<string, number>>({});
  const latestStreamIdRef = useRef<Record<string, number>>({});
  /** Code 文本流按 itemId 分段的累计状态；offset 校验与 done 后清理 */
  const codeStreamPartsRef = useRef<Record<string, StreamTextState>>({});
  // 按会话递增协作态版本号，丢弃晚到的 GET /collab 过期响应防止覆盖实时 WS 状态
  const collabVersionRef = useRef<Record<string, number>>({});

  useEffect(() => {
    const onPopState = () => {
      const nextPath = window.location.pathname;
      if (!nextPath.startsWith('/code')) attentionLifecycleRef.current.leaveAttentionVisit();
      else if (!/^\/code\/attention\/?$/i.test(nextPath) && activeCodeSessionIdRef.current &&
        attentionPreparationRef.current !== 'pending' && !attentionCapabilityPendingRef.current) {
        attentionLifecycleRef.current.enterAttentionVisit(activeCodeSessionIdRef.current);
      }
      setPathname(nextPath);
      setActiveConvId(conversationIdFromPath(nextPath));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // 深链 /chat/<id> 与首页互相切换时同步选中项；聊天会话选择由 onSelectItem 主动写入 URL
  useEffect(() => {
    const fromPath = conversationIdFromPath(pathname);
    if (fromPath) {
      setActiveConvId(fromPath);
    } else if (pathname === '/') {
      setActiveConvId(null);
    }
  }, [pathname]);

  const navigate = useCallback((nextPath: string) => {
    if (!nextPath.startsWith('/code') && pathnameRef.current.startsWith('/code')) attentionLifecycleRef.current.leaveAttentionVisit();
    setPathname(nextPath);
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
  }, []);

  useEffect(() => {
    const prevId = prevUserIdRef.current;
    prevUserIdRef.current = user?.id ?? null;
    if (!prevId && user && isPathForbiddenForUser(pathname, user)) {
      navigate('/');
    }
  }, [user, pathname, navigate]);

  const refreshLists = useCallback(async () => {
    if (!userId) return;
    try {
      const [bRes, cRes, oRes, aRes] = await Promise.all([
        api.listBots(),
        api.listConversations(),
        api.getConversationOptions().catch(() => null),
        api.listArchivedConversations().catch(() => null),
      ]);
      const nextBots = Array.isArray(bRes?.items) ? bRes.items : [];
      const nextConvs = Array.isArray(cRes?.items) ? cRes.items : [];
      setBots(nextBots);
      setBareModels(
        Array.isArray((oRes as ConversationOptionsResp | null)?.models)
          ? (oRes as ConversationOptionsResp).models
          : []
      );
      setConversations(nextConvs);
      if (aRes && Array.isArray(aRes.items)) {
        setArchivedConversations(aRes.items);
      }
      // 若当前选中的会话被归档或助手改仅主人可见而被过滤，清除选中并退回首页，避免留在失效深链
      const currentActive = activeConvIdRef.current;
      if (currentActive && !nextConvs.some((c) => c.id === currentActive)) {
        setActiveConvId(null);
        if (conversationIdFromPath(pathnameRef.current) === currentActive) {
          navigate('/');
        }
      }
    } catch {
      // 无网络或离线态保持现有列表不崩溃
    }
  }, [api, userId, navigate]);

  /** 统一底部轻提示；id 递增让同文案的新提示也能重新计时；返回提示 id 供通知结果更新跟踪。 */
  const showToast = useCallback(
    (
      title: string,
      detail?: string,
      action?: { label: string; onClick: () => void }
    ) => {
      toastSeqRef.current += 1;
      const id = toastSeqRef.current;
      setToast({
        id,
        title,
        detail,
        actionLabel: action?.label,
        onAction: action?.onClick,
      });
      return id;
    },
    []
  );

  const dismissToast = useCallback(() => setToast(null), []);

  /** S24：通知点击落入安全返回分支——清掉临时目标与原卡并在有权界面提示「通知已失效」，零自动写。 */
  const cancelAttentionVisit = codeAttention.cancelVisit;
  const returnFromNotificationToAuthorized = useCallback((detail: string) => {
    attentionNavigation.current += 1;
    stagedAttentionVisit.current = null;
    notificationRenderPendingRef.current = null;
    notificationOpenToastRef.current = null;
    setAttentionSourceGate(null);
    cancelAttentionVisit();
    setAttentionTarget(undefined);
    showToast('通知已失效', detail);
    navigate(isOwnerRole ? '/code/attention' : '/');
  }, [cancelAttentionVisit, isOwnerRole, navigate, showToast]);

  /** 原事项快照按当前账号、会话和实时变更统一对账；来源直达另查默认页以外的原单。 */
  const refreshCodeSources = useCallback(async (sessionId: string) => {
    if (!userId || !isOwnerRole || explicitAttentionDeniedRef.current || codeViewRef.current.sessionId !== sessionId) return;
    const scope = codeSourceReadRef.current;
    const epoch = ++scope.epoch;
    const viewVersion = codeViewRef.current.version;
    const selected = attentionTargetRef.current?.sessionId === sessionId ? attentionTargetRef.current : undefined;
    const current = () => !explicitAttentionDeniedRef.current && codeSourceReadRef.current === scope && scope.epoch === epoch &&
      attentionContextRef.current !== null && scope.generationKey === buildAttentionGenerationKey(attentionContextRef.current) &&
      codeViewRef.current.version === viewVersion && codeViewRef.current.sessionId === sessionId &&
      (attentionTargetRef.current?.sessionId === sessionId ? attentionTargetRef.current?.id : undefined) === selected?.id;
    if (selected?.sourceId) {
      // 等待原入口复核时不让缓存中的旧目标继续显示为待处理。
      if (selected.kind === 'approval') setCodeApprovals((previous) => previous.filter((item) => item.id !== selected.sourceId));
      if (selected.kind === 'question') setCodeQuestionsBySession((previous) => ({ ...previous,
        [sessionId]: (previous[sessionId] ?? []).filter((item) => item.id !== selected.sourceId) }));
    }
    try {
      let sourceResponses: Readonly<[
        { items: CodeApprovalDto[] },
        { items: CodeQuestionDto[] },
        { items: CodeApprovalDto[] },
        { items: CodeQuestionDto[] },
      ]> | undefined;
      // 真实响应缺少 cardClass 时只允许一次重取，避免把缺字段响应默认为活动卡。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const next = await Promise.all([
          api.listCodeApprovals({ sessionId }),
          // 未传 status 才能同时展示已决历史和仍待处理的历史 pending。
          api.listCodeQuestions(sessionId),
          selected?.kind === 'approval' && selected.sourceId
            ? api.listCodeApprovals({ sessionId, sourceId: selected.sourceId })
            : Promise.resolve({ items: [] as CodeApprovalDto[] }),
          selected?.kind === 'question' && selected.sourceId
            ? api.listCodeQuestions(sessionId, undefined, selected.sourceId)
            : Promise.resolve({ items: [] as CodeQuestionDto[] }),
        ] as const);
        const allItems: Array<{ cardClass?: string }> = [
          ...next[0].items,
          ...next[1].items,
          ...next[2].items,
          ...next[3].items,
        ];
        if (allItems.every(hasSourceCardClass)) {
          sourceResponses = next;
          break;
        }
        if (attempt === 1) throw new MissingSourceCardClassError();
      }
      if (!sourceResponses) throw new MissingSourceCardClassError();
      const [approvals, questions, exactApproval, exactQuestion] = sourceResponses;
      if (!current()) return;
      let nextApprovals = (Array.isArray(approvals.items) ? approvals.items : []).filter((item) => item.codeSessionId === sessionId &&
        !isLocallySettledActivePending(item, scope.settledApprovals));
      let nextQuestions = (Array.isArray(questions.items) ? questions.items : []).filter((item) => item.codeSessionId === sessionId &&
        !isLocallySettledActivePending(item, scope.settledQuestions));
      if (selected?.sourceId && selected.kind === 'approval') {
        nextApprovals = nextApprovals.filter((item) => item.id !== selected.sourceId);
        nextApprovals.push(...exactApproval.items.filter((item) => item.id === selected.sourceId && item.codeSessionId === sessionId &&
          !isLocallySettledActivePending(item, scope.settledApprovals)));
      }
      if (selected?.sourceId && selected.kind === 'question') {
        nextQuestions = nextQuestions.filter((item) => item.id !== selected.sourceId);
        nextQuestions.push(...exactQuestion.items.filter((item) => item.id === selected.sourceId && item.codeSessionId === sessionId &&
          !isLocallySettledActivePending(item, scope.settledQuestions)));
      }
      setCodeApprovals((previous) => current() ? [...previous.filter((item) => item.codeSessionId !== sessionId), ...nextApprovals] : previous);
      setCodeQuestionsBySession((previous) => current() ? { ...previous, [sessionId]: nextQuestions } : previous);
      const pendingRender = notificationRenderPendingRef.current;
      const pendingMatchesSelected = Boolean(pendingRender && selected?.sourceId === pendingRender.targetId &&
        selected.kind === pendingRender.kind && sessionId === pendingRender.sessionId);
      const exactStillActive = Boolean(selected?.sourceId && (
        selected.kind === 'approval'
          ? nextApprovals.some((item) => item.id === selected.sourceId && item.cardClass === 'active')
          : nextQuestions.some((item) => item.id === selected.sourceId && item.cardClass === 'active')
      ));
      if (pendingMatchesSelected && exactStillActive) {
        // S22 第 31 轮：工作台第二次查询已核实活动原卡，放行通知直达的自动标读门槛。
        setAttentionSourceGate((previous) => previous && pendingRender &&
          previous.targetId === pendingRender.targetId && previous.sessionId === pendingRender.sessionId &&
          previous.kind === pendingRender.kind
          ? (previous.status === 'confirmed' ? previous : { ...previous, status: 'confirmed' })
          : previous);
      }
      if (pendingMatchesSelected && !exactStillActive) {
        // 通知点击的精确原卡在二次核对时已为空、归档或失活：退回待处理列表并提示失效，绝不留在 /code 误报成功。
        returnFromNotificationToAuthorized('原事项已失效或无法访问，已返回待处理列表。');
        return;
      }
      // 非通知直达路径保持原有口径：原事项仍在列表（含只读历史卡）即不提示“已处理或无法访问”。
      const exactPresent = Boolean(selected?.sourceId && (
        selected.kind === 'approval'
          ? nextApprovals.some((item) => item.id === selected.sourceId)
          : nextQuestions.some((item) => item.id === selected.sourceId)
      ));
      if (selected?.sourceId && !exactPresent) {
        showToast('原事项已处理或无法访问', '请刷新收件箱后查看当前状态。');
      }
    } catch (error) {
      if (!current()) return;
      setCodeApprovals((previous) => current() ? previous.filter((item) => item.codeSessionId !== sessionId) : previous);
      setCodeQuestionsBySession((previous) => current() ? { ...previous, [sessionId]: [] } : previous);
      const pendingRender = notificationRenderPendingRef.current;
      if (pendingRender && pendingRender.sessionId === sessionId && selected?.sourceId === pendingRender.targetId) {
        returnFromNotificationToAuthorized('原事项暂时无法确认，已返回待处理列表。');
        return;
      }
      if (error instanceof MissingSourceCardClassError) {
        showToast('原事项状态暂不可用', '已暂停操作并重新读取，请稍后重试。');
      } else if (error instanceof ApiClientError && (error.status === 403 || error.status === 404)) {
        showToast('当前会话不可访问', '请刷新收件箱后查看当前状态。');
      } else {
        showToast('暂时无法读取原事项', '请稍后重新进入会话或刷新收件箱重试。');
      }
    }
  }, [api, userId, isOwnerRole, showToast, returnFromNotificationToAuthorized]);

  useEffect(() => {
    if (!codeAttention.denied) return;
    codeSourceReadRef.current.epoch += 1;
    setCodeApprovals([]);
    setCodeQuestionsBySession({});
    setAttentionTarget(undefined);
  }, [codeAttention.denied]);

  const handleCopyConversationId = useCallback(
    async (id: string) => {
      try {
        await navigator.clipboard.writeText(id);
        showToast('已复制会话 ID', id);
      } catch {
        // 部分桌面壳/非安全上下文没有 clipboard API，退回隐藏文本框复制
        try {
          const area = document.createElement('textarea');
          area.value = id;
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          document.execCommand('copy');
          area.remove();
          showToast('已复制会话 ID', id);
        } catch {
          showToast('复制失败', '请检查浏览器剪贴板权限');
        }
      }
    },
    [showToast]
  );

  const handleRequestRename = useCallback(
    (id: string) => {
      const target = conversations.find((item) => item.id === id);
      if (!target) return;
      setRenameError(null);
      setRenameSaving(false);
      setRenameTarget(target);
    },
    [conversations]
  );

  const handlePinConversation = useCallback(
    async (id: string, pinned: boolean) => {
      const target = conversations.find((item) => item.id === id);
      if (!target) return;
      const previousPinnedAt = target.pinnedAt ?? null;
      const optimisticPinnedAt = pinned ? new Date().toISOString() : null;

      // 先本地生效，网络失败再回滚，避免点一下等半秒
      setConversations((prev) =>
        sortConversations(
          prev.map((item) =>
            item.id === id
              ? { ...item, pinnedAt: optimisticPinnedAt }
              : item
          )
        )
      );
      try {
        const result = await api.pinConversation(id, pinned);
        setConversations((prev) =>
          sortConversations(
            prev.map((item) =>
              item.id === id
                ? { ...item, pinnedAt: result.pinnedAt }
                : item
            )
          )
        );
        showToast(pinned ? '已置顶' : '已取消置顶', target.title);
      } catch (err) {
        setConversations((prev) =>
          sortConversations(
            prev.map((item) =>
              item.id === id
                ? { ...item, pinnedAt: previousPinnedAt }
                : item
            )
          )
        );
        showToast(
          '置顶失败',
          err instanceof ApiClientError ? err.userMessage : '请稍后重试'
        );
      }
    },
    [api, conversations, showToast]
  );

  const refreshArchived = useCallback(async () => {
    try {
      const result = await api.listArchivedConversations();
      setArchivedConversations(
        Array.isArray(result?.items) ? result.items : []
      );
    } catch {
      // 网络瞬断时保留现有已归档列表，不把抽屉清空
    }
  }, [api]);

  const restoreArchivedConversation = useCallback(
    async (
      id: string,
      fallbackPinnedAt: string | null = null,
      openAfterRestore = true
    ) => {
      try {
        const restored = await api.restoreConversation(id);
        const next: ConversationDto = {
          ...restored,
          archivedAt: null,
          pinnedAt:
            restored.pinnedAt === undefined
              ? fallbackPinnedAt
              : restored.pinnedAt,
        };
        setArchivedConversations((prev) =>
          prev.filter((item) => item.id !== id)
        );
        setConversations((prev) =>
          sortConversations([
            ...prev.filter((item) => item.id !== id),
            next,
          ])
        );
        if (openAfterRestore) {
          setArchivedOpen(false);
          setActiveConvId(id);
          navigate(`/chat/${id}`);
        }
        showToast(`已恢复「${restored.title}」`, '归档期间的消息和任务都还在');
      } catch (err) {
        showToast(
          '恢复失败',
          err instanceof ApiClientError ? err.userMessage : '请稍后重试'
        );
      }
    },
    [api, navigate, showToast]
  );

  const handleRestoreArchived = useCallback(
    (id: string) => {
      if (archivedBusyId) return;
      const item = archivedConversations.find(
        (conversation) => conversation.id === id
      );
      setArchivedBusyId(id);
      void restoreArchivedConversation(
        id,
        item?.pinnedAt ?? null
      ).finally(() => setArchivedBusyId(null));
    },
    [
      archivedBusyId,
      archivedConversations,
      restoreArchivedConversation,
    ]
  );

  const handleArchiveConversation = useCallback(
    async (id: string, options?: { silentError?: boolean }) => {
      const target = conversations.find((item) => item.id === id);
      if (!target) return;
      try {
        await api.archiveConversation(id);
        setConversations((prev) => prev.filter((item) => item.id !== id));
        setArchivedConversations((prev) => [
          { ...target, archivedAt: new Date().toISOString() },
          ...prev.filter((item) => item.id !== id),
        ]);
        if (activeConvIdRef.current === id) {
          setActiveConvId(null);
          if (conversationIdFromPath(window.location.pathname) === id) {
            navigate('/');
          }
        }
        showToast(
          `已归档「${target.title}」`,
          '聊天记录和定时任务都还在，可在「已归档」恢复',
          {
            label: '撤销',
            // 用归档前的置顶状态兜底，避免 undo 时读到旧闭包里的已归档列表
            onClick: () =>
              void restoreArchivedConversation(
                id,
                target.pinnedAt ?? null,
                // 撤销只把会话放回列表，不把用户从当前会话拽走
                false
              ),
          }
        );
      } catch (err) {
        // 聊天页自己有内联错误条，侧栏才用 toast，避免重复提示
        if (!options?.silentError) {
          showToast(
            '归档失败',
            err instanceof ApiClientError ? err.userMessage : '请稍后重试'
          );
        }
        throw err;
      }
    },
    [
      api,
      conversations,
      navigate,
      restoreArchivedConversation,
      showToast,
    ]
  );

  const handleRequestDelete = useCallback(
    (id: string) => {
      const target =
        conversations.find((item) => item.id === id) ??
        archivedConversations.find((item) => item.id === id);
      if (!target) return;
      if (target.kind === 'group' && !isOwnerRole) {
        showToast('没有权限', '只有主人可以永久删除群聊');
        return;
      }
      setDeleteError(null);
      setDeleteSaving(false);
      setDeleteTarget(target);
    },
    [archivedConversations, conversations, isOwnerRole, showToast]
  );

  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleteSaving(true);
    setDeleteError(null);
    try {
      await api.purgeConversation(deleteTarget.id);
      setConversations((prev) =>
        prev.filter((item) => item.id !== deleteTarget.id)
      );
      setArchivedConversations((prev) =>
        prev.filter((item) => item.id !== deleteTarget.id)
      );
      if (activeConvIdRef.current === deleteTarget.id) {
        setActiveConvId(null);
        if (
          conversationIdFromPath(window.location.pathname) === deleteTarget.id
        ) {
          navigate('/');
        }
      }
      setArchivedOpen(false);
      setDeleteTarget(null);
      showToast(
        `已永久删除「${deleteTarget.title}」`,
        '聊天记录和定时任务已清除'
      );
    } catch (err) {
      setDeleteError(
        err instanceof ApiClientError ? err.userMessage : '删除失败，请重试'
      );
    } finally {
      setDeleteSaving(false);
    }
  }, [api, deleteTarget, navigate, showToast]);

  const handleOpenArchived = useCallback(() => {
    setArchivedOpen(true);
    void refreshArchived();
  }, [refreshArchived]);

  const handleRenameSave = useCallback(
    async (title: string) => {
      if (!renameTarget) return;
      setRenameSaving(true);
      setRenameError(null);
      try {
        const updated = await api.renameConversation(renameTarget.id, {
          title,
        });
        setConversations((prev) =>
          prev.map((item) =>
            item.id === updated.id
              ? mergeConversationDto(item, updated)
              : item
          )
        );
        setRenameTarget(null);
        showToast('已重命名', updated.title);
      } catch (err) {
        setRenameError(
          err instanceof ApiClientError ? err.userMessage : '重命名失败，请重试'
        );
      } finally {
        setRenameSaving(false);
      }
    },
    [api, renameTarget, showToast]
  );

  const refreshCodeWorkspace = useCallback(async () => {
    if (!userId || !isOwnerRole || explicitAttentionDeniedRef.current) return;
    const scope = codeSourceReadRef.current;
    const originIdentity = captureCurrentQueueIdentity();
    const originRequestIdentity = api.captureRequestIdentity();
    const request = ++scope.globalRequest;
    const selectionEpoch = selectionEpochRef.current;
    const workerView = desktopWorkerRef.current;
    const localMode = Boolean(workerView.localMode);
    const localInstallId = localMode ? normalizeCodeInstallId(workerView.status?.installId) : null;
    const manualInstallId = manualRemoteInstallIdRef.current;
    const previousSnapshot = confirmedCodeTargetRef.current;
    const previousTargetInstallId =
      previousSnapshot &&
      previousSnapshot.mode === 'remote' &&
      previousSnapshot.scope === scope &&
      previousSnapshot.selectionEpoch === selectionEpoch
        ? normalizeCodeInstallId(previousSnapshot.installId)
        : null;
    const currentGenerationKey = () => {
      const context = attentionContextRef.current;
      return context ? buildAttentionGenerationKey(context) : null;
    };
    /**
     * V5-WIN-02 r11（M3-ENG-09）：刷新统一守卫——来源作用域引用与身份代、请求序号、切机代次、
     * 发起时冻结的 API 身份与队列身份、本地/远程模式及本机安装号全部一致才允许提交状态。
     * 注意：scope.epoch 是只读来源刷新（refreshCodeSources/reconcile/WS 事件）的作废计数，
     * 这些读不会改变目标电脑、执行许可或刷新一代；若在此比较 epoch，任何并发来源刷新都会令
     * 状态刷新被丢弃，导致许可无法恢复。目标/许可失效由作用域引用、generationKey、globalRequest、
     * selectionEpoch、身份与模式/安装号完整覆盖。
     */
    const isCurrent = () => {
      if (codeSourceReadRef.current !== scope) return false;
      if (scope.generationKey !== currentGenerationKey()) return false;
      if (scope.globalRequest !== request) return false;
      if (selectionEpochRef.current !== selectionEpoch) return false;
      if (explicitAttentionDeniedRef.current) return false;
      if (originRequestIdentity) {
        if (!api.isRequestIdentityCurrent(originRequestIdentity)) return false;
      } else if (api.captureRequestIdentity() !== null) {
        return false;
      }
      // 队列身份仅在发起时已冻结才核对仍属当前登录；发起时上下文切换尚未传导到令牌时允许本次状态照常提交，
      // 真正的换号/换代/切机已由作用域引用、generationKey、requestIdentity 与 selectionEpoch 拦截。
      if (originIdentity && !api.isQueueRequestIdentityCurrent(originIdentity)) return false;
      const liveWorker = desktopWorkerRef.current;
      if (Boolean(liveWorker.localMode) !== localMode) return false;
      if (localMode && normalizeCodeInstallId(liveWorker.status?.installId) !== localInstallId) {
        return false;
      }
      return true;
    };
    const revokeCurrentPermit = () => {
      if (!isCurrent()) return;
      revokeConfirmedCodeTarget();
    };

    if (!localMode) setRemoteDevicesLoading(true);

    // 独立状态分支：只有完整确认的状态响应才发布目标与写许可；与旁路列表并行且互不等待。
    const statusBranch = (async () => {
      try {
        const statusPromise: Promise<CodeStatusOutcome> = localMode
          ? localInstallId
            ? api
                .getCodeStatus(localInstallId)
                .then((scoped) => ({
                  source: 'local' as const,
                  status: scoped,
                  selectedInstallId: localInstallId,
                  dispatchReady: Boolean(desktopWorkerRef.current.localOnline),
                  onlineDeviceCount: 0,
                }))
                .catch((error: unknown) => {
                  revokeCurrentPermit();
                  throw error;
                })
            : Promise.resolve({
                source: 'local' as const,
                status: null,
                selectedInstallId: null,
                dispatchReady: false,
                onlineDeviceCount: 0,
              })
          : resolveRemoteCodeStatus({
              api,
              manualInstallId,
              describeDevicesError: describeWorkerDeviceListError,
              isCurrent,
              previousTargetInstallId,
              onPermitUnavailable: revokeCurrentPermit,
            });
        const statusOutcome = await statusPromise;
        if (!isCurrent()) return;
        // 同一同步块发布来源 ref、UI 状态、设备/目标快照与写许可；任何同步 throw 都由本轮 catch 撤销许可。
        const nextSource = statusOutcome.source;
        const nextProjectIds = (statusOutcome.status?.projects ?? []).map((project) => project.id);
        codeStatusSourceRef.current = nextSource;
        setCodeStatusSource(nextSource);
        if (statusOutcome.status) setCodeStatus(statusOutcome.status);
        if (localMode) {
          const localReady = statusOutcome.dispatchReady === true && Boolean(localInstallId);
          setRemoteDevices(null);
          setRemoteDevicesError(null);
          setSelectedRemoteInstallId(null);
          setOnlineDeviceCount(0);
          setRemoteDispatchReady(false);
          localDispatchReadyRef.current = localReady;
          setLocalDispatchReady(localReady);
          confirmedCodeTargetRef.current = {
            mode: 'local',
            installId: localInstallId,
            dispatchReady: localReady,
            selectionEpoch,
            scope,
            projectIds: nextProjectIds,
          };
        } else {
          const nextSelectedInstallId = statusOutcome.selectedInstallId ?? null;
          const nextDispatchReady = statusOutcome.dispatchReady === true;
          setRemoteDevices(statusOutcome.devices ?? null);
          setRemoteDevicesError(statusOutcome.devicesError ?? null);
          setSelectedRemoteInstallId(nextSelectedInstallId);
          setOnlineDeviceCount(statusOutcome.onlineDeviceCount ?? 0);
          localDispatchReadyRef.current = false;
          setLocalDispatchReady(false);
          setRemoteDispatchReady(nextDispatchReady);
          confirmedCodeTargetRef.current = {
            mode: 'remote',
            installId: nextSelectedInstallId,
            dispatchReady: nextDispatchReady,
            selectionEpoch,
            scope,
            projectIds: nextProjectIds,
          };
        }
        bumpCodeTargetRevision();
      } catch (error) {
        if (!isCurrent()) return;
        if (error instanceof CodeStatusRequestStaleError) return;
        // 状态读取失败/抛错：同步撤销已确认目标与渲染许可，保留上一次展示用状态与历史，不清空正文。
        revokeCurrentPermit();
      } finally {
        if (isCurrent()) setRemoteDevicesLoading(false);
      }
    })();

    // 旁路列表独立收敛：任一失败只保留该列表旧结果，绝不跳过或撤销状态分支已提交的许可与目标。
    const sideBranch = (async () => {
      try {
        const [sResult, apvResult, wfResult, bkResult, rulesResult, actResult] =
          await Promise.allSettled([
            (async () => api.listCodeSessions())(),
            (async () => api.listCodeApprovals())(),
            (async () => api.getCodeWorkflows())(),
            (async () => api.listBackupRuns())(),
            (async () => api.listCodePermissionRules())(),
            (async () => api.getCodeAgentActivity())(),
          ] as const);
        if (!isCurrent()) return;
        if (sResult.status === 'fulfilled' && Array.isArray(sResult.value?.items)) {
          const nextSessions = sResult.value.items;
          setCodeSessions((previous) => (isCurrent() ? nextSessions : previous));
          recordAcceptedQueueSessions(nextSessions.map((session) => session.id), originIdentity);
          const previousId = activeCodeSessionIdRef.current;
          const extra = previousId ? codeExtraSessionsRef.current[previousId] : undefined;
          const activeChild = extra?.relationshipToParent === 'subagent' && !extra.archivedAt;
          const nextId = previousId && (nextSessions.some((session) => session.id === previousId) || activeChild)
            ? previousId : nextSessions[0]?.id ?? null;
          if (previousId !== nextId && pathnameRef.current.startsWith('/code') &&
              !/^\/code\/attention\/?$/i.test(pathnameRef.current) && !codeViewRef.current.draftOpen) {
            if (nextId && attentionPreparationRef.current !== 'pending' && !attentionCapabilityPendingRef.current) {
              attentionLifecycleRef.current.enterAttentionVisit(nextId);
            } else if (previousId) attentionLifecycleRef.current.leaveAttentionVisit();
          }
          setActiveCodeSessionId((cur) => {
            if (!isCurrent()) return cur;
            const extra = cur ? codeExtraSessionsRef.current[cur] : undefined;
            const activeChild = extra?.relationshipToParent === 'subagent' && !extra.archivedAt;
            return cur && (nextSessions.some((session) => session.id === cur) || activeChild)
              ? cur
              : nextSessions[0]?.id ?? null;
          });
        }
        if (apvResult.status === 'fulfilled' && Array.isArray(apvResult.value?.items)) {
          const items = apvResult.value.items.filter((item) =>
            !isLocallySettledActivePending(item, scope.settledApprovals));
          setCodeApprovals((previous) => {
            if (!isCurrent()) return previous;
            const active = codeViewRef.current.sessionId;
            // 当前会话由其精确快照维护，全局默认页不能挤掉直达的旧来源。
            return active ? [...previous.filter((item) => item.codeSessionId === active),
              ...items.filter((item) => item.codeSessionId !== active)] : items;
          });
        }
        if (wfResult.status === 'fulfilled') {
          const skills = wfResult.value?.skills;
          if (Array.isArray(skills) && skills.length === 10) {
            setCodeWorkflowSkills((previous) => (isCurrent() ? skills : previous));
          }
        }
        if (rulesResult.status === 'fulfilled') {
          const items = rulesResult.value?.items;
          if (Array.isArray(items)) {
            setCodeRules((previous) => (isCurrent() ? items : previous));
          }
        }
        if (actResult.status === 'fulfilled') {
          const activity = actResult.value?.items?.find((item) => item.state !== 'idle') ?? null;
          setCodeAgentActivity((previous) => (isCurrent() ? activity : previous));
        }
        if (bkResult.status === 'fulfilled' && bkResult.value?.lastFailedRun) {
          const failedRun = bkResult.value.lastFailedRun;
          setBackupFailedAlert((previous) => (isCurrent() ? {
            message:
              '最近一次异地加密备份失败，请前往「中枢设置」排查存储配置（本地数据完好无损）',
            detail: failedRun.errorDetail ?? undefined,
          } : previous));
        }
        setCodeConcurrentBySession((previous) => (isCurrent() ? {} : previous));
      } catch {
        // 旁路列表读取失败只保留旧结果，绝不触碰状态分支已提交的许可/目标。
      }
    })();

    await Promise.all([statusBranch, sideBranch]);
  }, [
    api,
    userId,
    isOwnerRole,
    captureCurrentQueueIdentity,
    recordAcceptedQueueSessions,
    revokeConfirmedCodeTarget,
    bumpCodeTargetRevision,
  ]);

  /**
   * V5-WIN-02 r9：写操作统一门禁与目标绑定。
   * 返回当前已确认快照中的目标 installId；快照过期、许可未确认或离线时返回不可写及等待原因。
   */
  const currentAttentionGenerationKey = useCallback(() => {
    const context = attentionContextRef.current;
    return context ? buildAttentionGenerationKey(context) : null;
  }, []);

  const resolveCodeWriteGate = useCallback((): {
    ok: boolean;
    waitingPermit: boolean;
    targetInstallId: string | null;
  } => {
    const localMode = desktopLocalModeRef.current;
    const snapshot = confirmedCodeTargetRef.current;
    const currentGeneration = currentAttentionGenerationKey();
    const snapshotCurrent =
      snapshot !== null &&
      snapshot.mode === (localMode ? 'local' : 'remote') &&
      snapshot.scope === codeSourceReadRef.current &&
      currentGeneration !== null &&
      snapshot.scope.generationKey === currentGeneration &&
      snapshot.selectionEpoch === selectionEpochRef.current;
    if (localMode) {
      const worker = desktopWorkerRef.current;
      if (!worker.localOnline) {
        return { ok: false, waitingPermit: false, targetInstallId: null };
      }
      const directoryTarget = resolveLocalDirectoryTarget(worker, isTauriDesktop());
      if (directoryTarget.kind === 'blocked') {
        return { ok: false, waitingPermit: false, targetInstallId: null };
      }
      const currentInstallId = normalizeCodeInstallId(worker.status?.installId);
      // V5-WIN-02 r11：本机模式同样只认当前状态分支已完整确认的快照与许可；查询失败或安装号变化即不可写。
      if (
        !snapshotCurrent ||
        snapshot.dispatchReady !== true ||
        !localDispatchReadyRef.current ||
        normalizeCodeInstallId(snapshot.installId) !== currentInstallId
      ) {
        return { ok: false, waitingPermit: true, targetInstallId: null };
      }
      return {
        ok: true,
        waitingPermit: false,
        targetInstallId: directoryTarget.kind === 'ready' ? directoryTarget.installId : currentInstallId,
      };
    }
    if (snapshotCurrent && snapshot.dispatchReady === true) {
      return { ok: true, waitingPermit: false, targetInstallId: snapshot.installId };
    }
    const displayOnline =
      Boolean(effectiveCodeStatusRef.current?.online) || effectiveOnlineRef.current;
    return {
      ok: false,
      // 在线但 canDispatch 非 true/未知，或刚切机等待新目标确认：按等待执行许可处理；离线按离线处理。
      waitingPermit: displayOnline,
      targetInstallId: null,
    };
  }, [currentAttentionGenerationKey]);

  /**
   * V5-WIN-02 r10（M3-SPEC-09）：按会话实际归属核对写门禁。
   * 先过现有写门禁（当前已确认目标在线且可派发），再核对该会话所属项目是否属于同一已确认快照的目标电脑：
   * 不属于（例如当前选中 B 已就绪，但会话是待许可/离线的 A 的历史会话）时只能只读浏览，
   * 发送、重试、入队及其他会话写动作一律同步拦截，绝不借用当前选中电脑的许可。
   */
  const resolveCodeSessionWriteGate = useCallback(
    (sessionId: string | null): CodeSessionWriteGate => {
      const gate = resolveCodeWriteGate();
      if (!gate.ok) return { ...gate, notOnTarget: false };
      const snapshot = confirmedCodeTargetRef.current;
      const localMode = desktopLocalModeRef.current;
      const currentGeneration = currentAttentionGenerationKey();
      const snapshotCurrent =
        snapshot !== null &&
        snapshot.mode === (localMode ? 'local' : 'remote') &&
        snapshot.scope === codeSourceReadRef.current &&
        currentGeneration !== null &&
        snapshot.scope.generationKey === currentGeneration &&
        snapshot.selectionEpoch === selectionEpochRef.current &&
        snapshot.dispatchReady === true;
      if (!snapshotCurrent) {
        return { ok: false, waitingPermit: true, notOnTarget: false, targetInstallId: null };
      }
      if (!sessionId) {
        return { ok: true, waitingPermit: false, notOnTarget: false, targetInstallId: gate.targetInstallId };
      }
      const session =
        codeSessionsRef.current.find((item) => item.id === sessionId) ??
        archivedCodeSessionsRef.current.find((item) => item.id === sessionId) ??
        codeExtraSessionsRef.current[sessionId] ?? null;
      if (!session || !snapshot.projectIds.includes(session.projectId)) {
        return { ok: false, waitingPermit: true, notOnTarget: true, targetInstallId: null };
      }
      return { ok: true, waitingPermit: false, notOnTarget: false, targetInstallId: gate.targetInstallId };
    },
    [currentAttentionGenerationKey, resolveCodeWriteGate]
  );

  /**
   * V5-WIN-02 r11（M3-SPEC-09）：冻结本次写操作的来源与目标指纹。
   * 要求当前已有可派发快照且发起时 API 身份明确；返回 null 表示入口已不可写，调用方应直接中止。
   */
  const captureCodeTargetFingerprint = useCallback((): CodeTargetFingerprint | null => {
    const requestIdentity = api.captureRequestIdentity();
    if (!requestIdentity) return null;
    const snapshot = confirmedCodeTargetRef.current;
    const mode = desktopLocalModeRef.current ? 'local' as const : 'remote' as const;
    if (!snapshot || snapshot.mode !== mode || snapshot.dispatchReady !== true) return null;
    return {
      scope: codeSourceReadRef.current,
      selectionEpoch: selectionEpochRef.current,
      mode,
      installId: normalizeCodeInstallId(snapshot.installId),
      requestIdentity,
      queueIdentity: captureCurrentQueueIdentity(),
    };
  }, [api, captureCurrentQueueIdentity]);

  /**
   * V5-WIN-02 r11（M3-SPEC-09）：核对写操作是否仍在同一来源/目标与许可内。
   * 允许同一目标正常刷新产生新快照（不比较快照对象身份），但拒绝旧作用域/代次、换目标、许可丢失与身份失效。
   */
  const isCodeTargetFingerprintUnchanged = useCallback(
    (fingerprint: CodeTargetFingerprint): boolean => {
      if (codeSourceReadRef.current !== fingerprint.scope) return false;
      if (selectionEpochRef.current !== fingerprint.selectionEpoch) return false;
      if (desktopLocalModeRef.current !== (fingerprint.mode === 'local')) return false;
      if (!fingerprint.requestIdentity || !api.isRequestIdentityCurrent(fingerprint.requestIdentity)) return false;
      const liveQueueIdentity = api.captureQueueRequestIdentity();
      if ((liveQueueIdentity === null) !== (fingerprint.queueIdentity === null)) return false;
      if (
        liveQueueIdentity &&
        fingerprint.queueIdentity &&
        getQueueRequestIdentityKey(liveQueueIdentity) !== getQueueRequestIdentityKey(fingerprint.queueIdentity)
      ) {
        return false;
      }
      const live = confirmedCodeTargetRef.current;
      if (!live || live.scope !== fingerprint.scope || live.selectionEpoch !== fingerprint.selectionEpoch) {
        return false;
      }
      if (live.mode !== fingerprint.mode || live.dispatchReady !== true) return false;
      return normalizeCodeInstallId(live.installId) === fingerprint.installId;
    },
    [api]
  );

  /**
   * V5-WIN-02 r10（M3-ENG-09/M3-SPEC-09）：复核接管确认的目标是否仍有效。
   * 同时核对：打开确认时的身份作用域/切机代次、目标模式、当前已确认快照的 installId 是否等于弹窗目标、
   * 该目标是否仍可派发（桌面本地模式为 localOnline === true）。任一不满足即判定旧确认失效。
   */
  const evaluateLegacyClaimTarget = useCallback(
    (
      request: LegacyClaimRequest,
      scope: SourceReadScope = codeSourceReadRef.current,
      selectionEpoch: number = selectionEpochRef.current
    ): LegacyClaimTargetCheck => {
      if (request.scope !== scope || request.selectionEpoch !== selectionEpoch) {
        return { ok: false, reason: 'changed' };
      }
      const localMode = desktopLocalModeRef.current;
      if (localMode !== (request.mode === 'local')) return { ok: false, reason: 'changed' };
      const targetInstallId = normalizeCodeInstallId(request.installId);
      if (!targetInstallId) return { ok: false, reason: 'changed' };
      const snapshot = confirmedCodeTargetRef.current;
      const currentGeneration = currentAttentionGenerationKey();
      const snapshotCurrent =
        snapshot !== null &&
        currentGeneration !== null &&
        snapshot.scope === scope &&
        snapshot.scope.generationKey === currentGeneration &&
        snapshot.selectionEpoch === selectionEpoch;
      if (localMode) {
        const worker = desktopWorkerRef.current;
        if (!worker.localOnline) return { ok: false, reason: 'offline' };
        const liveTarget = resolveLocalDirectoryTarget(worker, isTauriDesktop());
        if (
          liveTarget.kind !== 'ready' ||
          normalizeCodeInstallId(liveTarget.installId) !== targetInstallId
        ) {
          return { ok: false, reason: 'changed' };
        }
        if (
          !snapshotCurrent ||
          snapshot.mode !== 'local' ||
          snapshot.dispatchReady !== true ||
          !localDispatchReadyRef.current ||
          normalizeCodeInstallId(snapshot.installId) !== targetInstallId
        ) {
          return { ok: false, reason: 'changed' };
        }
        return { ok: true };
      }
      // 远程模式：必须与当前已确认快照逐项一致，且该快照处于可派发状态；切到 B 或许可变为待确认/未知都不再放行 A。
      if (
        snapshotCurrent &&
        snapshot.mode === 'remote' &&
        snapshot.dispatchReady === true &&
        normalizeCodeInstallId(snapshot.installId) === targetInstallId
      ) {
        return { ok: true };
      }
      return { ok: false, reason: 'permit' };
    },
    [currentAttentionGenerationKey]
  );

  /** S5：进入新会话草稿页；没有工作区时先引导添加 */
  const handleNewCodeSession = useCallback(
    (projectId?: string, agentId?: CodeAgentId) => {
      if (!isOwnerRole) return;
      // V5-WIN-02 r9：远程仅在线但执行许可未确认/未知时不得解锁新建会话，明确提示等待。
      if (!effectiveDispatchReady) {
        if (effectiveOnline && !desktopLocalMode) {
          showToast(
            workerPermitPendingGateTitle(workerSurface),
            workerPermitPendingGateDetail(workerSurface)
          );
        } else {
          showToast(workerOfflineGateTitle(workerSurface), workerOfflineGateDetail(workerSurface));
        }
        return;
      }
      const projects = effectiveCodeStatus?.projects ?? [];
      if (projects.length === 0) {
        const directoryTarget = resolveCurrentDirectoryTarget();
        if (directoryTarget.kind === 'blocked') {
          showToast('本机待确认或离线', directoryTarget.message);
          return;
        }
        setAddWorkspaceOpen(true);
        showToast('请先添加工作区', '授权一个本地项目目录后即可新建 Code 会话');
        return;
      }
      leaveAttentionVisit();
      setCodeDraftProjectId(
        projectId && projects.some((project) => project.id === projectId)
          ? projectId
          : null
      );
      setCodeDraftAgentId(agentId ?? null);
      setCodeDraftRuntimeKind(null);
      setCodeDraftInitialContent('');
      setCodeDraftOpen(true);
      navigate('/code');
    },
    [
      effectiveCodeStatus,
      effectiveDispatchReady,
      effectiveOnline,
      desktopLocalMode,
      isOwnerRole,
      navigate,
      showToast,
      leaveAttentionVisit,
      resolveCurrentDirectoryTarget,
      workerSurface,
    ]
  );

  const handleSelectCodeSession = useCallback(
    (sessionId: string) => {
      attentionNavigation.current += 1;
      stagedAttentionVisit.current = null;
      enterAttentionVisit(sessionId);
      setAttentionTarget(undefined);
      setCodeDraftOpen(false);
      setActiveCodeSessionId(sessionId);
      navigate('/code');
    },
    [navigate, enterAttentionVisit]
  );

  const refreshArchivedCodeSessions = useCallback(async () => {
    const originIdentity = captureCurrentQueueIdentity();
    const res = await api.listCodeSessions(undefined, true);
    const items = Array.isArray(res.items) ? res.items : [];
    setArchivedCodeSessions(items);
    recordAcceptedQueueSessions(items.map((session) => session.id), originIdentity);
  }, [api, captureCurrentQueueIdentity, recordAcceptedQueueSessions]);

  const handleOpenArchivedCode = useCallback(() => {
    setArchivedCodeOpen(true);
    setArchivedCodeError(null);
    void refreshArchivedCodeSessions().catch((err) => {
      const message =
        err instanceof ApiClientError ? err.userMessage : '请稍后重试';
      setArchivedCodeError(message);
      showToast('读取已归档失败', message);
    });
  }, [refreshArchivedCodeSessions, showToast]);

  const handleArchiveCodeSession = useCallback(
    async (sessionId: string) => {
      try {
        const updated = await api.archiveCodeSession(sessionId);
        setCodeSessions((prev) => prev.filter((item) => item.id !== sessionId));
        setArchivedCodeSessions((prev) => [
          updated,
          ...prev.filter((item) => item.id !== sessionId),
        ]);
        if (activeCodeSessionId === sessionId) {
          leaveAttentionVisit();
          setActiveCodeSessionId(null);
          setCodeDraftOpen(true);
        }
        showToast('已归档会话', '可在「已归档」抽屉恢复或永久删除');
      } catch (err) {
        showToast(
          '归档失败',
          err instanceof ApiClientError ? err.userMessage : '请稍后重试'
        );
      }
    },
    [activeCodeSessionId, api, showToast, leaveAttentionVisit]
  );

  const handleOpenArchivedCodeSession = useCallback(
    (session: CodeSessionDto) => {
      enterAttentionVisit(session.id);
      setArchivedCodeOpen(false);
      setCodeDraftOpen(false);
      setActiveCodeSessionId(session.id);
      navigate('/code');
    },
    [navigate, enterAttentionVisit]
  );

  const handleUnarchiveCodeSession = useCallback(
    async (sessionId: string) => {
      setArchivedCodeBusyId(sessionId);
      try {
        const updated = await api.unarchiveCodeSession(sessionId);
        setArchivedCodeSessions((prev) =>
          prev.filter((item) => item.id !== sessionId)
        );
        setCodeSessions((prev) => [
          updated,
          ...prev.filter((item) => item.id !== sessionId),
        ]);
        showToast('已恢复会话', updated.title);
      } catch (err) {
        showToast(
          '恢复失败',
          err instanceof ApiClientError ? err.userMessage : '请稍后重试'
        );
      } finally {
        setArchivedCodeBusyId(null);
      }
    },
    [api, showToast]
  );

  const handleFallbackToCursorAgent = useCallback(() => {
    const current =
      codeSessions.find((item) => item.id === activeCodeSessionId) ??
      archivedCodeSessions.find((item) => item.id === activeCodeSessionId);
    setCodeDraftProjectId(current?.projectId ?? null);
    setCodeDraftAgentId('cursor');
    setCodeDraftRuntimeKind('acp');
    setCodeDraftInitialContent('');
    leaveAttentionVisit();
    setCodeDraftOpen(true);
    setActiveCodeSessionId(null);
    navigate('/code');
    showToast(
      '已打开 cursor-agent 草稿',
      '新会话走 ACP 通道；不会重放上一轮已执行工具'
    );
  }, [
    activeCodeSessionId,
    archivedCodeSessions,
    codeSessions,
    navigate,
    showToast,
    leaveAttentionVisit,
  ]);

  const handleRequestDeleteCodeSession = useCallback(
    (session: CodeSessionDto) => {
      if (
        session.status === 'running' ||
        session.status === 'waiting_approval'
      ) {
        showToast('请先停止当前任务', '停止后才能归档或删除该会话');
        return;
      }
      if (!session.archivedAt) {
        showToast('请先归档', '永久删除只在「已归档」中提供');
        return;
      }
      setDeleteCodeError(null);
      setDeleteCodeTarget(session);
    },
    [showToast]
  );

  const handleConfirmDeleteCodeSession = useCallback(async () => {
    const target = deleteCodeTarget;
    if (!target) return;
    setDeleteCodeBusy(true);
    setDeleteCodeError(null);
    try {
      await api.deleteCodeSession(target.id);
      setArchivedCodeSessions((prev) =>
        prev.filter((item) => item.id !== target.id)
      );
      setCodeSessions((prev) => prev.filter((item) => item.id !== target.id));
      if (activeCodeSessionId === target.id) {
        leaveAttentionVisit();
        setActiveCodeSessionId(null);
        setCodeDraftOpen(true);
      }
      setDeleteCodeTarget(null);
      showToast('已永久删除会话', 'NBot 记录已清理；助手本机历史未受影响');
    } catch (err) {
      setDeleteCodeError(
        err instanceof ApiClientError ? err.userMessage : '删除失败，请稍后重试'
      );
    } finally {
      setDeleteCodeBusy(false);
    }
  }, [activeCodeSessionId, api, deleteCodeTarget, showToast, leaveAttentionVisit]);

  const handleCopyCodeSessionId = useCallback(
    (sessionId: string) => {
      void handleCopyConversationId(sessionId);
    },
    [handleCopyConversationId]
  );

  /** V5-WIN-02：添加工作区同样依赖目标电脑在线，离线/等待执行许可时按当前模式统一拦截并说明原因 */
  const handleOpenAddWorkspace = useCallback(() => {
    // S11 回修：桌面本机目录入口在未确认/离线/身份不明时禁止打开，并明确提示本机待确认/离线。
    const directoryTarget = resolveCurrentDirectoryTarget();
    if (directoryTarget.kind === 'blocked') {
      showToast('本机待确认或离线', directoryTarget.message);
      return;
    }
    if (!effectiveDispatchReady) {
      if (effectiveOnline && !desktopLocalMode) {
        showToast(
          workerPermitPendingGateTitle(workerSurface),
          workerPermitPendingGateDetail(workerSurface)
        );
      } else {
        showToast(workerOfflineGateTitle(workerSurface), workerOfflineGateDetail(workerSurface));
      }
      return;
    }
    setAddWorkspaceOpen(true);
  }, [effectiveDispatchReady, effectiveOnline, desktopLocalMode, resolveCurrentDirectoryTarget, showToast, workerSurface]);

  const openLegacyClaimRequest = useCallback((request: LegacyClaimRequestInput) => {
    // 新的确认实例：旧实例的在途回调全部作废，避免重入或旧请求污染新弹窗。
    legacyClaimTokenRef.current += 1;
    legacyClaimInFlightRef.current = false;
    // 记录打开确认瞬间的目标模式、身份作用域与切机代次；后续任何一项变化都会让旧确认同步失效。
    const confirmed: LegacyClaimRequest = {
      ...request,
      mode: desktopLocalModeRef.current ? 'local' : 'remote',
      scope: codeSourceReadRef.current,
      selectionEpoch: selectionEpochRef.current,
    };
    legacyClaimRequestRef.current = confirmed;
    setLegacyClaimBusy(false);
    setLegacyClaimError(null);
    setLegacyClaimRequest(confirmed);
  }, []);

  const handleAddWorkspace = useCallback(
    async (body: AuthorizedProjectCreateReq) => {
      // S11 回修：实际提交瞬间再次核验当前本机身份；未确认/离线时抛错中止，绝不退回无选择器请求。
      // V5-WIN-02 r9：提交绑定当前已确认目标快照；快照过期或执行许可未确认时禁止提交。
      const directoryTarget = resolveCurrentDirectoryTarget();
      if (directoryTarget.kind === 'blocked') {
        throw new Error(directoryTarget.message);
      }
      const scope = codeSourceReadRef.current;
      const selectionEpoch = selectionEpochRef.current;
      const originIdentity = captureCurrentQueueIdentity();
      const gate = resolveCodeWriteGate();
      if (!gate.ok) {
        throw new Error(
          gate.waitingPermit
            ? workerPermitPendingGateDetail(workerSurface)
            : workerOfflineGateDetail(workerSurface)
        );
      }
      const fingerprint = captureCodeTargetFingerprint();
      if (!fingerprint) {
        throw new Error(workerPermitPendingGateDetail(workerSurface));
      }
      const targetInstallId =
        directoryTarget.kind === 'ready'
          ? directoryTarget.installId
          : desktopLocalModeRef.current
            ? null
            : gate.targetInstallId;
      const expectedInstallId = normalizeCodeInstallId(targetInstallId);
      const replayGuard = () =>
        isCodeTargetFingerprintUnchanged(fingerprint) &&
        normalizeCodeInstallId(confirmedCodeTargetRef.current?.installId) === expectedInstallId;
      const isOriginCurrent = () =>
        codeSourceReadRef.current === scope &&
        selectionEpochRef.current === selectionEpoch &&
        (originIdentity === null || api.isQueueRequestIdentityCurrent(originIdentity));
      try {
        const created = await api.createAuthorizedProject(
          {
            ...body,
            ...(targetInstallId ? { installId: targetInstallId } : {}),
          },
          { beforeAuthReplay: replayGuard }
        );
        // 身份或切机版本已变化：旧请求不得改界面或替新目标打开草稿。
        if (!isOriginCurrent()) return;
        setAddWorkspaceOpen(false);
        await refreshCodeWorkspace();
        if (!isOriginCurrent()) return;
        // V5-WIN-02 r11（M3-SPEC-09）：自动导航前核对自动选机目标仍为原目标且返回项目确属该目标快照，
        // 绝不把 A 项目带进自动切到的 B 草稿。
        const liveSnapshot = confirmedCodeTargetRef.current;
        const createdOnOriginalTarget =
          isCodeTargetFingerprintUnchanged(fingerprint) &&
          liveSnapshot !== null &&
          normalizeCodeInstallId(liveSnapshot.installId) === expectedInstallId &&
          liveSnapshot.projectIds.includes(created.id);
        if (!createdOnOriginalTarget) {
          showToast('已添加工作区', '当前目标电脑已变化，未自动打开草稿；请切回原电脑后在工作区列表查看');
          return;
        }
        setCodeDraftProjectId(created.id);
        setCodeDraftAgentId(null);
        setCodeDraftRuntimeKind(null);
        setCodeDraftInitialContent('');
        leaveAttentionVisit();
        setCodeDraftOpen(true);
        navigate('/code');
        showToast('已添加工作区', `${created.name} · ${created.absPath}`);
      } catch (err) {
        // 旧命令行遗留同路径工作区：先请主人确认；确认前零接管、零改动，取消不做任何改动。
        const claimProjectId = legacyClaimableProjectId(err);
        if (claimProjectId && targetInstallId) {
          // 身份/切机/目标已变化时不再弹出旧目标的接管确认。
          if (!isOriginCurrent() || !isCodeTargetFingerprintUnchanged(fingerprint)) return;
          setAddWorkspaceOpen(false);
          openLegacyClaimRequest({
            projectId: claimProjectId,
            name: body.name,
            absPath: body.absPath,
            installId: targetInstallId,
            origin: 'add-workspace',
          });
          return;
        }
        throw err;
      }
    },
    [
      api,
      captureCodeTargetFingerprint,
      captureCurrentQueueIdentity,
      isCodeTargetFingerprintUnchanged,
      navigate,
      openLegacyClaimRequest,
      refreshCodeWorkspace,
      resolveCodeWriteGate,
      resolveCurrentDirectoryTarget,
      showToast,
      leaveAttentionVisit,
      workerSurface,
    ]
  );

  /**
   * V5-WIN-02：状态浮层内「选择并授权本地项目目录」入口（浮层已移至左下角头像旁）。
   * V5-WIN-02 r11（M3-SPEC-09）：打开选择器前及返回后核对来源/切机代次/模式/写许可/实际目录安装号，
   * 并与打开前安装号逐项相等；任一变化抛 LocalDirectoryTargetBlockedError，零目录 POST、不开旧 409 接管框。
   */
  const handleAuthorizeLocalDirFromOverlay = useCallback(
    async (target?: { installId?: string }) => {
      const gate = resolveCodeWriteGate();
      if (!gate.ok) {
        throw new LocalDirectoryTargetBlockedError(
          gate.waitingPermit
            ? workerPermitPendingGateDetail(workerSurface)
            : workerOfflineGateDetail(workerSurface)
        );
      }
      const fingerprint = captureCodeTargetFingerprint();
      if (!fingerprint) {
        throw new LocalDirectoryTargetBlockedError(
          '目标电脑或执行许可已变化，请重新确认后再授权本地目录'
        );
      }
      const scope = fingerprint.scope;
      const selectionEpoch = fingerprint.selectionEpoch;
      const mode = fingerprint.mode;
      const localMode = mode === 'local';
      const currentDirectory = resolveLocalDirectoryTarget(
        desktopWorkerRef.current,
        isTauriDesktop()
      );
      if (localMode && currentDirectory.kind !== 'ready') {
        throw new LocalDirectoryTargetBlockedError(
          currentDirectory.kind === 'blocked'
            ? currentDirectory.message
            : '本机待确认：请等待这台电脑完成配对确认后再授权本地目录'
        );
      }
      const expectedInstallId = normalizeCodeInstallId(
        localMode && currentDirectory.kind === 'ready'
          ? currentDirectory.installId
          : fingerprint.installId
      );
      const requestedInstallId = normalizeCodeInstallId(target?.installId);
      if (requestedInstallId !== null && requestedInstallId !== expectedInstallId) {
        throw new LocalDirectoryTargetBlockedError('本机状态已变化，请重新确认后再授权本地目录');
      }
      const verifyLocalTarget = (): ReturnType<typeof resolveLocalDirectoryTarget> => {
        const blocked = (message: string) => ({ kind: 'blocked' as const, message });
        if (codeSourceReadRef.current !== scope || selectionEpochRef.current !== selectionEpoch) {
          return blocked('目标电脑或切换状态已变化，请重新打开目录授权');
        }
        if ((desktopLocalModeRef.current ? 'local' : 'remote') !== mode) {
          return blocked('当前操作模式已变化，请重新打开目录授权');
        }
        const worker = desktopWorkerRef.current;
        const directoryTarget = resolveLocalDirectoryTarget(worker, isTauriDesktop());
        if (directoryTarget.kind === 'blocked') return blocked(directoryTarget.message);
        const liveGate = resolveCodeWriteGate();
        if (!liveGate.ok) {
          return blocked(
            liveGate.waitingPermit
              ? workerPermitPendingGateDetail(workerSurface)
              : workerOfflineGateDetail(workerSurface)
          );
        }
        if (!isCodeTargetFingerprintUnchanged(fingerprint)) {
          return blocked('目标电脑或执行许可已变化，请重新确认后再授权本地目录');
        }
        const liveDirectoryInstallId = localMode
          ? directoryTarget.kind === 'ready'
            ? normalizeCodeInstallId(directoryTarget.installId)
            : null
          : expectedInstallId;
        if (
          normalizeCodeInstallId(confirmedCodeTargetRef.current?.installId) !== expectedInstallId ||
          liveDirectoryInstallId !== expectedInstallId
        ) {
          return blocked('本机状态已变化，请重新确认后再授权本地目录');
        }
        return directoryTarget;
      };
      const isOriginCurrent = () =>
        codeSourceReadRef.current === scope &&
        selectionEpochRef.current === selectionEpoch &&
        isCodeTargetFingerprintUnchanged(fingerprint);
      // 目录 POST 的 401 续期重放同样复用同一目标/许可守卫，且不修改 desktopBridge。
      const replayGuard = () => verifyLocalTarget().kind !== 'blocked';
      const guardedApi = {
        createAuthorizedProject: (body: Parameters<NBotApiClient['createAuthorizedProject']>[0]) =>
          api.createAuthorizedProject(body, { beforeAuthReplay: replayGuard }),
      } as unknown as NBotApiClient;
      const created = await pickAndAuthorizeProject(guardedApi, {
        installId: target?.installId,
        verifyLocalTarget,
        onLegacyClaimable: (info) => {
          if (!isOriginCurrent()) return;
          if (normalizeCodeInstallId(info.installId) !== expectedInstallId) return;
          openLegacyClaimRequest({ ...info, origin: 'popover-authorize' });
        },
      });
      if (!created || !isOriginCurrent()) return;
      await refreshCodeWorkspace();
      if (!isOriginCurrent()) return;
      const live = confirmedCodeTargetRef.current;
      if (
        !live ||
        normalizeCodeInstallId(live.installId) !== expectedInstallId ||
        !live.projectIds.includes(created.id)
      ) {
        showToast('已添加工作区', '当前目标电脑已变化，请切回原电脑后在工作区列表查看');
        return;
      }
      showToast('已添加工作区', `${created.name} · ${created.absPath}`);
    },
    [
      api,
      captureCodeTargetFingerprint,
      isCodeTargetFingerprintUnchanged,
      openLegacyClaimRequest,
      refreshCodeWorkspace,
      resolveCodeWriteGate,
      showToast,
      workerSurface,
    ]
  );

  const handleCancelLegacyClaim = useCallback(() => {
    if (legacyClaimBusy || legacyClaimInFlightRef.current) return;
    legacyClaimTokenRef.current += 1;
    legacyClaimRequestRef.current = null;
    setLegacyClaimRequest(null);
    setLegacyClaimError(null);
  }, [legacyClaimBusy]);

  const handleConfirmLegacyClaim = useCallback(async () => {
    const request = legacyClaimRequestRef.current;
    if (!request || legacyClaimBusy || legacyClaimInFlightRef.current) return;
    const originIdentity = captureCurrentQueueIdentity();
    const scope = codeSourceReadRef.current;
    const selectionEpoch = selectionEpochRef.current;
    // V5-WIN-02 r10（M3-ENG-09/M3-SPEC-09）：发出 /claim 前按同一当前有效快照与写门禁同步复核：
    // confirmedInstallId === dialog.installId、可派发（本机 localOnline === true）、身份作用域与切机代次一致；
    // 任一不满足立即阻断，发出 0 次 /claim 请求。
    if (!evaluateLegacyClaimTarget(request, scope, selectionEpoch).ok) {
      setLegacyClaimError(null);
      showToast('目标电脑状态已变化', LEGACY_CLAIM_TARGET_CHANGED_NOTICE);
      return;
    }
    const fingerprint = captureCodeTargetFingerprint();
    if (!fingerprint) {
      setLegacyClaimError(null);
      showToast('目标电脑状态已变化', LEGACY_CLAIM_TARGET_CHANGED_NOTICE);
      return;
    }
    const expectedInstallId = normalizeCodeInstallId(request.installId);
    // 401 续期重放前再次核对同一确认实例、目标与许可；失效时阻断重放，首次 401 未生效。
    const claimReplayGuard = () =>
      evaluateLegacyClaimTarget(request, scope, selectionEpoch).ok &&
      isCodeTargetFingerprintUnchanged(fingerprint) &&
      normalizeCodeInstallId(confirmedCodeTargetRef.current?.installId) === expectedInstallId;
    const token = ++legacyClaimTokenRef.current;
    legacyClaimInFlightRef.current = true;
    /** 身份作用域 + 确认实例令牌同时仍有效（登出/切服/换号/重入均失效）。 */
    const isOriginCurrent = () =>
      legacyClaimTokenRef.current === token &&
      codeSourceReadRef.current === scope &&
      (originIdentity === null || api.isQueueRequestIdentityCurrent(originIdentity));
    const isSameClaimInstance = () => legacyClaimRequestRef.current === request;
    setLegacyClaimBusy(true);
    setLegacyClaimError(null);
    try {
      const claimed = await api.claimCodeProject(
        request.projectId,
        request.installId,
        { beforeAuthReplay: claimReplayGuard }
      );
      // 第一个 await 之后：身份、作用域或确认实例已变则零写入。
      if (!isOriginCurrent() || !isSameClaimInstance()) return;
      legacyClaimRequestRef.current = null;
      setLegacyClaimRequest(null);
      await refreshCodeWorkspace();
      // 第二个 await 之后：登出/切服/重入同样不得打开草稿、导航或提示。
      if (!isOriginCurrent()) return;
      // 切机版本变化：接管本身已完成，但不得把旧目标工作区挂到新目标的草稿页。
      if (selectionEpochRef.current !== selectionEpoch) return;
      const liveSnapshot = confirmedCodeTargetRef.current;
      const claimedOnOriginalTarget =
        isCodeTargetFingerprintUnchanged(fingerprint) &&
        liveSnapshot !== null &&
        liveSnapshot.mode === request.mode &&
        normalizeCodeInstallId(liveSnapshot.installId) === expectedInstallId &&
        liveSnapshot.projectIds.includes(claimed.id);
      if (request.origin === 'add-workspace') {
        if (!claimedOnOriginalTarget) {
          showToast('已接管旧工作区', '当前目标电脑已变化，未自动打开草稿；请切回原电脑后查看');
          return;
        }
        setCodeDraftProjectId(claimed.id);
        setCodeDraftAgentId(null);
        setCodeDraftRuntimeKind(null);
        setCodeDraftInitialContent('');
        leaveAttentionVisit();
        setCodeDraftOpen(true);
        navigate('/code');
      }
      showToast('已接管旧工作区', `${claimed.name} · 原有历史记录已保留`);
    } catch (err) {
      // catch 也只在原身份与同一确认实例下展示错误，避免旧请求污染已切走的新界面。
      if (!isOriginCurrent() || !isSameClaimInstance()) return;
      setLegacyClaimError(
        err instanceof ApiClientError ? err.userMessage : '接管工作区失败，请稍后重试'
      );
    } finally {
      // finally 仅在仍属同一确认实例令牌时复位 busy；身份切换由统一重置逻辑清理。
      if (legacyClaimTokenRef.current === token) {
        legacyClaimInFlightRef.current = false;
        setLegacyClaimBusy(false);
      }
    }
  }, [
    api,
    captureCodeTargetFingerprint,
    captureCurrentQueueIdentity,
    evaluateLegacyClaimTarget,
    isCodeTargetFingerprintUnchanged,
    legacyClaimBusy,
    leaveAttentionVisit,
    navigate,
    refreshCodeWorkspace,
    showToast,
  ]);

  /**
   * V5-WIN-02 r10（M3-ENG-09/M3-SPEC-09）：接管确认的有效性在每个渲染同步评估（不只靠 effect 延后失效）。
   * 目标许可失效、设备列表未知、自动/手动选机切到另一台电脑或身份/代次变化时，立刻禁用「确认接管」
   * 并在弹窗内给出大白话提示「目标电脑状态已变化，请重新确认后再接管」；取消仍可用，目标恢复后可再次确认。
   */
  const legacyClaimTargetInvalid =
    legacyClaimRequest !== null && !evaluateLegacyClaimTarget(legacyClaimRequest).ok;

  /** V5-WIN-02 远程浮层：切换当前操作的电脑（null 恢复自动选择）；立即推进切机版本并使在途旧刷新作废。 */
  const handleSelectRemoteDevice = useCallback((installId: string | null) => {
    const normalized = installId ? normalizeCodeInstallId(installId) : null;
    selectionEpochRef.current += 1;
    revokeConfirmedCodeTarget();
    manualRemoteInstallIdRef.current = normalized;
    setManualRemoteInstallId(normalized);
    void refreshCodeWorkspaceRef.current();
  }, [revokeConfirmedCodeTarget]);

  const handleRefreshRemoteDevices = useCallback(() => {
    void refreshCodeWorkspaceRef.current();
  }, []);

  const clearProjectDeleteFollowup = useCallback((projectId: string) => {
    setProjectDeleteFollowups((prev) => {
      if (!(projectId in prev)) return prev;
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
  }, []);

  const handleRemoveWorkspace = useCallback(
    async (projectId: string) => {
      const origin = projectDeleteOwnershipRef.current;
      const originEpoch = projectDeleteEpochRef.current;
      const originSession = api.captureRequestIdentity();
      const target = effectiveCodeStatus?.projects.find(
        (project) => project.id === projectId
      );
      if (!origin || !originSession) {
        showToast('取消授权失败', '登录状态已变化，请重新进入会话');
        return;
      }
      if (projectDeleteInflightRef.current.has(projectId)) return;
      projectDeleteInflightRef.current.add(projectId);
      const isOriginCurrent = () =>
        projectDeleteEpochRef.current === originEpoch &&
        getApiBaseUrl() === origin.apiBase &&
        projectDeleteOwnershipRef.current !== null &&
        sameProjectDeleteOwnership(projectDeleteOwnershipRef.current, origin) &&
        api.isRequestIdentityCurrent(originSession);
      try {
        const result = await api.deleteAuthorizedProject(projectId);
        // 迟到响应属于旧账号/旧服务时零写入：不切会话、不改列表、不发提示。
        if (!isOriginCurrent()) return;
        if (
          activeCodeSessionId &&
          codeSessions.some(
            (session) =>
              session.id === activeCodeSessionId &&
              session.projectId === projectId
          )
        ) {
          leaveAttentionVisit();
          setActiveCodeSessionId(null);
          setCodeDraftOpen(true);
        }
        clearProjectDeleteFollowup(projectId);
        if (result.workerCleanupPending) {
          setProjectDeleteFollowups((prev) => ({
            ...prev,
            [projectId]: {
              projectId,
              projectName: target?.name ?? projectId,
              ownership: origin,
              state: 'cleanup_pending',
              error: null,
            },
          }));
        }
        await refreshCodeWorkspace();
        if (!isOriginCurrent()) return;
        showToast(result.workerCleanupPending ? '已撤销授权，等待电脑确认停止和清理' : '已取消授权工作区', target?.name);
      } catch (err) {
        if (!isOriginCurrent()) return;
        if (err instanceof ProjectDeleteUnconfirmedError) {
          setProjectDeleteFollowups((prev) => ({
            ...prev,
            [projectId]: {
              projectId,
              projectName: target?.name ?? projectId,
              ownership: origin,
              state: err.deleted === false ? 'not_deleted' : 'unverified',
              error: err.deleted === false ? null : err.userMessage,
            },
          }));
          showToast('等待确认撤权结果', err.userMessage);
          return;
        }
        showToast(
          err instanceof ApiClientError && err.status === 0 ? '等待确认撤权结果' : '取消授权失败',
          err instanceof ApiClientError ? err.userMessage : '请稍后重试'
        );
      } finally {
        projectDeleteInflightRef.current.delete(projectId);
      }
    },
    [
      activeCodeSessionId,
      api,
      clearProjectDeleteFollowup,
      codeSessions,
      effectiveCodeStatus,
      refreshCodeWorkspace,
      showToast,
      leaveAttentionVisit,
    ]
  );

  const handleRecheckProjectDelete = useCallback(
    async (projectId: string) => {
      const entry = projectDeleteFollowups[projectId];
      if (!entry) return;
      const origin = projectDeleteOwnershipRef.current;
      const originEpoch = projectDeleteEpochRef.current;
      const originSession = api.captureRequestIdentity();
      if (!origin || !originSession || !sameProjectDeleteOwnership(origin, entry.ownership)) {
        clearProjectDeleteFollowup(projectId);
        return;
      }
      const isOriginCurrent = () =>
        projectDeleteEpochRef.current === originEpoch &&
        getApiBaseUrl() === origin.apiBase &&
        projectDeleteOwnershipRef.current !== null &&
        sameProjectDeleteOwnership(projectDeleteOwnershipRef.current, origin) &&
        api.isRequestIdentityCurrent(originSession);
      setProjectDeleteRecheckingId(projectId);
      try {
        const status = await api.getAuthorizedProjectRevocation(projectId);
        if (!isOriginCurrent()) return;
        if (status.deleted) {
          if (status.workerCleanupPending) {
            setProjectDeleteFollowups((prev) => {
              if (!(projectId in prev)) return prev;
              return { ...prev, [projectId]: { ...entry, state: 'cleanup_pending', error: null } };
            });
            await refreshCodeWorkspace();
            if (!isOriginCurrent()) return;
            showToast('已确认取消授权，仍在等待电脑确认停止和清理', entry.projectName);
            return;
          }
          clearProjectDeleteFollowup(projectId);
          await refreshCodeWorkspace();
          if (!isOriginCurrent()) return;
          showToast('已确认取消授权工作区', entry.projectName);
          return;
        }
        setProjectDeleteFollowups((prev) => {
          if (!(projectId in prev)) return prev;
          return { ...prev, [projectId]: { ...entry, state: 'not_deleted', error: null } };
        });
        await refreshCodeWorkspace();
        if (!isOriginCurrent()) return;
        showToast('尚未删除工作区', '项目仍在工作区列表中，可重新删除或稍后再次核对');
      } catch (err) {
        if (!isOriginCurrent()) return;
        const message = err instanceof ApiClientError
          ? err.userMessage
          : '暂时无法确认删除结果，请稍后重新核对';
        setProjectDeleteFollowups((prev) => {
          if (!(projectId in prev)) return prev;
          return { ...prev, [projectId]: { ...entry, state: 'unverified', error: message } };
        });
        showToast('无法确认删除结果', message);
      } finally {
        if (isOriginCurrent()) {
          setProjectDeleteRecheckingId((current) => (current === projectId ? null : current));
        }
      }
    },
    [
      api,
      clearProjectDeleteFollowup,
      projectDeleteFollowups,
      refreshCodeWorkspace,
      showToast,
    ]
  );

  const handleInjectCodeWorkflow = useCallback(
    async (projectId: string) => {
      try {
        const result = await api.injectProjectWorkflow(projectId);
        showToast(
          '工作流已接入项目',
          `新增 ${result.copiedFiles.length} 个文件，跳过 ${result.skippedExistingFiles.length} 个已存在文件`
        );
        await refreshCodeWorkspace();
      } catch (err) {
        showToast(
          '接入工作流失败',
          err instanceof ApiClientError ? err.userMessage : '请稍后重试'
        );
      }
    },
    [api, refreshCodeWorkspace, showToast]
  );

  const handleWorkflowUpgradeApplied = useCallback(
    (report: WorkflowUpgradeReport) => {
      const failed =
        report.counts.failed > 0 ? `、失败 ${report.counts.failed}` : '';
      showToast(
        '工作流升级完成',
        `新增 ${report.counts.add}、更新 ${report.counts.update}${failed}；已修改与无清单文件保持不动`
      );
      void refreshCodeWorkspace();
    },
    [refreshCodeWorkspace, showToast]
  );

  const refreshCodeRules = useCallback(async () => {
    try {
      const res = await api.listCodePermissionRules();
      setCodeRules(Array.isArray(res?.items) ? res.items : []);
    } catch {
      // 网络瞬断时保留现有规则列表
    }
  }, [api]);

  const handleLoadCodeCapabilities = useCallback(
    (agentId: CodeAgentId, refresh = false, cwd?: string) =>
      api.getCodeAgentCapabilities(agentId, refresh, cwd),
    [api]
  );

  /** M9 S6：同 Agent 改模型/强度/权限，或中途切换 Agent 并接续摘要 */
  const handleApplyCodeSettings = useCallback(
    async (params: CodeAgentSettingsParams) => {
      if (!activeCodeSessionId) {
        throw new Error('尚未选择 Code 会话');
      }
      const session = codeSessions.find(
        (item) => item.id === activeCodeSessionId
      );
      if (!session) {
        throw new Error('未找到当前 Code 会话');
      }
      // V5-WIN-02 r10（M3-SPEC-09）：改助手/模型/权限会向会话所属电脑下发，按实际归属与当前目标许可复核。
      const settingsGate = resolveCodeSessionWriteGate(activeCodeSessionId);
      if (!settingsGate.ok) {
        throw new Error(describeCodeWriteBlock(settingsGate, workerSurfaceFromLocal(desktopLocalModeRef.current)).message);
      }
      const originFingerprint = captureCodeTargetFingerprint();
      if (!originFingerprint) {
        throw new Error(workerPermitPendingGateDetail(workerSurfaceFromLocal(desktopLocalModeRef.current)));
      }
      /** 同身份（登录/作用域/凭据来源未变）才应用第一阶段返回；目标/代次变化由下方目标复核拦截。 */
      const isIdentityCurrent = () => {
        if (codeSourceReadRef.current !== originFingerprint.scope) return false;
        if (!originFingerprint.requestIdentity || !api.isRequestIdentityCurrent(originFingerprint.requestIdentity)) return false;
        const liveQueue = api.captureQueueRequestIdentity();
        if ((liveQueue === null) !== (originFingerprint.queueIdentity === null)) return false;
        if (
          liveQueue &&
          originFingerprint.queueIdentity &&
          getQueueRequestIdentityKey(liveQueue) !== getQueueRequestIdentityKey(originFingerprint.queueIdentity)
        ) {
          return false;
        }
        return true;
      };
      const replayGuard = () =>
        isCodeTargetFingerprintUnchanged(originFingerprint) &&
        resolveCodeSessionWriteGate(activeCodeSessionId).ok;

      const applySession = (next: CodeSessionDto) => {
        setCodeSessions((prev) =>
          prev.map((item) => (item.id === next.id ? next : item))
        );
        return next;
      };

      if (params.agentId !== session.agentId) {
        const switched = await api.switchCodeSessionAgent(
          session.id,
          {
            agentId: params.agentId,
            modelId: params.modelId,
            reasoningEffort: params.reasoningEffort,
            modelOptions: params.modelOptions,
          },
          { beforeAuthReplay: replayGuard }
        );
        // 旧身份回包不得写入新页面。
        if (!isIdentityCurrent()) return;
        applySession(switched.session);
        setCodeMessagesBySession((prev) => {
          const list = prev[session.id] ?? [];
          if (list.some((message) => message.id === switched.systemMessage.id)) {
            return prev;
          }
          return { ...prev, [session.id]: [...list, switched.systemMessage] };
        });
        if ((session.permissionMode ?? 'full') !== params.permissionMode) {
          // V5-WIN-02 r11（M3-SPEC-09）：第二阶段紧邻 PATCH 复验原目标与实际会话许可；
          // 失效时明确提示「助手已切换，权限模式未保存」，不报全部成功、也不撤销已完成的切换。
          if (!isCodeTargetFingerprintUnchanged(originFingerprint) ||
              !resolveCodeSessionWriteGate(session.id).ok) {
            showToast('助手已切换，权限模式未保存', '目标电脑或执行许可已变化，请切回原电脑后重新保存权限模式');
            return;
          }
          try {
            const updated = await api.updateCodeSessionSettings(
              session.id,
              { permissionMode: params.permissionMode },
              { beforeAuthReplay: replayGuard }
            );
            if (isIdentityCurrent()) applySession(updated);
          } catch (err) {
            if (
              isAuthReplayBlockedError(err) ||
              !isCodeTargetFingerprintUnchanged(originFingerprint) ||
              !resolveCodeSessionWriteGate(session.id).ok
            ) {
              showToast('助手已切换，权限模式未保存', '目标电脑或执行许可已变化，请切回原电脑后重新保存权限模式');
              return;
            }
            throw err;
          }
        }
        showToast(
          '已切换 Agent',
          `${CODE_AGENT_DISPLAY_NAMES[session.agentId] ?? session.agentId} → ${
            CODE_AGENT_DISPLAY_NAMES[params.agentId] ?? params.agentId
          }，会话摘要已交接`
        );
        return;
      }

      const updateBody: CodeSessionSettingsReq = {
        permissionMode: params.permissionMode,
      };
      if (params.modelId !== undefined) updateBody.modelId = params.modelId;
      if (params.reasoningEffort !== undefined) {
        updateBody.reasoningEffort = params.reasoningEffort;
      }
      if (params.modelOptions !== undefined) {
        updateBody.modelOptions = params.modelOptions;
      }
      const updated = await api.updateCodeSessionSettings(
        session.id,
        updateBody,
        { beforeAuthReplay: replayGuard }
      );
      applySession(updated);
      showToast('已更新会话设置', '模型、档位与权限已保存，后续操作按新设置执行');
    },
    [activeCodeSessionId, api, captureCodeTargetFingerprint, codeSessions, isCodeTargetFingerprintUnchanged, resolveCodeSessionWriteGate, showToast]
  );

  /** 模型/档位点选即生效：只更新模型字段，不弹全局 toast，不关闭弹层 */
  const handleApplyCodeModelSettings = useCallback(
    async (params: CodeAgentSettingsParams) => {
      if (!activeCodeSessionId) {
        throw new Error('尚未选择 Code 会话');
      }
      const session = codeSessions.find(
        (item) => item.id === activeCodeSessionId
      );
      if (!session) {
        throw new Error('未找到当前 Code 会话');
      }
      if (params.agentId !== session.agentId) {
        throw new Error('模型快速更新不处理 Agent 切换');
      }
      const updateBody: CodeSessionSettingsReq = {};
      if (params.modelId !== undefined) updateBody.modelId = params.modelId;
      if (params.reasoningEffort !== undefined) {
        updateBody.reasoningEffort = params.reasoningEffort;
      }
      if (params.modelOptions !== undefined) {
        updateBody.modelOptions = params.modelOptions;
      }
      if (Object.keys(updateBody).length === 0) return;
      // V5-WIN-02 r10（M3-SPEC-09）：点选即生效的模型/档位更新同样是写动作，按会话实际归属与当前目标许可复核。
      const modelGate = resolveCodeSessionWriteGate(activeCodeSessionId);
      if (!modelGate.ok) {
        throw new Error(describeCodeWriteBlock(modelGate, workerSurfaceFromLocal(desktopLocalModeRef.current)).message);
      }
      const fingerprint = captureCodeTargetFingerprint();
      if (!fingerprint) {
        throw new Error(workerPermitPendingGateDetail(workerSurfaceFromLocal(desktopLocalModeRef.current)));
      }
      const updated = await api.updateCodeSessionSettings(
        session.id,
        updateBody,
        {
          beforeAuthReplay: () =>
            isCodeTargetFingerprintUnchanged(fingerprint) &&
            resolveCodeSessionWriteGate(activeCodeSessionId).ok,
        }
      );
      setCodeSessions((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
    },
    [activeCodeSessionId, api, captureCodeTargetFingerprint, codeSessions, isCodeTargetFingerprintUnchanged, resolveCodeSessionWriteGate]
  );

  /** O9：工作流三模式 / 联网三态；保存后下一条消息生效，失败原样抛出由菜单提示 */
  const handleUpdateCodeSessionModes = useCallback(
    async (patch: {
      workflowMode?: import('@nbot/shared').CodeWorkflowMode;
      webSearchMode?: import('@nbot/shared').CodeWebSearchMode;
    }) => {
      if (!activeCodeSessionId) {
        throw new Error('尚未选择 Code 会话');
      }
      // V5-WIN-02 r10（M3-SPEC-09）：会话设置写入属会话写动作，按实际归属与当前目标许可复核。
      const modeGate = resolveCodeSessionWriteGate(activeCodeSessionId);
      if (!modeGate.ok) {
        throw new Error(describeCodeWriteBlock(modeGate, workerSurfaceFromLocal(desktopLocalModeRef.current)).message);
      }
      const fingerprint = captureCodeTargetFingerprint();
      if (!fingerprint) {
        throw new Error(workerPermitPendingGateDetail(workerSurfaceFromLocal(desktopLocalModeRef.current)));
      }
      const updated = await api.updateCodeSessionSettings(
        activeCodeSessionId,
        patch,
        {
          beforeAuthReplay: () =>
            isCodeTargetFingerprintUnchanged(fingerprint) &&
            resolveCodeSessionWriteGate(activeCodeSessionId).ok,
        }
      );
      setCodeSessions((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
    },
    [activeCodeSessionId, api, captureCodeTargetFingerprint, isCodeTargetFingerprintUnchanged, resolveCodeSessionWriteGate]
  );

  /** 选择器内收藏/隐藏：复用账号级模型偏好接口与 revision 乐观锁 */
  const handleSaveCodeModelPreferences = useCallback(
    async (
      agentId: CodeAgentId,
      patch: {
        hiddenModels: string[];
        favoriteModels: string[];
        modelOrder: string[];
      },
      expectedRevision: number
    ) =>
      api.saveCodeModelPreferences(agentId, {
        ...patch,
        expectedRevision,
      }),
    [api]
  );

  /** 旧服务端能力接口没有偏好快照时，按需读取当前账号偏好 */
  const handleLoadCodeModelPreferences = useCallback(
    async (agentId: CodeAgentId) => {
      const result = await api.listCodeModelPreferences();
      return result.items.find((item) => item.agentId === agentId) ?? null;
    },
    [api]
  );

  const handleRevokeCodeRule = useCallback(
    async (ruleId: string) => {
      await api.revokeCodePermissionRule(ruleId);
      setCodeRules((prev) => prev.filter((rule) => rule.id !== ruleId));
      showToast('已撤销权限规则', '下次相同操作会重新询问');
    },
    [api, showToast]
  );

  /** 记录发送时的终态版本，回执迟到时再向服务端核对真实状态。 */
  const recordCodeSendStart = useCallback((sessionId: string, clientMsgId: string) => {
    const versions = codeSendStartVersionsRef.current[sessionId] ?? {};
    versions[clientMsgId] = codeTerminalVersionRef.current[sessionId] ?? 0;
    codeSendStartVersionsRef.current[sessionId] = versions;
  }, []);

  const retireCodeQueueRun = useCallback((sessionId: string, runId: string | null) => {
    if (!runId) return;
    const retired = codeRetiredQueueRunsRef.current[sessionId] ?? new Set<string>();
    retired.add(runId);
    if (retired.size > 100) {
      const oldest = retired.values().next().value;
      if (oldest) retired.delete(oldest);
    }
    codeRetiredQueueRunsRef.current[sessionId] = retired;
  }, []);

  /** 新消息替换当前轮次时，先记录消息归属，避免旧终态抢先关闭新任务。 */
  const beginDirectCodeSend = useCallback((sessionId: string, clientMsgId: string) => {
    const previous = codeAgentQueueRunRef.current[sessionId];
    const previousWasRetired = previous?.runId
      ? Boolean(codeRetiredQueueRunsRef.current[sessionId]?.has(previous.runId))
      : false;
    retireCodeQueueRun(sessionId, previous?.runId ?? null);
    const provisional = { runId: null, clientMsgId, seq: previous?.seq };
    codeAgentQueueRunRef.current[sessionId] = provisional;
    recordCodeSendStart(sessionId, clientMsgId);
    return () => {
      if (codeAgentQueueRunRef.current[sessionId] === provisional) {
        if (previous) codeAgentQueueRunRef.current[sessionId] = previous;
        else delete codeAgentQueueRunRef.current[sessionId];
        if (previous?.runId && !previousWasRetired) {
          codeRetiredQueueRunsRef.current[sessionId]?.delete(previous.runId);
        }
      }
      delete codeSendStartVersionsRef.current[sessionId]?.[clientMsgId];
    };
  }, [recordCodeSendStart, retireCodeQueueRun]);

  /** S3：一次成功的 Code 发送（手动 / 首条 / 排队）统一并入消息与会话状态 */
  const applyCodeSendSuccess = useCallback(
    (
      targetSid: string,
      res: Awaited<ReturnType<NBotApiClient['sendCodeMessage']>>,
      skill: WorkflowSkillId
    ) => {
      // 旧服务端/异常响应可能缺少 message；不要往消息流塞 undefined 污染渲染。
      if (!('message' in res) || !res.message?.id) return;
      const message = res.message;
      setCodeMessagesBySession((prev) => {
        const list = prev[targetSid] ?? [];
        if (list.some((m) => m.id === message.id)) return prev;
        return { ...prev, [targetSid]: [...list, message] };
      });
      const clientMsgId = message.clientMsgId;
      const startVersion = clientMsgId
        ? codeSendStartVersionsRef.current[targetSid]?.[clientMsgId]
        : undefined;
      if (clientMsgId) delete codeSendStartVersionsRef.current[targetSid]?.[clientMsgId];
      const trackedTurn = codeAgentQueueRunRef.current[targetSid];
      if (clientMsgId && codeSettledMessageIdsRef.current[targetSid]?.has(clientMsgId)) {
        // 消息仍需展示，但迟到回执不能复活已经结束的任务。
        return;
      }
      const terminalVersion = codeTerminalVersionRef.current[targetSid] ?? 0;
      const differsFromTracked = Boolean(
        clientMsgId && trackedTurn?.clientMsgId && trackedTurn.clientMsgId !== clientMsgId
      );
      if (differsFromTracked || (startVersion !== undefined && startVersion !== terminalVersion)) {
        // 普通终态可能没有消息 ID；排队自动推进后也可能先收到新回执，再收到新轮次事件。
        void api.getCodeSessionState(targetSid).then((state) => {
          if (
            codeTerminalVersionRef.current[targetSid] !== terminalVersion ||
            codeAgentQueueRunRef.current[targetSid] !== trackedTurn ||
            !state?.session?.status
          ) return;
          setCodeSessions((prev) => prev.map((session) =>
            session.id === targetSid ? { ...session, status: state.session.status } : session
          ));
          setCodeExtraSessions((prev) => {
            const session = prev[targetSid];
            return session
              ? { ...prev, [targetSid]: { ...session, status: state.session.status } }
              : prev;
          });
        }).catch(() => {
          showToast('运行状态暂未同步', '请检查连接后重新打开会话查看状态');
        });
        return;
      }
      setCodeConcurrentBySession((prev) => ({
        ...prev,
        [targetSid]: res.concurrentWarningCount,
      }));
      if (!clientMsgId || trackedTurn?.clientMsgId !== clientMsgId) {
        delete codeStreamPartsRef.current[targetSid];
        setCodeStreamBySession((prev) => ({ ...prev, [targetSid]: '' }));
        setCodeThoughtBySession((prev) => ({ ...prev, [targetSid]: '' }));
      }
      setCodeSessions((prev) =>
        prev.map((s) =>
          s.id === targetSid
            ? { ...s, activeWorkflowSkill: skill, status: 'running' }
            : s
        )
      );
    },
    [api, showToast]
  );

  /** 队列响应可带已落库消息，但不能改变会话运行状态；按消息 ID 去重。 */
  const applyCodeQueuedMessage = useCallback(
    (
      targetSid: string,
      res: Extract<Awaited<ReturnType<NBotApiClient['sendCodeMessage']>>, { queued: true }>
    ) => {
      const message = res.message;
      if (!message?.id) return;
      setCodeMessagesBySession((prev) => {
        const list = prev[targetSid] ?? [];
        if (list.some((existing) => existing.id === message.id)) return prev;
        return { ...prev, [targetSid]: [...list, message] };
      });
    },
    []
  );

  const handleQueueSendError = useCallback(
    (targetSid: string, message: string) => {
      setCodeErrorBySession((prev) => ({
        ...prev,
        [targetSid]: `排队任务发送失败：${message}`,
      }));
      // 队列最终派发也必须重新读取服务端活动资格，不能以前端旧卡自行放行。
      void refreshCodeSources(targetSid);
    },
    [refreshCodeSources]
  );

  const handleQueueSyncError = useCallback((targetSid: string, message: string) => {
    setCodeQueueSyncErrorBySession((prev) => ({ ...prev, [targetSid]: message }));
  }, []);

  const handleQueueSyncSuccess = useCallback((targetSid: string) => {
    setCodeQueueSyncErrorBySession((prev) => ({ ...prev, [targetSid]: null }));
  }, []);

  /** B2-1：刷新父会话子任务列表；失败保留旧缓存 */
  const refreshCodeSubagents = useCallback(
    async (sessionId: string) => {
      try {
        const result = await api.listCodeSubagents(sessionId);
        setCodeSubagentsByParent((prev) => ({
          ...prev,
          [sessionId]: result.items,
        }));
      } catch {
        // 离线/旧服务端：保留旧缓存
      }
    },
    [api]
  );

  /** B2-3：刷新 worktree 状态；失败保留旧缓存 */
  const refreshCodeWorktree = useCallback(
    async (sessionId: string) => {
      // 丢弃早于保留、合并或清理操作的慢响应。
      const version = (codeWorktreeVersionRef.current[sessionId] ?? 0) + 1;
      codeWorktreeVersionRef.current[sessionId] = version;
      try {
        const result = await api.getCodeWorktree(sessionId);
        if (codeWorktreeVersionRef.current[sessionId] !== version) return;
        setCodeWorktreeBySession((prev) => ({
          ...prev,
          [sessionId]: result,
        }));
      } catch {
        // 离线/旧服务端：保留旧缓存
      }
    },
    [api]
  );

  /** B2-4：恢复动作后重新拉取消息，展示系统提示/摘要 */
  const refreshCodeMessages = useCallback(
    async (sessionId: string) => {
      const accountVersion = codeAccountRef.current.version;
      try {
        const res = await api.listCodeMessages(sessionId);
        if (codeAccountRef.current.version !== accountVersion) return;
        setCodeMessagesBySession((prev) => ({
          ...prev,
          [sessionId]: Array.isArray(res?.items) ? res.items : [],
        }));
      } catch {
        // 离线/旧服务端：保留旧缓存
      }
    },
    [api]
  );

  /** B2-4：把恢复动作结果写回横幅与会话列表 */
  const applyCodeRecovery = useCallback(
    (dto: CodeRecoveryDto) => {
      const previous = codeRecoverySnapshotRef.current[dto.sessionId];
      // 放弃是该会话的终态；更早的广播或查询不能重新开启恢复。
      if (previous?.status === 'reset_required' && dto.status !== 'reset_required') {
        return;
      }
      const next = dto.status === 'reset_required' && dto.handoffSummary === undefined
        ? { ...dto, handoffSummary: previous?.handoffSummary }
        : dto;
      codeRecoveryVersionRef.current[dto.sessionId] =
        (codeRecoveryVersionRef.current[dto.sessionId] ?? 0) + 1;
      codeRecoverySnapshotRef.current[dto.sessionId] = next;
      setCodeRecoveryBySession((prev) => ({
        ...prev,
        [dto.sessionId]: next,
      }));
      setCodeSessions((prev) =>
        prev.map((session) =>
          session.id === dto.sessionId
            ? {
                ...session,
                recoveryStatus: next.status,
                recoveryError: next.error,
                recoveryCheckedAt: next.checkedAt,
              }
            : session
        )
      );
      setCodeExtraSessions((prev) => {
        const session = prev[dto.sessionId];
        return session
          ? { ...prev, [dto.sessionId]: {
              ...session,
              recoveryStatus: next.status,
              recoveryError: next.error,
              recoveryCheckedAt: next.checkedAt,
            } }
          : prev;
      });
    },
    []
  );

  /** 恢复中/已恢复收到失败或阻断通知时，事件时间不能代表批次先后，需回读状态接口核对。 */
  const shouldVerifyRecoveryUpdate = useCallback(
    (previous: CodeRecoveryDto | undefined, incoming: CodeRecoveryDto) =>
      (previous?.status === 'recovering' || previous?.status === 'recovered') &&
      (incoming.status === 'recovery_failed' ||
        incoming.status === 'recovery_blocked'),
    []
  );

  /** 以当前恢复状态接口核对最新态；并发期间若已有更新或已切账号则放弃旧结果。 */
  const syncCodeRecovery = useCallback(
    async (
      sessionId: string,
      accountVersion: number,
      options?: { notifyOnError?: boolean }
    ): Promise<CodeRecoveryDto | null> => {
      if (codeAccountRef.current.version !== accountVersion) return null;
      const readVersion = (codeRecoveryVersionRef.current[sessionId] ?? 0) + 1;
      codeRecoveryVersionRef.current[sessionId] = readVersion;
      let settled = false;
      const task = (async (): Promise<CodeRecoveryDto | null> => {
        try {
          const current = await api.getCodeRecovery(sessionId);
          if (codeAccountRef.current.version !== accountVersion) return null;
          if (codeRecoveryVersionRef.current[sessionId] === readVersion) {
            if (current) {
              applyCodeRecovery(current);
            }
            return codeRecoverySnapshotRef.current[sessionId] ?? null;
          }
          const newerSync = codeRecoverySyncPromiseRef.current[sessionId];
          if (
            newerSync &&
            newerSync.version === codeRecoveryVersionRef.current[sessionId]
          ) {
            const latest = await newerSync.promise;
            if (codeAccountRef.current.version !== accountVersion) return null;
            if (
              !latest &&
              options?.notifyOnError &&
              codeRecoveryVersionRef.current[sessionId] === newerSync.version
            ) {
              showToast('恢复状态暂未同步', '请稍后查看原会话');
            }
            return latest;
          }
          return codeRecoverySnapshotRef.current[sessionId] ?? null;
        } catch {
          if (codeAccountRef.current.version !== accountVersion) return null;
          const newerSync = codeRecoverySyncPromiseRef.current[sessionId];
          if (
            newerSync &&
            newerSync.version === codeRecoveryVersionRef.current[sessionId]
          ) {
            const latest = await newerSync.promise;
            if (codeAccountRef.current.version !== accountVersion) return null;
            if (
              !latest &&
              options?.notifyOnError &&
              codeRecoveryVersionRef.current[sessionId] === newerSync.version
            ) {
              showToast('恢复状态暂未同步', '请稍后查看原会话');
            }
            return latest;
          }
          if (
            options?.notifyOnError &&
            codeRecoveryVersionRef.current[sessionId] === readVersion
          ) {
            showToast('恢复状态暂未同步', '请稍后查看原会话');
          }
          return null;
        } finally {
          settled = true;
          if (
            codeRecoverySyncPromiseRef.current[sessionId]?.version === readVersion
          ) {
            delete codeRecoverySyncPromiseRef.current[sessionId];
          }
        }
      })();
      if (!settled) {
        codeRecoverySyncPromiseRef.current[sessionId] = {
          version: readVersion,
          promise: task,
        };
      }
      return task;
    },
    [api, applyCodeRecovery, showToast]
  );

  /** 动作响应与实时广播交错时，以较新的状态或重新读取结果为准。 */
  const resolveRecoveryAction = useCallback(
    async (dto: CodeRecoveryDto, actionVersion: number, accountVersion: number) => {
      const sid = dto.sessionId;
      if (codeAccountRef.current.version !== accountVersion) return null;
      const latest = codeRecoverySnapshotRef.current[sid];
      if (latest?.status === 'reset_required' && dto.status !== 'reset_required') {
        return latest;
      }
      if (shouldVerifyRecoveryUpdate(latest, dto)) {
        return syncCodeRecovery(sid, accountVersion, { notifyOnError: true });
      }
      if (latest && codeRecoveryVersionRef.current[sid] !== actionVersion) {
        if (latest.status === dto.status) return latest;
        const latestTime = latest.checkedAt ? Date.parse(latest.checkedAt) : NaN;
        const resultTime = dto.checkedAt ? Date.parse(dto.checkedAt) : NaN;
        if (Number.isFinite(latestTime) && Number.isFinite(resultTime)) {
          if (latestTime > resultTime) return latest;
          if (resultTime > latestTime) {
            applyCodeRecovery(dto);
            return codeRecoverySnapshotRef.current[sid];
          }
        }
        // 时间相同或缺失时重读，不猜测哪条消息更新。
        return syncCodeRecovery(sid, accountVersion, { notifyOnError: true });
      }
      applyCodeRecovery(dto);
      return codeRecoverySnapshotRef.current[sid];
    },
    [applyCodeRecovery, shouldVerifyRecoveryUpdate, syncCodeRecovery]
  );

  /**
   * V5-WIN-02 r11（M3-SPEC-09）：队首续发与入队共用同一「固定来源/目标 + 最新许可」守卫。
   * 入口已不可写时返回 null；对账/同步或 401 续期后再次核对同一目标、会话归属与最新许可。
   */
  const captureCodeSessionSendGuard = useCallback(
    (sessionId: string): (() => boolean) | null => {
      if (!resolveCodeSessionWriteGate(sessionId).ok) return null;
      const fingerprint = captureCodeTargetFingerprint();
      if (!fingerprint) return null;
      return () =>
        isCodeTargetFingerprintUnchanged(fingerprint) &&
        resolveCodeSessionWriteGate(sessionId).ok;
    },
    [captureCodeTargetFingerprint, isCodeTargetFingerprintUnchanged, resolveCodeSessionWriteGate]
  );

  // S3：运行中默认排队；当前轮次正常结束后按 FIFO 自动发送队首
  const codeSendQueue = useCodeSendQueue({
    api,
    identity: activeQueueIdentity,
    onSent: applyCodeSendSuccess,
    onQueued: applyCodeQueuedMessage,
    onError: handleQueueSendError,
    onSyncError: handleQueueSyncError,
    onSyncSuccess: handleQueueSyncSuccess,
    initiallyOnline: false,
    captureSendHeadGuard: captureCodeSessionSendGuard,
    captureEnqueueGuard: captureCodeSessionSendGuard,
  });
  const retainServerQueuedCodeSend = codeSendQueue.retainServerQueued;

  // 事件订阅只依赖稳定的 flush 函数与队列快照，避免每次渲染重连 WS
  const {
    flush: flushQueuedCodeSend,
    bySession: codeQueueBySession,
    hydrate: hydrateQueuedCodeSend,
    pauseSync: pauseQueuedCodeSend,
    pauseAllSync: pauseAllQueuedCodeSend,
    resumeSync: resumeQueuedCodeSend,
    applyServerStatus: applyCodeQueueServerStatus,
  } = codeSendQueue;

  const activeContextSessionId = !codeDraftOpen && pathname.startsWith('/code') ? activeCodeSession?.id ?? null : null;
  // 绑定订阅创建时的会话与不可变来源身份；useCodeSessionContext 保持只读，迟到 refresh().then 在此拦截。
  const handleQueueDeliveryChange = useMemo(() => {
    if (!activeContextSessionId || !activeQueueIdentity) return undefined;
    const boundSessionId = activeContextSessionId;
    const boundIdentity = freezeQueueRequestIdentity(activeQueueIdentity);
    return (callbackSessionId: string) => {
      if (callbackSessionId !== boundSessionId) return;
      if (!api.isQueueRequestIdentityCurrent(boundIdentity)) return;
      void hydrateQueuedCodeSend(boundSessionId, boundIdentity);
    };
  }, [activeContextSessionId, activeQueueIdentity, api, hydrateQueuedCodeSend]);

  const activeSessionContext = useCodeSessionContext({
    api, ownerId: isOwnerRole ? userId : null,
    sessionId: activeContextSessionId,
    // 已知工作目录或服务端工作流设置改变时，先收起旧数据，随后以 Hub 的 scopeKey 对账。
    workdirAndSettings: JSON.stringify([
      activeCodeSession?.projectId, activeCodeSession?.projectAbsPath, activeCodeSession?.agentId,
      activeWorktree ? [activeWorktree.path, activeWorktree.status] : [activeCodeSession?.worktreePath ?? null, activeCodeSession?.worktreeStatus ?? 'none'],
      activeCodeSession?.workflowMode, activeCodeSession?.activeWorkflowSkill,
    ]),
    onQueueDeliveryChange: handleQueueDeliveryChange, subscribeWs, subscribeWsState,
  });

  /** 持久队列确认后消费一次排除，失败或不确定时由队列保留输入与原幂等标识。 */
  const enqueueContextTask = (sessionId: string, input: {
    content: string; clientMsgId: string; attachments?: CodeAttachmentMetaDto[]; workflowSkill: WorkflowSkillId;
  }, onAccepted?: () => void) => {
    // V5-WIN-02 r10（M3-SPEC-09）：入队同样先过当前目标写门禁，并核对该会话所属项目在当前目标电脑名下。
    const writeGate = resolveCodeSessionWriteGate(sessionId);
    if (!writeGate.ok) {
      throw new Error(describeCodeWriteBlock(writeGate, workerSurface).message);
    }
    const originIdentity = captureCurrentQueueIdentity();
    if (!originIdentity) {
      throw new ApiClientError(401, {
        code: 'UNAUTHORIZED',
        message: 'Queue identity unavailable',
        userMessage: '登录状态已变化，请重新进入会话后再提交',
      });
    }
    const submission = activeSessionContext.prepareSubmission(sessionId, {
      workflowSkill: input.workflowSkill, workflowMode: activeCodeSession?.workflowMode,
    });
    recordCodeSendStart(sessionId, input.clientMsgId);
    codeSendQueue.enqueue(sessionId, { ...input, contextExclusion: submission.contextExclusion }, originIdentity, {
      accepted: (delivery) => { submission.accepted(delivery, true); onAccepted?.(); },
      rejected: submission.rejected,
    });
  };

  // O10：切换会话时从 Hub 恢复该会话的持久队列；失败不影响本地使用。
  useEffect(() => {
    if (activeCodeSessionId && activeQueueIdentityKey) {
      const sessionIdentity = getAcceptedQueueIdentity(activeCodeSessionId);
      if (!sessionIdentity) return;
      pauseQueuedCodeSend(activeCodeSessionId, sessionIdentity);
      void hydrateQueuedCodeSend(activeCodeSessionId, sessionIdentity);
    }
  }, [activeCodeSessionId, activeQueueIdentityKey, acceptedSessionVersion, getAcceptedQueueIdentity, hydrateQueuedCodeSend, pauseQueuedCodeSend]);

  // B2-1：切换会话时恢复子任务面板
  useEffect(() => {
    if (activeCodeSessionId) {
      void refreshCodeSubagents(activeCodeSessionId);
    }
  }, [activeCodeSessionId, refreshCodeSubagents]);

  // B2-3：切换会话时恢复 worktree 面板
  useEffect(() => {
    if (activeCodeSessionId) {
      void refreshCodeWorktree(activeCodeSessionId);
    }
  }, [activeCodeSessionId, refreshCodeWorktree]);

  // O10：恢复后若会话已空闲，自动排空队首；运行中仍等待 done/error 再发。
  useEffect(() => {
    if (!activeCodeSessionId || wsConnectionState !== 'online' || !activeQueueIdentityKey) return;
    const session = codeSessions.find(
      (item) => item.id === activeCodeSessionId
    );
    const queued = codeQueueBySession[activeCodeSessionId] ?? [];
    if (session?.status === 'idle' && queued.length > 0) {
      const sessionIdentity = getAcceptedQueueIdentity(activeCodeSessionId);
      if (!sessionIdentity) return;
      // V5-WIN-02 r10（M3-SPEC-09）：自动排空队首前同样核对会话归属与当前目标许可，历史会话绝不借用他机许可自动发送。
      if (!resolveCodeSessionWriteGate(activeCodeSessionId).ok) return;
      void flushQueuedCodeSend(activeCodeSessionId, sessionIdentity);
    }
  }, [
    activeCodeSessionId,
    activeQueueIdentityKey,
    codeSessions,
    codeQueueBySession,
    codeTargetRevision,
    flushQueuedCodeSend,
    getAcceptedQueueIdentity,
    resolveCodeSessionWriteGate,
    wsConnectionState,
  ]);

  /**
   * V5-WIN-02 r11（M3-SPEC-09）：按实际审批/提问卡片 ID 从最新数据解析真实 codeSessionId，
   * 校验匹配的待处理项、原卡来源与当前目标写许可；未知数据一律失败关闭，绝不返回放行。
   */
  const resolveCodeApprovalCardGate = useCallback(
    (approvalId: string) => {
      const matched = codeApprovalsRef.current.find((item) => item.id === approvalId) ?? null;
      const attention = attentionTargetRef.current;
      const sourceSessionId =
        attention?.kind === 'approval' && (attention.sourceId === approvalId || attention.id === approvalId)
          ? attention.sessionId
          : null;
      const sessionId = matched?.codeSessionId ?? sourceSessionId;
      if (
        !matched ||
        matched.status !== 'pending' ||
        !sessionId ||
        (sourceSessionId !== null && matched.codeSessionId !== sourceSessionId)
      ) {
        return {
          ok: false as const,
          waitingPermit: false,
          notOnTarget: false,
          targetInstallId: null as string | null,
          sessionId: null as string | null,
          card: matched,
        };
      }
      const gate = resolveCodeSessionWriteGate(sessionId);
      return { ...gate, sessionId, card: matched };
    },
    [resolveCodeSessionWriteGate]
  );

  const resolveCodeQuestionCardGate = useCallback(
    (questionId: string) => {
      let matched: CodeQuestionDto | null = null;
      for (const list of Object.values(codeQuestionsBySessionRef.current)) {
        const found = Array.isArray(list) ? list.find((item) => item.id === questionId) : undefined;
        if (found) {
          matched = found;
          break;
        }
      }
      const attention = attentionTargetRef.current;
      const sourceSessionId =
        attention?.kind === 'question' && (attention.sourceId === questionId || attention.id === questionId)
          ? attention.sessionId
          : null;
      const sessionId = matched?.codeSessionId ?? sourceSessionId;
      if (
        !matched ||
        matched.status !== 'pending' ||
        !sessionId ||
        (sourceSessionId !== null && matched.codeSessionId !== sourceSessionId)
      ) {
        return {
          ok: false as const,
          waitingPermit: false,
          notOnTarget: false,
          targetInstallId: null as string | null,
          sessionId: null as string | null,
          card: matched,
        };
      }
      const gate = resolveCodeSessionWriteGate(sessionId);
      return { ...gate, sessionId, card: matched };
    },
    [resolveCodeSessionWriteGate]
  );

  /** S3：提交原生结构化提问答复；成功后从待决列表移除并保留已回答状态 */
  const handleAnswerCodeQuestion = useCallback(
    async (questionId: string, answers: CodeQuestionDto['answers']) => {
      // V5-WIN-02 r11（M3-SPEC-09）：按实际提问卡 ID 解析归属会话并统一走会话写门禁，未知数据不放行。
      const questionGate = resolveCodeQuestionCardGate(questionId);
      if (!questionGate.ok || !questionGate.sessionId) {
        const blocked = describeCodeWriteBlock(
          questionGate,
          workerSurfaceFromLocal(desktopLocalModeRef.current)
        );
        showToast(blocked.title, blocked.message);
        throw new Error(blocked.message);
      }
      const questionSessionId = questionGate.sessionId;
      const originFingerprint = captureCodeTargetFingerprint();
      const replayGuard = () =>
        originFingerprint !== null &&
        isCodeTargetFingerprintUnchanged(originFingerprint) &&
        resolveCodeSessionWriteGate(questionSessionId).ok;
      const scope = codeSourceReadRef.current;
      let updated: CodeQuestionDto;
      try {
        updated = await api.answerCodeQuestion(
          questionId,
          { answers: answers ?? [] },
          { beforeAuthReplay: replayGuard }
        );
      } catch (error) {
        if (error instanceof ApiClientError && error.status === 409) {
          void refreshCodeSources(questionSessionId);
        }
        throw error;
      }
      if (codeSourceReadRef.current !== scope) return;
      scope.epoch += 1;
      if (updated.status !== 'pending') scope.settledQuestions.add(updated.id);
      setCodeQuestionsBySession((prev) => {
        const list = prev[updated.codeSessionId] ?? [];
        return {
          ...prev,
          [updated.codeSessionId]: list.map((item) =>
            item.id === updated.id ? updated : item
          ),
        };
      });
      showToast('已回答助手提问', '答复已按原生选项提交给执行中的助手');
      // 成功写会作废旧在途快照；随后以服务端历史分类恢复真实结果，避免实时帧与响应竞态把卡清空。
      if (updated.status !== 'pending') void refreshCodeSources(questionSessionId);
    },
    [api, captureCodeTargetFingerprint, isCodeTargetFingerprintUnchanged, showToast, refreshCodeSources, resolveCodeQuestionCardGate, resolveCodeSessionWriteGate]
  );

  /** S5：分叉原生会话并切到新会话 */
  const handleForkCodeSession = useCallback(async () => {
    if (!activeCodeSessionId) return;
    // V5-WIN-02 r10（M3-SPEC-09）：分叉会在原会话所属电脑上新建运行，按会话归属与当前目标许可门禁复核。
    const forkGate = resolveCodeSessionWriteGate(activeCodeSessionId);
    if (!forkGate.ok) {
      const blocked = describeCodeWriteBlock(forkGate, workerSurfaceFromLocal(desktopLocalModeRef.current));
      showToast(blocked.title, blocked.message);
      return;
    }
    const originIdentity = captureCurrentQueueIdentity();
    const originScope = codeSourceReadRef.current;
    const fingerprint = captureCodeTargetFingerprint();
    try {
      const created = await api.forkCodeSession(activeCodeSessionId, {
        beforeAuthReplay: () =>
          fingerprint !== null &&
          isCodeTargetFingerprintUnchanged(fingerprint) &&
          resolveCodeSessionWriteGate(activeCodeSessionId).ok,
      });
      // 旧身份回包不得登记或跳转。
      if (
        codeSourceReadRef.current !== originScope ||
        (originIdentity !== null && !api.isQueueRequestIdentityCurrent(originIdentity))
      ) {
        return;
      }
      recordAcceptedQueueSessions([created.id], originIdentity);
      setCodeSessions((prev) => [created, ...prev]);
      if (!fingerprint || !isCodeTargetFingerprintUnchanged(fingerprint)) {
        showToast('已分叉会话', '当前目标电脑已变化，请切回原电脑后打开新会话');
        return;
      }
      enterAttentionVisit(created.id);
      setActiveCodeSessionId(created.id);
      setCodeDraftOpen(false);
      navigate('/code');
      showToast('已分叉会话', '新会话拥有独立原生上下文，父会话历史不受影响');
    } catch (err) {
      showToast(
        '分叉失败',
        err instanceof Error ? err.message : '该通道暂不支持分叉'
      );
    }
  }, [activeCodeSessionId, api, navigate, showToast, enterAttentionVisit, captureCodeTargetFingerprint, captureCurrentQueueIdentity, recordAcceptedQueueSessions, isCodeTargetFingerprintUnchanged, resolveCodeSessionWriteGate]);

  /** S5：首条消息才创建会话；创建后工作区锁定并进入会话页 */
  const handleCreateDraftSession = useCallback(
    async (params: CodeDraftCreateParams) => {
      // V5-WIN-02 r9：首条发送绑定当前已确认目标快照与已确认工作区；许可未确认/切机中/离线一律拒绝。
      const surface: WorkerSurfaceMode = desktopLocalModeRef.current ? 'local' : 'remote';
      const gate = resolveCodeWriteGate();
      if (!gate.ok) {
        const message = gate.waitingPermit
          ? workerPermitPendingGateDetail(surface)
          : workerOfflineGateDetail(surface);
        showToast(
          gate.waitingPermit
            ? workerPermitPendingGateTitle(surface)
            : workerOfflineGateTitle(surface),
          message
        );
        throw new Error(message);
      }
      // V5-WIN-02 r11（M3-SPEC-09）：创建工作区许可只认当前已确认快照的项目列表，不读旧展示状态。
      const snapshot = confirmedCodeTargetRef.current;
      if (
        !snapshot ||
        snapshot.dispatchReady !== true ||
        snapshot.mode !== surface ||
        !snapshot.projectIds.includes(params.projectId)
      ) {
        throw new Error('当前工作区已变化，请重新选择后再发送');
      }
      const fingerprint = captureCodeTargetFingerprint();
      if (!fingerprint) {
        throw new Error(workerPermitPendingGateDetail(surface));
      }
      const scope = codeSourceReadRef.current;
      const selectionEpoch = selectionEpochRef.current;
      const originIdentity = captureCurrentQueueIdentity();
      /** 同登录身份/作用域仍在：旧身份回包不得登记会话或转移正文。 */
      const isIdentityCurrent = () => {
        if (codeSourceReadRef.current !== scope) return false;
        if (!fingerprint.requestIdentity || !api.isRequestIdentityCurrent(fingerprint.requestIdentity)) return false;
        if ((api.captureQueueRequestIdentity() === null) !== (originIdentity === null)) return false;
        if (originIdentity && !api.isQueueRequestIdentityCurrent(originIdentity)) return false;
        return true;
      };
      /** 同目标 + 原请求项目仍在当前许可内：决定能否自动发首条消息。 */
      const isFirstSendAllowed = (createdProjectId: string) => {
        const live = confirmedCodeTargetRef.current;
        return (
          createdProjectId === params.projectId &&
          isCodeTargetFingerprintUnchanged(fingerprint) &&
          live !== null &&
          live.projectIds.includes(createdProjectId)
        );
      };
      const created = await api.createCodeSession(
        {
          projectId: params.projectId,
          agentId: params.agentId,
          title: params.title,
          workflowSkill: params.workflowSkill,
          permissionMode: params.permissionMode,
          worktree: params.worktree,
          modelId: params.modelId,
          reasoningEffort: params.reasoningEffort,
          modelOptions: params.modelOptions,
          runtimeKind: params.runtimeKind,
        },
        {
          beforeAuthReplay: () =>
            isIdentityCurrent() &&
            isCodeTargetFingerprintUnchanged(fingerprint) &&
            (confirmedCodeTargetRef.current?.projectIds.includes(params.projectId) ?? false),
        }
      );
      // 旧身份回包：不得登记已建会话或把正文转移到新页面。
      if (!isIdentityCurrent()) return;

      const registerCreated = () => {
        recordAcceptedQueueSessions([created.id], originIdentity);
        setCodeSessions((prev) => [
          created,
          ...prev.filter((session) => session.id !== created.id),
        ]);
        setCodeSkillBySession((prev) => ({
          ...prev,
          [created.id]: params.workflowSkill,
        }));
      };
      const enterCreated = () => {
        setCodeDraftOpen(false);
        setCodeDraftProjectId(null);
        setCodeDraftAgentId(null);
        setCodeDraftRuntimeKind(null);
        setCodeDraftInitialContent('');
        enterAttentionVisit(created.id);
        setActiveCodeSessionId(created.id);
        navigate('/code');
      };
      const liveSnapshot = confirmedCodeTargetRef.current;
      const projectMatchesRequest = created.projectId === params.projectId;
      const sameOriginalTarget = Boolean(
        liveSnapshot &&
          liveSnapshot.scope === fingerprint.scope &&
          liveSnapshot.mode === fingerprint.mode &&
          liveSnapshot.selectionEpoch === fingerprint.selectionEpoch &&
          normalizeCodeInstallId(liveSnapshot.installId) === fingerprint.installId
      );
      const canSendFirst = projectMatchesRequest && isFirstSendAllowed(created.projectId);

      if (!canSendFirst) {
        // 会话已建立但首发被阻断：登记已建会话并把未发正文保存为该会话草稿，切回原电脑后可直接继续发送。
        // 阻断点位于清空草稿、跳页与 beginDirectCodeSend 之前，绝不发出首条消息。
        registerCreated();
        setCodeDraftBySession((prev) => ({ ...prev, [created.id]: params.content }));
        if (projectMatchesRequest && sameOriginalTarget) {
          // 仍是原目标但许可暂不可用：进入该会话只读草稿，许可恢复后可继续发送。
          enterCreated();
          showToast('会话已建立，首条消息未发送', '当前电脑暂不可写，已打开只读草稿；许可恢复后可继续发送');
        } else if (!projectMatchesRequest) {
          showToast('会话已建立，首条消息未发送', '返回的工作区与请求不一致，请检查会话后继续发送');
        } else {
          // 已换目标：保持当前页面，不把 A 的会话带进 B 当前视图。
          showToast('会话已建立，首条消息未发送', '请切回原电脑后，在该会话中继续发送已保存的内容');
        }
        return;
      }

      registerCreated();
      enterCreated();
      const rollbackSend = beginDirectCodeSend(created.id, params.clientMsgId);
      const firstSendReplayGuard = () =>
        isCodeTargetFingerprintUnchanged(fingerprint) &&
        (confirmedCodeTargetRef.current?.projectIds.includes(created.projectId) ?? false);
      try {
        const res = await api.sendCodeMessage(
          created.id,
          {
            content: params.content,
            workflowSkill: params.workflowSkill,
            clientMsgId: params.clientMsgId,
          },
          { beforeAuthReplay: firstSendReplayGuard }
        );
        // V5-WIN-02 r12（M3-SPEC-10）：先核对身份作用域；旧身份回包绝不登记已提交事实或转移正文。
        if (!isIdentityCurrent()) {
          rollbackSend();
          return;
        }
        const queued = 'queued' in res && res.queued === true;
        const responseCurrent = selectionEpochRef.current === selectionEpoch;
        /** 已接受的首条正文绝不再作为可发送草稿：仅当该会话草稿恰好等于已接受正文时清空，保留用户另行输入的新草稿。 */
        const clearAcceptedFirstMessageDraft = () => {
          setCodeDraftBySession((prev) => {
            if (prev[created.id] !== params.content) return prev;
            const next = { ...prev };
            delete next[created.id];
            return next;
          });
        };
        if (!responseCurrent) {
          // 切机后才到的成功/queued 回执：Hub 已接受该工作，绝不再把正文写回可新键重提的草稿。
          // 同身份作用域下按原 clientMsgId 合并已提交事实/待刷终态，且不抢切用户当前已选的电脑 B 页面。
          if (queued) {
            rollbackSend();
            if (originIdentity) {
              retainServerQueuedCodeSend(
                created.id,
                {
                  content: params.content,
                  clientMsgId: params.clientMsgId,
                  workflowSkill: params.workflowSkill,
                },
                res.queueStatus,
                originIdentity
              );
            }
            applyCodeQueuedMessage(created.id, res);
          } else {
            // 成功回执保留 beginDirectCodeSend 的原 clientMsgId 运行跟踪，供终态事件与状态对账使用。
            applyCodeSendSuccess(created.id, res, params.workflowSkill);
          }
          clearAcceptedFirstMessageDraft();
          return;
        }
        if (queued) {
          rollbackSend();
          if (originIdentity) {
            retainServerQueuedCodeSend(
              created.id,
              {
                content: params.content,
                clientMsgId: params.clientMsgId,
                workflowSkill: params.workflowSkill,
              },
              res.queueStatus,
              originIdentity
            );
          }
          applyCodeQueuedMessage(created.id, res);
        } else {
          applyCodeSendSuccess(created.id, res, params.workflowSkill);
        }
        clearAcceptedFirstMessageDraft();
        await refreshCodeWorkspace();
      } catch (err) {
        if (!isIdentityCurrent()) {
          rollbackSend();
          return;
        }
        if (isCodeSendDefiniteRejection(err)) {
          rollbackSend();
          // 401 重放被目标/许可守卫阻断或 Hub 明确 4xx 拒绝：首次请求确定未生效，正文保存为该会话草稿供后续发送。
          setCodeDraftBySession((prev) => ({ ...prev, [created.id]: params.content }));
          setCodeErrorBySession((prev) => ({
            ...prev,
            [created.id]:
              err instanceof ApiClientError
                ? err.userMessage
                : '发送 Code 任务失败，请稍后重试',
          }));
          return;
        }
        // 网络中断/超时/5xx/响应截断等结果未知：保留原 clientMsgId 的发送跟踪供对账，绝不写成可新键重提的草稿。
        setCodeErrorBySession((prev) => ({
          ...prev,
          [created.id]: '发送结果尚未确认，请先核对会话记录，确认未收到后再重新发送',
        }));
      }
    },
    [
      api,
      navigate,
      refreshCodeWorkspace,
      applyCodeSendSuccess,
      applyCodeQueuedMessage,
      retainServerQueuedCodeSend,
      beginDirectCodeSend,
      enterAttentionVisit,
      captureCodeTargetFingerprint,
      captureCurrentQueueIdentity,
      recordAcceptedQueueSessions,
      isCodeTargetFingerprintUnchanged,
      resolveCodeWriteGate,
      showToast,
    ]
  );

  // 仅在 userId 真实变化（登出或切号）时清空全部用户态缓存；同账号静默续期/冷启动核验绝不误清草稿与流式回复
  // S22：刷新回调经由 ref 调用——权限代/数据代采纳会改变队列身份与回调引用，不能因此误触发整页状态清空。
  const refreshListsRef = useRef(refreshLists);
  refreshListsRef.current = refreshLists;
  const refreshCodeWorkspaceRef = useRef(refreshCodeWorkspace);
  refreshCodeWorkspaceRef.current = refreshCodeWorkspace;
  useEffect(() => {
    setBots([]);
    setConversations([]);
    setBareModels([]);
    // 保留 /chat/<id> 深链：账号切换后由列表刷新决定该会话是否仍属于当前用户
    setActiveConvId(
      userId ? conversationIdFromPath(pathnameRef.current) : null
    );
    setNewConversationOpen(false);
    setNewConversationError(null);
    setMessagesByConv({});
    setStreamingByConv({});
    setDraftByConv({});
    setErrorByConv({});
    setLastUserMsgByConv({});
    setExtractedByMsgId({});
    setCollabByConv({});
    setTriggerCollabArmedByConv({});
    setMentionsByConv({});
    setCreateGroupOpen(false);
    setCodeStatus(null);
    setCodeStatusSource('global');
    codeStatusSourceRef.current = 'global';
    setRemoteDevices(null);
    setRemoteDevicesError(null);
    setRemoteDevicesLoading(false);
    setManualRemoteInstallId(null);
    manualRemoteInstallIdRef.current = null;
    setSelectedRemoteInstallId(null);
    setOnlineDeviceCount(0);
    // V5-WIN-02 r9：身份切换立即推进切机版本号并撤销旧目标快照、写入许可与旧接管确认，令在途刷新与确认全部失效。
    selectionEpochRef.current += 1;
    revokeConfirmedCodeTarget();
    legacyClaimTokenRef.current += 1;
    legacyClaimInFlightRef.current = false;
    legacyClaimRequestRef.current = null;
    setLegacyClaimRequest(null);
    setLegacyClaimBusy(false);
    setLegacyClaimError(null);
    setCodeSessions([]);
    setCodeExtraSessions({});
    setArchivedCodeSessions([]);
    setArchivedCodeOpen(false);
    setDeleteCodeTarget(null);
    setCodeInboxOwner(null);
    setAttentionTarget(undefined);
    setActiveCodeSessionId(null);
    setCodeMessagesBySession({});
    setCodeRecoveryBySession({});
    setCodeRecoveryBusy(false);
    codeRecoveryVersionRef.current = {};
    codeRecoverySnapshotRef.current = {};
    codeRecoverySyncPromiseRef.current = {};
    setCodeWorktreeBusyBySession({});
    codeWorktreeVersionRef.current = {};
    codeAgentQueueRunRef.current = {};
    codeRetiredQueueRunsRef.current = {};
    codeSettledMessageIdsRef.current = {};
    codeTerminalVersionRef.current = {};
    codeSendStartVersionsRef.current = {};
    setCodeApprovals([]);
    setCodeRules([]);
    setCodeWorkflowSkills(BUILTIN_WORKFLOW_SKILLS);
    setCodeStreamBySession({});
    setCodeThoughtBySession({});
    codeStreamPartsRef.current = {};
    setCodeDraftBySession({});
    setCodeSkillBySession({});
    setCodeErrorBySession({});
    setCodeQueueSyncErrorBySession({});
    setContextResubmissions({});
    setCodeConcurrentBySession({});
    setCodeDraftOpen(false);
    setCodeDraftProjectId(null);
    setCodeDraftAgentId(null);
    setCodeDraftRuntimeKind(null);
    setCodeDraftInitialContent('');
    setAddWorkspaceOpen(false);
    setBackupFailedAlert(null);
    settledStreamIdRef.current = {};
    latestStreamIdRef.current = {};
    collabVersionRef.current = {};

    if (!userId) {
      return;
    }
    void refreshListsRef.current();
    if (isOwnerRole) {
      void refreshCodeWorkspaceRef.current();
    }
  }, [userId, isOwnerRole, revokeConfirmedCodeTarget]);

  // V5-WIN-02：桌面本地模式下，desktopWorker.localOnline / localInstallId / hubStatus 任一变化时自动刷新
  // 工作区与会话/助手列表，确保左下角变绿「本机在线」后「+ 新建会话 / 添加工作区 / 输入框」立即解锁，无需手刷。
  const prevLocalWorkspaceModeRef = useRef(desktopLocalMode);
  const lastLocalWorkspaceSignalRef = useRef<{
    localOnline: boolean;
    installId: string | null;
    hubStatus: CodeWorkspaceStatusDto | null;
  } | null>(null);
  useEffect(() => {
    if (!userId || !isOwnerRole) return;
    const wasLocalMode = prevLocalWorkspaceModeRef.current;
    prevLocalWorkspaceModeRef.current = desktopLocalMode;
    // V5-WIN-02 r11：本地↔远程模式切换立即撤销旧模式许可并触发按新模式的权威刷新（含本地→远程）。
    if (wasLocalMode !== desktopLocalMode) {
      revokeConfirmedCodeTarget();
      lastLocalWorkspaceSignalRef.current = desktopLocalMode
        ? {
            localOnline: desktopWorker.localOnline,
            installId: localShellInstallId,
            hubStatus: desktopWorker.hubStatus,
          }
        : null;
      void refreshCodeWorkspaceRef.current();
      return;
    }
    if (!desktopLocalMode) {
      lastLocalWorkspaceSignalRef.current = null;
      return;
    }
    const current = {
      localOnline: desktopWorker.localOnline,
      installId: localShellInstallId,
      hubStatus: desktopWorker.hubStatus,
    };
    const previous = lastLocalWorkspaceSignalRef.current;
    lastLocalWorkspaceSignalRef.current = current;
    // 首次进入本地模式且组件挂载时已有值：由 userId 效果负责首刷；之后信号变化即自动刷新。
    const changed =
      previous === null
        ? false
        : previous.localOnline !== current.localOnline ||
          previous.installId !== current.installId ||
          previous.hubStatus !== current.hubStatus;
    if (changed) void refreshCodeWorkspaceRef.current();
  }, [
    userId,
    isOwnerRole,
    desktopLocalMode,
    desktopWorker.localOnline,
    desktopWorker.hubStatus,
    localShellInstallId,
    revokeConfirmedCodeTarget,
  ]);

  // S24：按阶段同步通知绑定——恢复中/等待权限代保留同登录映射、冻结版本与待消费点击；
  // 已确认绑定就绪后核对并只消费一次；已知身份/代际失配、退出、撤权、切服、换号与换代立即清退并中止旧任务。
  useEffect(() => {
    if (notificationBindingPhase === 'hydrating') return;
    if (notificationBindingPhase === 'awaiting') {
      // 暂态只清退已知身份/代际失配项，保留同登录映射与冻结版本，等待权威权限代确认。
      syncNotificationTargetIdentity(notificationBinding);
      return;
    }
    if (notificationBindingPhase === 'ready' && notificationBinding) {
      const key = notificationBindingKey(notificationBinding);
      if (!key) return;
      const lifecycle = notificationLifecycleRef.current;
      if (lifecycle.confirmedKey !== null && lifecycle.confirmedKey !== key) {
        // 已确认绑定发生变化（换号/换服/重登/数据代或权限代推进）：旧任务与旧点击立即失效并中止旧请求。
        invalidateNotificationLifecycle({ keepPendingClick: true });
      }
      lifecycle.confirmedKey = key;
      syncNotificationTargetBinding(notificationBinding);
      const pending = notificationPendingClickRef.current;
      if (pending) {
        // 绑定核验完成后只消费一次暂存点击，并沿用点击接收瞬间冻结的原输入（绝不重新采样水位）。
        notificationPendingClickRef.current = null;
        notificationClickHandlerRef.current(pending.payload, pending.clickInput);
      }
      return;
    }
    // 退出、家人或无效绑定：清空旧主人映射；家人保留点击监听并消费待处理点击给出「通知已失效」反馈。
    const pending = notificationPendingClickRef.current;
    notificationPendingClickRef.current = null;
    notificationLifecycleRef.current.confirmedKey = null;
    invalidateNotificationLifecycle({ clearMappings: true });
    if (notificationBindingPhase === 'family' && pending) {
      notificationClickHandlerRef.current(pending.payload, pending.clickInput);
    }
  }, [notificationBinding, notificationBindingPhase, invalidateNotificationLifecycle]);

  /**
   * 发送待处理提醒：先判通知权限，再按当前身份/数据代合并稳定版本或共享在途计数请求；
   * 通知只传固定白名单种类和不透明引用，不把 DTO 标题、命令、路径或会话标识带出。
   * 生命周期代际与完整绑定在权限等待、计数返回写缓存、存映射和最终权限探测返回后逐项复核；
   * 计数单独收到当前身份 403 时先重验仍属当前身份，再走拒绝/清退入口清表。
   */
  const notifyCodeAttention = useCallback((kind: NotificationKind, sessionId: string, itemId: string) => {
    const binding = notificationBindingRef.current;
    const context = attentionContextRef.current;
    const identity = api.captureRequestIdentity();
    if (!userId || !isOwnerRole || notificationBindingPhaseRef.current !== 'ready' || !binding || !context || !identity) return;
    if (!sessionId || !itemId) return;
    const apiBase = getApiBaseUrl();
    const generationAtStart = buildAttentionGenerationKey(context);
    const bindingAtStart = notificationBindingKey(binding);
    const epochAtStart = notificationLifecycleRef.current.epoch;
    let targetRefAtStart: string | null = null;
    const stillCurrent = () => notificationLifecycleRef.current.epoch === epochAtStart &&
      notificationBindingPhaseRef.current === 'ready' &&
      Boolean(notificationBindingRef.current) &&
      notificationBindingKey(notificationBindingRef.current) === bindingAtStart &&
      api.isRequestIdentityCurrent(identity) &&
      apiBase === getApiBaseUrl() &&
      attentionContextRef.current !== null &&
      buildAttentionGenerationKey(attentionContextRef.current) === generationAtStart &&
      (targetRefAtStart === null || isNotificationTargetCurrent(targetRefAtStart, notificationBindingRef.current));
    void (async () => {
      // 权限前判断：通知禁用、无权限或不支持时直接返回，零附加计数请求、零升级提示。
      const capability = await notificationCapability();
      if (!capability.canNotify) return;
      // 权限等待期间可能已发生撤权、切服、换代或卸载：失效后零计数请求。
      if (!stillCurrent()) return;
      // 合并键只绑定完整身份与代际；版本水位变化只使已缓存稳定版本失效，不打断在途合并请求。
      const markerAtStart = notificationVersionMarkerRef.current;
      let state = notificationVersionRef.current;
      if (state.key !== bindingAtStart) {
        if (state.controller) state.controller.abort();
        state = {
          key: bindingAtStart ?? '',
          revision: null,
          marker: markerAtStart,
          requestMarker: null,
          inFlight: null,
          controller: null,
        };
        notificationVersionRef.current = state;
      } else if (state.marker !== markerAtStart) {
        state.marker = markerAtStart;
        state.revision = null;
      }
      let revision: string | null = null;
      let counts: unknown = null;
      if (state.revision !== null) {
        revision = state.revision;
      } else {
        if (!state.inFlight) {
          const controller = new AbortController();
          state.controller = controller;
          state.requestMarker = markerAtStart;
          const timer = setTimeout(() => controller.abort(), 2000);
          const request = (async () => {
            try {
              const response = await api.getCodeAttentionCounts(controller.signal, identity);
              const nextRevision = (response as { revision?: unknown })?.revision;
              return {
                revision: typeof nextRevision === 'string' && /^(0|[1-9]\d*)$/.test(nextRevision) ? nextRevision : null,
                counts: response,
                denied: false,
              };
            } catch (error) {
              // 无权由调用方按当前身份走清退入口；网络失败只留空版本供点击后重新核验。
              return { revision: null, counts: null, denied: error instanceof ApiClientError && error.status === 403 };
            } finally {
              clearTimeout(timer);
            }
          })();
          state.inFlight = request;
          // finally 按 Promise 实例清理，只清本次请求，不误清同状态对象上的新请求。
          void request.finally(() => { if (state.inFlight === request) state.inFlight = null; });
        }
        const result = await state.inFlight;
        // 计数返回后先复核当前任务与绑定；旧任务即使忽略 abort 迟到返回，也不清退、不写缓存、不映射、不发送。
        if (!stillCurrent()) return;
        if (result.denied) {
          // 通知计数单独收到当前身份 403：先重验仍属当前身份与绑定，再走已有拒绝/清退入口清表并中止旧任务。
          if (api.isRequestIdentityCurrent(identity) && notificationBindingPhaseRef.current === 'ready' &&
              notificationBindingRef.current !== null &&
              notificationBindingKey(notificationBindingRef.current) === bindingAtStart) {
            attentionDeniedRef.current();
          }
          return;
        }
        revision = result.revision;
        counts = result.counts;
        // 仅当任务归属未变且水位未推进时才缓存稳定版本；突发期间的新版本留给下一次点击重新取数。
        if (stillCurrent() && notificationVersionRef.current === state && revision !== null &&
            state.requestMarker === notificationVersionMarkerRef.current) {
          state.revision = revision;
        }
      }
      if (!stillCurrent()) return;
      if (counts && observeAttentionContext(readAttentionContextMetadata(counts), 'response') !== 'unchanged') return;
      if (!stillCurrent()) return;
      const targetRef = rememberNotificationTarget({ kind, sessionId, itemId, revision, binding });
      if (!targetRef) return;
      targetRefAtStart = targetRef;
      if (!stillCurrent()) return;
      // 共用出口内部的第二次异步权限探测返回后会再次同步复核 shouldDeliver；
      // 等待期间失效（换号/撤权/切服/换代/卸载）时零平台投递、零映射复活、零缓存写入。
      await showCodeAttentionNotification({ kind, targetRef, shouldDeliver: stillCurrent });
    })();
  }, [api, userId, isOwnerRole, observeAttentionContext]);

  // S24：主人与家人登录都注册受控点击监听；主人按不透明引用解析，家人只做「通知已失效」安全落点反馈，
  // 零原卡/lineage/通知计数读取与零写。卸载时由 nativeBridge 解除订阅（含迟到注册结果）。
  useEffect(() => {
    if (!userId) return;
    return registerNotificationClickHandler(
      () => notificationClickHandlerRef.current({ targetRef: '', kind: null }),
      undefined,
      (payload) => notificationClickHandlerRef.current(payload),
    );
  }, [userId]);

  // M1 S26：按设备 + 工作区记住最近 Code 会话；显式通知/链接优先，不覆盖。
  useEffect(() => {
    if (!isOwnerRole || !activeCodeSessionId) return;
    const session = codeSessions.find(
      (item) => item.id === activeCodeSessionId
    );
    if (!session || session.archivedAt) return;
    writeLastCodeSession(window.localStorage, {
      sessionId: session.id,
      projectId: session.projectId,
      workerNodeId: effectiveCodeStatus?.nodeId ?? null,
    });
  }, [isOwnerRole, activeCodeSessionId, codeSessions, effectiveCodeStatus?.nodeId]);

  const lastCodeSessionRestoreRef = useRef(false);
  useEffect(() => {
    if (!userId || !isOwnerRole) return;
    if (activeCodeSessionId || codeDraftOpen) return;
    if (!pathname.startsWith('/code')) return;
    if (!effectiveCodeStatus || codeSessions.length === 0) return;
    if (lastCodeSessionRestoreRef.current) return;
    lastCodeSessionRestoreRef.current = true;
    const record = readLastCodeSession(
      window.localStorage,
      effectiveCodeStatus.nodeId
    );
    if (!record) return;
    const session = codeSessions.find(
      (item) => item.id === record.sessionId && !item.archivedAt
    );
    if (session) {
      setCodeDraftOpen(false);
      setActiveCodeSessionId(session.id);
    } else {
      clearLastCodeSession(window.localStorage);
      showToast('上次 Code 会话不可用', '可能已归档或删除，已回到工作区');
    }
  }, [
    userId,
    isOwnerRole,
    activeCodeSessionId,
    codeDraftOpen,
    pathname,
    effectiveCodeStatus,
    codeSessions,
    showToast,
  ]);

  // M2-BIZ-15：目标会话消息历史成功结果绑定当前账号代际、会话与导航代；同一导航内的访问复用结果，
  // 失败后新访问才重试；切换会话/离开导航/撤权即使旧响应成功也不能确认标读。
  useEffect(() => {
    if (!userId || !isOwnerRole || !activeCodeSessionId || codeDraftOpen) {
      codeMessageRequestRef.current += 1;
      applyCodeMessageLoad(null);
      return;
    }
    const sessionId = activeCodeSessionId;
    const identity = api.captureRequestIdentity();
    const viewVersion = codeViewRef.current.version;
    const navigationVersion = attentionNavigation.current;
    if (!identity || identity.generation !== authGeneration) {
      codeMessageRequestRef.current += 1;
      applyCodeMessageLoad(null);
      return;
    }
    const current = codeMessageLoadRef.current;
    const sameLoad = current !== null && current.sessionId === sessionId &&
      current.viewVersion === viewVersion && current.navigationVersion === navigationVersion &&
      current.identityGeneration === identity.generation;
    // 正在读取或已有成功结果时，同一导航代内的自动访问复用同一次读取；新点击/切换/续期必须重新绑定。
    if (sameLoad && current.status !== 'failed') return;
    const request = ++codeMessageRequestRef.current;
    applyCodeMessageLoad({
      sessionId, viewVersion, navigationVersion, identityGeneration: identity.generation, status: 'loading', message: null,
    });
    const stillCurrent = () => codeMessageRequestRef.current === request && api.isRequestIdentityCurrent(identity) &&
      codeViewRef.current.version === viewVersion && attentionNavigation.current === navigationVersion;
    api
      .listCodeMessages(sessionId)
      .then((res) => {
        if (!stillCurrent()) return;
        // 200 但不含数组不是成功空会话，按失败处理，避免把坏响应当空历史放行标读。
        if (!Array.isArray(res?.items)) throw new Error('目标会话消息历史响应无效');
        const items = res.items;
        setCodeMessagesBySession((prev) => ({ ...prev, [sessionId]: items }));
        applyCodeMessageLoad({
          sessionId, viewVersion, navigationVersion, identityGeneration: identity.generation, status: 'ready', message: null,
        });
      })
      .catch((error) => {
        if (!stillCurrent()) return;
        applyCodeMessageLoad({
          sessionId, viewVersion, navigationVersion, identityGeneration: identity.generation,
          status: 'failed', message: codeMessageFailureText(error),
        });
      });
  }, [api, userId, isOwnerRole, activeCodeSessionId, codeDraftOpen, attentionVisit, pathname, authGeneration, applyCodeMessageLoad]);

  // 主人切换 Code 会话时加载持久事件与未决提问（离线同样可读）
  useEffect(() => {
    if (!userId || !isOwnerRole || !activeCodeSessionId) return;
    let active = true;
    const sessionId = activeCodeSessionId;
    const recoveryVersion = (codeRecoveryVersionRef.current[sessionId] ?? 0) + 1;
    codeRecoveryVersionRef.current[sessionId] = recoveryVersion;
    api
      .listCodeSessionEvents(sessionId, 0, 500)
      .then((replay) => {
        if (!active) return;
        setCodeRuntimeEventsBySession((prev) => ({
          ...prev,
          [sessionId]: Array.isArray(replay?.items) ? replay.items : [],
        }));
      })
      .catch(() => undefined);
    api
      .getCodeRecovery(sessionId)
      .then((dto) => {
        if (!active || !dto || codeRecoveryVersionRef.current[sessionId] !== recoveryVersion) return;
        applyCodeRecovery(dto);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api, userId, isOwnerRole, activeCodeSessionId, applyCodeRecovery]);

  // 服务地址/账号/登录代/权限代/数据代变化时同步清空原事项列表与选择；在途响应已由换代快照丢弃。
  const lastAttentionGenerationRef = useRef(attentionGeneration);
  // 切服同步失效：同页 setApiBaseUrl 与跨标签 storage 事件均先替换原卡/结清作用域并中止旧归属回调，
  // 随后由 AuthProvider 清理旧会话与旧连接，避免旧服务迟到帧/回执进入新页面。
  useEffect(() => {
    const unsubscribe = subscribeApiBaseChange((change) => {
      const current = attentionContextRef.current;
      const nextKey = buildAttentionGenerationKey({
        apiBase: change.next,
        serviceGeneration: change.generation,
        userId,
        authGeneration,
        sid: tokenContext.sid,
        dataEpoch: tokenContext.dataEpoch,
        permissionGeneration: current?.permissionGeneration ?? null,
      });
      const nextScope = createSourceReadScope(nextKey);
      nextScope.epoch = codeSourceReadRef.current.epoch + 1;
      codeSourceReadRef.current = nextScope;
      selectionEpochRef.current += 1;
      revokeConfirmedCodeTarget();
      legacyClaimTokenRef.current += 1;
      legacyClaimInFlightRef.current = false;
      legacyClaimRequestRef.current = null;
      setLegacyClaimRequest(null);
      setLegacyClaimBusy(false);
      setLegacyClaimError(null);
      attentionContextRef.current = null;
      stagedAttentionVisit.current = null;
      attentionVisitRef.current = null;
      explicitAttentionDeniedRef.current = false;
      // 切服：先同步使旧通知任务与旧点击失效并清表，再中止旧请求。
      notificationLifecycleRef.current.confirmedKey = null;
      invalidateNotificationLifecycle({ clearMappings: true });
      acceptedQueueSessionsRef.current = { scopeKey: null, origins: new Map() };
      pauseAllQueuedCodeSend();
      setCodeApprovals([]);
      setCodeQuestionsBySession({});
      setCodeQueueSyncErrorBySession({});
      setContextResubmissions({});
      setAttentionTarget(undefined);
      setAttentionVisit(null);
      setAttentionContextVersion((version) => version + 1);
    });
    return unsubscribe;
  }, [userId, authGeneration, tokenContext.sid, tokenContext.dataEpoch, pauseAllQueuedCodeSend, invalidateNotificationLifecycle, revokeConfirmedCodeTarget]);
  useEffect(() => {
    if (lastAttentionGenerationRef.current === attentionGeneration) return;
    lastAttentionGenerationRef.current = attentionGeneration;
    clearAttentionGenerationState();
    if (userId && isOwnerRole) void refreshCodeWorkspace();
  }, [attentionGeneration, userId, isOwnerRole, clearAttentionGenerationState, refreshCodeWorkspace]);

  useEffect(() => {
    if (!userId || !isOwnerRole || !activeCodeSessionId || codeDraftOpen) return;
    // 页面、草稿或恢复换代会使旧请求失效，同一会话也要重新读取当前可见状态。
    void refreshCodeSources(activeCodeSessionId);
  }, [userId, isOwnerRole, activeCodeSessionId, attentionTarget, pathname, codeDraftOpen, refreshCodeSources, attentionGeneration]);

  // B2-6：子会话不进入主列表；选中未知 id 时按 id 拉取并缓存，避免回落到草稿页
  useEffect(() => {
    if (!userId || !isOwnerRole || !activeCodeSessionId) return;
    const sessionId = activeCodeSessionId;
    if (
      codeSessions.some((session) => session.id === sessionId) ||
      archivedCodeSessions.some((session) => session.id === sessionId) ||
      codeExtraSessions[sessionId]
    ) {
      return;
    }
    let active = true;
    const originIdentity = captureCurrentQueueIdentity();
    api
      .getCodeSession(sessionId)
      .then((session) => {
        if (!active) return;
        recordAcceptedQueueSessions([sessionId], originIdentity);
        setCodeExtraSessions((prev) => ({ ...prev, [sessionId]: session }));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [
    api,
    userId,
    isOwnerRole,
    activeCodeSessionId,
    codeSessions,
    archivedCodeSessions,
    codeExtraSessions,
    captureCurrentQueueIdentity,
    recordAcceptedQueueSessions,
  ]);

  // 加载选中会话历史消息（失败时明确写入错误提示，绝不静默吞错呈现假空态）
  useEffect(() => {
    if (!userId || !activeConvId) return;
    let active = true;
    const cachedIds = new Set((messagesByConvRef.current[activeConvId] ?? []).map((message) => message.id));
    api
      .listMessages(activeConvId)
      .then((res) => {
        if (!active) return;
        setMessagesByConv((prev) => {
          const history = Array.isArray(res?.items) ? res.items : [];
          const ids = new Set(history.map((message) => message.id));
          // 打开会话时实时消息可能先到，较早的历史快照不能覆盖新附件卡和回答。
          const live = (prev[activeConvId] ?? []).filter((message) => !ids.has(message.id) && !cachedIds.has(message.id));
          return { ...prev, [activeConvId]: [...history, ...live] };
        });
        setChatSummaryByConv((prev) => ({
          ...prev,
          [activeConvId]: res?.summary ?? null,
        }));
      })
      .catch((err) => {
        if (!active) return;
        setErrorByConv((prev) => ({
          ...prev,
          [activeConvId]:
            err instanceof ApiClientError
              ? { userMessage: err.userMessage, detailMessage: err.message }
              : { userMessage: '历史消息加载失败，请稍后重试' },
        }));
      });
    return () => {
      active = false;
    };
  }, [api, userId, activeConvId]);

  // 订阅实时三端同步事件（通过 streamId 忽略已过期的旧流结束/报错事件，防止破坏新流）
  useEffect(() => {
    if (!userId) return;
    const wsSubscriptionIdentity = captureCurrentQueueIdentity();
    let sourceTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleSourceRefresh = () => {
      if (sourceTimer !== undefined) return;
      const scope = codeSourceReadRef.current;
      sourceTimer = setTimeout(() => {
        sourceTimer = undefined;
        const view = codeViewRef.current;
        if (codeSourceReadRef.current === scope && view.sessionId && !view.draftOpen) void refreshCodeSources(view.sessionId);
      }, 40);
    };
    const stop = subscribeWs((event) => {
      const p = (event.payload ?? {}) as Record<string, unknown>;
      if (isOwnerRole && event.type === 'ws.connected') {
        const observation = observeAttentionContext(readAttentionContextMetadata(p), 'connected');
        if (observation === 'changed') return;
        if (observation === 'stale') return;
        codeSourceReadRef.current.epoch += 1;
        setCodeApprovals((previous) => previous.filter((item) => item.status !== 'pending'));
        setCodeQuestionsBySession({});
        scheduleSourceRefresh();
      }
      if (isOwnerRole && event.type !== 'ws.connected' &&
          (event.type.startsWith('code.attention.') || event.type.startsWith('code.approval.') || event.type.startsWith('code.question.'))) {
        const eventMeta = readAttentionContextMetadata(p);
        if (Object.keys(eventMeta).length) {
          const observation = observeAttentionContext(eventMeta, 'frame');
          if (observation !== 'unchanged') return;
        }
      }
      if (isOwnerRole && (event.type.startsWith('code.approval.') || event.type.startsWith('code.question.'))) {
        // 先作废所有在途原事项快照，再应用实时终态。
        codeSourceReadRef.current.epoch += 1;
        scheduleSourceRefresh();
      }
      const attentionChange = isOwnerRole ? readCodeAttentionChange(event) : null;
      if (attentionChange && BigInt(attentionChange.revision) > codeSourceReadRef.current.revision) {
        const scope = codeSourceReadRef.current;
        scope.revision = BigInt(attentionChange.revision);
        scope.epoch += 1;
        // 新版本只供下一次通知点击取稳定版本，不能覆盖已冻结的旧通知映射与证据。
        notificationVersionMarkerRef.current += 1;
        // 无法从失效帧推断哪张原卡已结清；先撤下待处理卡，再按原会话重新核验。
        setCodeApprovals((previous) => attentionChange.refetchAll ? [] : previous.filter((item) => item.status !== 'pending'));
        setCodeQuestionsBySession({});
        scheduleSourceRefresh();
      }
      const convId = typeof p.conversationId === 'string' ? p.conversationId : '';
      const evStreamId = normalizeChatStreamId(p.streamId);

      if (event.type === 'chat.message' && convId && p.message) {
        const msg = p.message as ChatMessageDto;
        setMessagesByConv((prev) => {
          const list = prev[convId] ?? [];
          if (list.some((m) => m.id === msg.id)) return prev;
          return { ...prev, [convId]: [...list, msg] };
        });
      } else if (event.type === 'chat.delta' && convId) {
        const delta = typeof p.delta === 'string' ? p.delta : '';
        const botName = typeof p.botName === 'string' ? p.botName : undefined;
        const botColor =
          typeof p.botColor === 'string'
            ? (p.botColor as AvatarColor)
            : undefined;
        const botAvatarId =
          typeof p.botAvatarId === 'string'
            ? (p.botAvatarId as BotAvatarId)
            : undefined;
        if (evStreamId !== undefined) {
          latestStreamIdRef.current[convId] = Math.max(
            latestStreamIdRef.current[convId] ?? 0,
            evStreamId
          );
        }
        setStreamingByConv((prev) => {
          const cur = prev[convId];
          if (
            cur?.streamId !== undefined &&
            evStreamId !== undefined &&
            evStreamId < cur.streamId
          ) {
            return prev;
          }
          const resetText =
            cur?.streamId !== undefined &&
            evStreamId !== undefined &&
            evStreamId > cur.streamId;
          return {
            ...prev,
            [convId]: {
              streamId: evStreamId ?? cur?.streamId,
              pendingClientMsgId: cur?.streamId === evStreamId ? cur?.pendingClientMsgId : undefined,
              pending: true,
              text: (resetText ? '' : cur?.text ?? '') + delta,
              botName: botName ?? cur?.botName,
              botColor: botColor ?? cur?.botColor,
              botAvatarId: botAvatarId ?? cur?.botAvatarId,
              toolCalls: resetText ? undefined : cur?.toolCalls,
            },
          };
        });
      } else if (
        (event.type === 'chat.tool_call' ||
          event.type === 'chat.tool_result') &&
        convId
      ) {
        const callId = typeof p.callId === 'string' ? p.callId : '';
        if (!callId) return;
        const settled = settledStreamIdRef.current[convId] ?? 0;
        if (evStreamId !== undefined && evStreamId <= settled) return;
        const allowed = new Set<ChatToolCallInfo['status']>([
          'running',
          'ok',
          'error',
          'timeout',
          'denied',
          'cancelled',
        ]);
        const status =
          typeof p.status === 'string' &&
          allowed.has(p.status as ChatToolCallInfo['status'])
            ? (p.status as ChatToolCallInfo['status'])
            : 'running';
        const call: ChatToolCallInfo = {
          callId,
          serverName:
            typeof p.serverName === 'string' ? p.serverName : '未知服务器',
          toolName: typeof p.toolName === 'string' ? p.toolName : '未知工具',
          status,
          ...(typeof p.durationMs === 'number'
            ? { durationMs: p.durationMs }
            : {}),
          ...(typeof p.resultPreview === 'string'
            ? { resultPreview: p.resultPreview }
            : {}),
          ...(typeof p.errorCode === 'string'
            ? { errorCode: p.errorCode }
            : {}),
          ...(typeof p.startedAt === 'string'
            ? { startedAt: p.startedAt }
            : {}),
        };
        setStreamingByConv((prev) => {
          const cur = prev[convId];
          if (
            cur?.streamId !== undefined &&
            evStreamId !== undefined &&
            evStreamId < cur.streamId
          ) {
            return prev;
          }
          const slot = cur ?? {
            streamId: evStreamId,
            pending: true,
            text: '',
          };
          const existing = slot.toolCalls ?? [];
          const toolCalls = existing.some((item) => item.callId === callId)
            ? existing.map((item) =>
                item.callId === callId ? { ...item, ...call } : item
              )
            : [...existing, call];
          return {
            ...prev,
            [convId]: { ...slot, toolCalls },
          };
        });
      } else if (event.type === 'chat.done' && convId) {
        if (evStreamId !== undefined) {
          settledStreamIdRef.current[convId] = Math.max(
            settledStreamIdRef.current[convId] ?? 0,
            evStreamId
          );
          latestStreamIdRef.current[convId] = Math.max(
            latestStreamIdRef.current[convId] ?? 0,
            evStreamId
          );
        }
        setStreamingByConv((prev) => {
          const cur = prev[convId];
          if (
            cur?.streamId !== undefined &&
            evStreamId !== undefined &&
            evStreamId < cur.streamId
          ) {
            return prev;
          }
          if (cur?.pendingClientMsgId && evStreamId !== undefined && evStreamId === cur.streamId) {
            return { ...prev, [convId]: { ...cur, streamId: undefined, text: '', toolCalls: undefined } };
          }
          const next = { ...prev };
          delete next[convId];
          return next;
        });
        const doneMsg = p.message as ChatMessageDto | null | undefined;
        if (doneMsg) {
          setMessagesByConv((prev) => {
            const list = prev[convId] ?? [];
            if (list.some((m) => m.id === doneMsg.id)) return prev;
            return { ...prev, [convId]: [...list, doneMsg] };
          });
        }
      } else if (event.type === 'chat.stopped' && convId) {
        setStreamingByConv((prev) => {
          const next = { ...prev };
          delete next[convId];
          return next;
        });
      } else if (event.type === 'chat.error' && convId) {
        const latestSeen = latestStreamIdRef.current[convId] ?? 0;
        if (evStreamId !== undefined) {
          settledStreamIdRef.current[convId] = Math.max(
            settledStreamIdRef.current[convId] ?? 0,
            evStreamId
          );
          if (evStreamId < latestSeen) {
            // 过期旧流错误直接丢弃，绝不清除新流或污染错误横幅
            return;
          }
          latestStreamIdRef.current[convId] = evStreamId;
        }
        setStreamingByConv((prev) => {
          const cur = prev[convId];
          if (
            cur?.streamId !== undefined &&
            evStreamId !== undefined &&
            evStreamId < cur.streamId
          ) {
            return prev;
          }
          const next = { ...prev };
          delete next[convId];
          return next;
        });
        setErrorByConv((prev) => ({
          ...prev,
          [convId]: {
            userMessage:
              typeof p.userMessage === 'string'
                ? p.userMessage
                : '助手暂时开小差了，请稍后再试',
            detailMessage:
              typeof p.message === 'string' ? p.message : undefined,
          },
        }));
      } else if (event.type === 'memory.extracted') {
        const payload = event.payload as WsMemoryExtractedPayload | undefined;
        if (payload?.messageId && payload?.memory) {
          setExtractedByMsgId((prev) => {
            const list = prev[payload.messageId] ?? [];
            if (list.some((m) => m.id === payload.memory.id)) return prev;
            return { ...prev, [payload.messageId]: [...list, payload.memory] };
          });
        }
      } else if (event.type === 'memory.updated') {
        const action = p.action;
        const memoryId = typeof p.memoryId === 'string' ? p.memoryId : '';
        const updatedMem = p.memory as MemoryDto | undefined;
        if (memoryId) {
          setExtractedByMsgId((prev) => {
            const next: Record<string, MemoryDto[]> = {};
            for (const [mid, list] of Object.entries(prev)) {
              if (action === 'deleted') {
                const filtered = list.filter((m) => m.id !== memoryId);
                if (filtered.length > 0) next[mid] = filtered;
              } else if (updatedMem) {
                next[mid] = list.map((m) =>
                  m.id === memoryId ? updatedMem : m
                );
              } else {
                next[mid] = list;
              }
            }
            return next;
          });
        }
      } else if (event.type === 'group.collab.state' && convId) {
        const state = event.payload as GroupCollabStateDto;
        collabVersionRef.current[convId] =
          (collabVersionRef.current[convId] ?? 0) + 1;
        setCollabByConv((prev) => ({
          ...prev,
          [convId]: state.status === 'running' ? state : null,
        }));
        if (state.status !== 'running') {
          setStreamingByConv((prev) => {
            const next = { ...prev };
            delete next[convId];
            return next;
          });
        }
      } else if (event.type === 'conversation.mode_changed' && convId) {
        const nextMode = p.groupMode as GroupMode | undefined;
        const nextCoord =
          typeof p.coordinatorBotId === 'string' ? p.coordinatorBotId : null;
        const nextRounds =
          typeof p.maxRounds === 'number' ? p.maxRounds : undefined;
        if (nextMode) {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === convId
                ? {
                    ...c,
                    groupMode: nextMode,
                    coordinatorBotId: nextCoord,
                    maxRounds: nextRounds ?? c.maxRounds,
                  }
                : c
            )
          );
        }
      } else if (event.type === 'conversation.created' && p.conversation) {
        const createdConv = p.conversation as ConversationDto;
        setConversations((prev) =>
          prev.some((c) => c.id === createdConv.id)
            ? prev.map((c) =>
                c.id === createdConv.id
                  ? mergeConversationDto(c, createdConv)
                  : c
              )
            : [createdConv, ...prev]
        );
        // 另一台设备恢复会话时，本机已归档抽屉也要同步移除，避免再次恢复 404
        setArchivedConversations((prev) =>
          prev.filter((c) => c.id !== createdConv.id)
        );
      } else if (event.type === 'conversation.updated' && p.conversation) {
        const updatedConv = p.conversation as ConversationDto;
        setConversations((prev) =>
          prev.some((c) => c.id === updatedConv.id)
            ? prev.map((c) =>
                c.id === updatedConv.id
                  ? mergeConversationDto(c, updatedConv)
                  : c
              )
            : [updatedConv, ...prev]
        );
      } else if (event.type === 'conversation.pin_changed' && convId) {
        const nextPinnedAt =
          typeof p.pinnedAt === 'string' ? p.pinnedAt : null;
        setConversations((prev) =>
          sortConversations(
            prev.map((c) =>
              c.id === convId ? { ...c, pinnedAt: nextPinnedAt } : c
            )
          )
        );
      } else if (event.type === 'conversation.archived' && convId) {
        setConversations((prev) => prev.filter((c) => c.id !== convId));
        setActiveConvId((cur) => (cur === convId ? null : cur));
        if (conversationIdFromPath(window.location.pathname) === convId) {
          navigate('/');
        }
        void refreshArchived();
      } else if (event.type === 'conversation.deleted' && convId) {
        setConversations((prev) => prev.filter((c) => c.id !== convId));
        setArchivedConversations((prev) =>
          prev.filter((c) => c.id !== convId)
        );
        setActiveConvId((cur) => (cur === convId ? null : cur));
        if (conversationIdFromPath(window.location.pathname) === convId) {
          navigate('/');
        }
      } else if (event.type === 'provider.access_changed') {
        void refreshLists();
      } else if (event.type === 'bot.visibility_changed') {
        void refreshLists();
      } else if (
        isOwnerRole &&
        event.type === 'worker.status' &&
        // V5-WIN-02：worker.status 仅表示旧命令行（CLI）通道；桌面本地模式或已选定桌面设备时绝不用它覆盖在线态。
        !desktopWorkerRef.current.localMode &&
        codeStatusSourceRef.current === 'global'
      ) {
        const nextOnline = Boolean(p.online);
        if (!nextOnline) {
          // V5-WIN-02 r11（M3-ENG-09）：离线帧使当前旧 CLI 快照立即失效；保留展示但撤销写入许可。
          revokeConfirmedCodeTarget();
          setCodeStatus((prev) =>
            prev
              ? {
                  ...prev,
                  online: false,
                  agents:
                    (p.agents as Record<
                      keyof CodeWorkspaceStatusDto['agents'],
                      CodeAgentStatusDto
                    >) ?? prev.agents,
                  lastSeenAt:
                    typeof p.lastSeenAt === 'string'
                      ? p.lastSeenAt
                      : prev.lastSeenAt,
                }
              : prev
          );
        } else {
          // 在线帧不直接放行：只触发受统一守卫约束的权威刷新，由 summary + worker-devices 完整确认后再赋许可。
          void refreshCodeWorkspaceRef.current();
        }
      } else if (isOwnerRole && event.type === 'code.session.archived') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
        if (sid) {
          setCodeSessions((prev) => prev.filter((item) => item.id !== sid));
          if (activeCodeSessionId === sid) {
            leaveAttentionVisit();
            setActiveCodeSessionId(null);
            setCodeDraftOpen(true);
          }
          void refreshArchivedCodeSessions().catch(() => undefined);
        }
      } else if (isOwnerRole && event.type === 'code.session.unarchived') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
        if (sid) {
          setArchivedCodeSessions((prev) =>
            prev.filter((item) => item.id !== sid)
          );
          void refreshCodeWorkspace().catch(() => undefined);
        }
      } else if (isOwnerRole && event.type === 'code.session.deleted') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
        if (sid) {
          setCodeSessions((prev) => prev.filter((item) => item.id !== sid));
          setArchivedCodeSessions((prev) =>
            prev.filter((item) => item.id !== sid)
          );
          if (activeCodeSessionId === sid) {
            leaveAttentionVisit();
            setActiveCodeSessionId(null);
            setCodeDraftOpen(true);
          }
        }
      } else if (isOwnerRole && event.type === 'code.agent_activity') {
        const activity = p as unknown as CodeAgentActivityDto;
        if (
          !activity ||
          activity.state === 'idle' ||
          !activity.sessionId
        ) {
          setCodeAgentActivity(null);
        } else {
          setCodeAgentActivity(activity);
        }
      } else if (isOwnerRole && event.type === 'code.queue.updated') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
        const clientMsgId =
          typeof p.clientMsgId === 'string' ? p.clientMsgId : '';
        const status = typeof p.status === 'string' ? p.status : '';
        const error = typeof p.error === 'string' ? p.error : undefined;
        if (
          sid &&
          clientMsgId &&
          (status === 'queued' ||
            status === 'sending' ||
            status === 'sent' ||
            status === 'canceled')
        ) {
          if (wsSubscriptionIdentity && api.isQueueRequestIdentityCurrent(wsSubscriptionIdentity)) {
            applyCodeQueueServerStatus(sid, clientMsgId, status, wsSubscriptionIdentity, error);
          }
        }
      } else if (isOwnerRole && event.type === 'code.session.status') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
        const status = typeof p.status === 'string' ? p.status : '';
        if (sid && status) {
          setCodeSessions((prev) =>
            prev.map((session) =>
              session.id === sid
                ? { ...session, status: status as CodeSessionDto['status'] }
                : session
            )
          );
          setCodeExtraSessions((prev) =>
            prev[sid]
              ? {
                  ...prev,
                  [sid]: {
                    ...prev[sid],
                    status: status as CodeSessionDto['status'],
                  },
                }
              : prev
          );
        }
      } else if (isOwnerRole && event.type === 'code.recovery.updated') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
        const status = typeof p.status === 'string' ? p.status : '';
        if (sid && status) {
          const dto: CodeRecoveryDto = {
            sessionId: sid,
            status: status as CodeRecoveryDto['status'],
            error: typeof p.error === 'string' ? p.error : null,
            accountHash:
              typeof p.accountHash === 'string' ? p.accountHash : null,
            checkedAt: typeof p.checkedAt === 'string' ? p.checkedAt : null,
            ...(typeof p.handoffSummary === 'string'
              ? { handoffSummary: p.handoffSummary }
              : {}),
          };
          const previous = codeRecoverySnapshotRef.current[sid];
          if (shouldVerifyRecoveryUpdate(previous, dto)) {
            void syncCodeRecovery(sid, codeAccountRef.current.version);
          } else {
            applyCodeRecovery(dto);
          }
        }
      } else if (isOwnerRole && event.type === 'code.subagent.updated') {
        const parentSessionId =
          typeof p.parentSessionId === 'string' ? p.parentSessionId : '';
        const run = p.run as CodeSubagentRunDto | undefined;
        if (parentSessionId && run && typeof run.id === 'string') {
          setCodeSubagentsByParent((prev) => {
            const current = prev[parentSessionId] ?? [];
            const index = current.findIndex((item) => item.id === run.id);
            const next =
              index >= 0
                ? current.map((item) => (item.id === run.id ? run : item))
                : [...current, run];
            return { ...prev, [parentSessionId]: next };
          });
        }
      } else if (isOwnerRole && event.type === 'code.subagent.completed') {
        const parentSessionId =
          typeof p.parentSessionId === 'string' ? p.parentSessionId : '';
        if (parentSessionId) {
          void refreshCodeSubagents(parentSessionId);
          void refreshCodeWorkspace();
        }
      } else if (isOwnerRole && event.type === 'code.stream') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
        const kind = typeof p.kind === 'string' ? p.kind : '';
        const content = typeof p.content === 'string' ? p.content : '';
        const eventId = typeof p.eventId === 'string' ? p.eventId : '';
        const seq = typeof p.seq === 'number' ? p.seq : undefined;
        const itemId = typeof p.itemId === 'string' ? p.itemId : undefined;
        const offset = typeof p.offset === 'number' ? p.offset : undefined;
        if (sid) {
          const statusPayload =
            typeof p.payload === 'object' && p.payload
              ? (p.payload as Record<string, unknown>)
              : undefined;
          const queueCode =
            typeof statusPayload?.code === 'string'
              ? statusPayload.code
              : '';
          const runId = typeof p.runId === 'string' ? p.runId : null;
          const clientMsgId =
            typeof statusPayload?.clientMsgId === 'string'
              ? statusPayload.clientMsgId
              : typeof p.clientMsgId === 'string'
                ? p.clientMsgId
                : undefined;
          const trackedQueue = codeAgentQueueRunRef.current[sid];
          const isQueueClosure =
            queueCode === 'AGENT_STARTED' ||
            queueCode === 'AGENT_QUEUE_CANCELLED' ||
            queueCode === 'AGENT_QUEUE_FULL' ||
            queueCode === 'AGENT_QUEUE_EXPIRED';
          const isTerminal = kind === 'done' || kind === 'error';
          const wasRetiredQueueRun = Boolean(
            runId && codeRetiredQueueRunsRef.current[sid]?.has(runId)
          );
          const matchesTrackedTurn = Boolean(
            trackedQueue &&
              (!runId || trackedQueue.runId === runId ||
                (clientMsgId && trackedQueue.clientMsgId === clientMsgId))
          );
          if (isQueueClosure) retireCodeQueueRun(sid, runId);
          if (
            queueCode === 'AGENT_QUEUED' &&
            wasRetiredQueueRun
          ) return;
          const terminalClientMsgId = clientMsgId ??
            (matchesTrackedTurn ? trackedQueue?.clientMsgId : undefined);
          if (isTerminal) {
            codeTerminalVersionRef.current[sid] = (codeTerminalVersionRef.current[sid] ?? 0) + 1;
          }
          if (isTerminal && terminalClientMsgId) {
            const settled = codeSettledMessageIdsRef.current[sid] ?? new Set<string>();
            settled.add(terminalClientMsgId);
            if (settled.size > 100) {
              const oldest = settled.values().next().value;
              if (oldest) settled.delete(oldest);
            }
            codeSettledMessageIdsRef.current[sid] = settled;
          }
          if (
            isTerminal && runId && trackedQueue && trackedQueue.runId !== runId &&
            wasRetiredQueueRun
          ) {
            // 已被新轮次替换的旧终态不能清掉新轮次正文或触发其队列派发。
            return;
          }
          if (
            isQueueClosure &&
            ((trackedQueue?.runId && runId && trackedQueue.runId !== runId) ||
              (trackedQueue?.clientMsgId && clientMsgId &&
                trackedQueue.clientMsgId !== clientMsgId))
          ) {
            // Hub 仍可能广播旧轮次的终态，不能让它结束当前排队轮次。
            return;
          }
          if (queueCode === 'AGENT_QUEUED') {
            if (
              trackedQueue?.seq !== undefined &&
              seq !== undefined &&
              seq < trackedQueue.seq
            ) return;
            codeAgentQueueRunRef.current[sid] = { runId, clientMsgId, seq };
            const position =
              typeof statusPayload?.position === 'number'
                ? statusPayload.position
                : 1;
            const queueLength =
              typeof statusPayload?.queueLength === 'number'
                ? statusPayload.queueLength
                : 1;
            setCodeAgentQueueBySession((prev) => ({
              ...prev,
              [sid]: { position, queueLength },
            }));
            setCodeErrorBySession((prev) => ({ ...prev, [sid]: null }));
          } else if (isQueueClosure) {
            if (queueCode === 'AGENT_STARTED') {
              // 开始后仍保存轮次归属，防止旧排队项的迟到终态误结束它。
              codeAgentQueueRunRef.current[sid] = { runId, clientMsgId, seq };
            } else {
              delete codeAgentQueueRunRef.current[sid];
            }
            setCodeAgentQueueBySession((prev) => {
              if (!(sid in prev)) return prev;
              const next = { ...prev };
              delete next[sid];
              return next;
            });
            if (
              kind === 'error' &&
              (queueCode === 'AGENT_QUEUE_FULL' ||
                queueCode === 'AGENT_QUEUE_EXPIRED')
            ) {
              // 队满和过期都是终态，不应继续显示“运行中”。
              setCodeSessions((prev) =>
                prev.map((session) =>
                  session.id === sid ? { ...session, status: 'failed' } : session
                )
              );
              setCodeExtraSessions((prev) => {
                const session = prev[sid];
                return session
                  ? { ...prev, [sid]: { ...session, status: 'failed' } }
                  : prev;
              });
              setCodeErrorBySession((prev) => ({
                ...prev,
                [sid]: queueCode === 'AGENT_QUEUE_FULL'
                  ? 'agy 队列已满，前面还有 5 个任务等待，请稍后再试。'
                  : '等待超时，已取消，请重新发送。',
              }));
            }
          } else if (isTerminal && matchesTrackedTurn) {
            // 普通终态也要释放当前排队身份；缺 runId 的旧帧沿用当前身份。
            delete codeAgentQueueRunRef.current[sid];
            setCodeAgentQueueBySession((prev) => {
              if (!(sid in prev)) return prev;
              const next = { ...prev };
              delete next[sid];
              return next;
            });
          }
          // 持久事件按 eventId/seq 去重后缓存，供计划/用量/子代理/回退提示展示
          if (
            eventId &&
            kind !== 'text' &&
            kind !== 'thought' &&
            kind !== 'done' &&
            kind !== 'error'
          ) {
            setCodeRuntimeEventsBySession((prev) => {
              const list = prev[sid] ?? [];
              if (list.some((item) => item.eventId === eventId)) return prev;
              const nextEvent: CodeStreamEventDto = {
                sessionId: sid,
                seq: seq ?? (list[list.length - 1]?.seq ?? 0) + 1,
                eventId,
                kind: kind as CodeStreamEventDto['kind'],
                content: content || undefined,
                title:
                  typeof p.title === 'string' ? p.title : undefined,
                targetPath:
                  typeof p.targetPath === 'string' ? p.targetPath : undefined,
                diffText:
                  typeof p.diffText === 'string' ? p.diffText : undefined,
                commandText:
                  typeof p.commandText === 'string' ? p.commandText : undefined,
                payload:
                  typeof p.payload === 'object' && p.payload
                    ? (p.payload as Record<string, unknown>)
                    : undefined,
                runId: typeof p.runId === 'string' ? p.runId : null,
                providerItemId:
                  typeof p.providerItemId === 'string' ? p.providerItemId : null,
                parentId:
                  typeof p.parentId === 'string' ? p.parentId : null,
                timestamp:
                  typeof p.timestamp === 'string'
                    ? p.timestamp
                    : new Date().toISOString(),
              };
              return {
                ...prev,
                [sid]: [...list, nextEvent].sort((a, b) => a.seq - b.seq),
              };
            });
          }
          if (kind === 'capability_update') {
            const snapshot =
              typeof p.payload === 'object' && p.payload
                ? (p.payload as CodeSessionDto['capabilitySnapshot'])
                : null;
            if (snapshot) {
              setCodeSessions((prev) =>
                prev.map((session) =>
                  session.id === sid
                    ? { ...session, capabilitySnapshot: snapshot }
                    : session
                )
              );
            }
          } else if (kind === 'text') {
            const state = codeStreamPartsRef.current[sid] ?? createStreamTextState();
            const next = applyStreamTextPart(state, {
              content,
              itemId,
              offset,
            });
            codeStreamPartsRef.current[sid] = next;
            setCodeStreamBySession((prev) => ({
              ...prev,
              [sid]: streamTextOf(next),
            }));
          } else if (kind === 'thought') {
            setCodeThoughtBySession((prev) => ({
              ...prev,
              [sid]: (prev[sid] ?? '') + content,
            }));
          } else if (kind === 'done' || kind === 'error') {
            delete codeStreamPartsRef.current[sid];
            setCodeStreamBySession((prev) => {
              const next = { ...prev };
              delete next[sid];
              return next;
            });
            setCodeThoughtBySession((prev) => {
              const next = { ...prev };
              delete next[sid];
              return next;
            });
            void api
              .listCodeMessages(sid)
              .then((res) =>
                setCodeMessagesBySession((prev) => ({
                  ...prev,
                  [sid]: Array.isArray(res?.items) ? res.items : [],
                }))
              )
              .catch(() => undefined);
            void api
              .listCodeSessionEvents(sid, 0, 500)
              .then((replay) =>
                setCodeRuntimeEventsBySession((prev) => ({
                  ...prev,
                  [sid]: Array.isArray(replay?.items) ? replay.items : [],
                }))
              )
              .catch(() => undefined);
            void refreshCodeSources(sid);
            void refreshCodeWorkspace();
            // S3：当前轮次正常结束后按 FIFO 自动发送排队队首（失败不自动重投）
            // V5-WIN-02 r10（M3-SPEC-09）：自动发送前先核对会话实际归属与当前目标许可，防历史会话借用他机许可。
            if (
              wsSubscriptionIdentity &&
              api.isQueueRequestIdentityCurrent(wsSubscriptionIdentity) &&
              resolveCodeSessionWriteGate(sid).ok
            ) {
              void flushQueuedCodeSend(sid, wsSubscriptionIdentity, { retrySync: true });
            }
          }
        }
      } else if (isOwnerRole && event.type === 'code.session_ref') {
        const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
        const ref =
          typeof p.externalSessionRef === 'string'
            ? p.externalSessionRef
            : null;
        if (sid && ref) {
          setCodeSessions((prev) =>
            prev.map((s) =>
              s.id === sid ? { ...s, externalSessionRef: ref } : s
            )
          );
        }
      } else if (isOwnerRole && !explicitAttentionDeniedRef.current && event.type === 'code.question.requested') {
        const question = p as unknown as CodeQuestionDto;
        if (question?.id && question.codeSessionId && !hasSourceCardClass(question)) {
          // 实时帧缺分类时不把它当作活动提问，交给真实接口重新核验。
          void refreshCodeSources(question.codeSessionId);
        } else if (question?.id && question.codeSessionId && !codeSourceReadRef.current.settledQuestions.has(question.id)) {
          setCodeQuestionsBySession((prev) => {
            const list = prev[question.codeSessionId] ?? [];
            if (list.some((item) => item.id === question.id)) return prev;
            return {
              ...prev,
              [question.codeSessionId]: [question, ...list],
            };
          });
          notifyCodeAttention('question', question.codeSessionId, question.id);
        }
      } else if (isOwnerRole && event.type === 'code.question.answered') {
        const question = p as unknown as CodeQuestionDto;
        if (question?.id && question.codeSessionId) {
          codeSourceReadRef.current.settledQuestions.add(question.id);
          setCodeQuestionsBySession((prev) => {
            const list = prev[question.codeSessionId] ?? [];
            return {
              ...prev,
              [question.codeSessionId]: list.map((item) =>
                item.id === question.id ? question : item
              ),
            };
          });
        }
      } else if (isOwnerRole && event.type === 'code.question.closed') {
        // S4：停止会话 / 目标电脑断线时，提问卡与审批卡同时失效
        const questionId =
          typeof p.questionId === 'string' ? p.questionId : '';
        const closedSid =
          typeof p.codeSessionId === 'string' ? p.codeSessionId : '';
        const closedReason =
          typeof p.closedReason === 'string' && p.closedReason.trim()
            ? p.closedReason
            : '会话已结束，提问失效';
        if (questionId && closedSid) {
          codeSourceReadRef.current.settledQuestions.add(questionId);
          setCodeQuestionsBySession((prev) => {
            const list = prev[closedSid] ?? [];
            return {
              ...prev,
              [closedSid]: list.map((item) =>
                item.id === questionId
                  ? { ...item, status: 'closed', closedReason }
                  : item
              ),
            };
          });
        }
      } else if (isOwnerRole && !explicitAttentionDeniedRef.current && event.type === 'code.approval.requested') {
        const approval = p.approval as CodeApprovalDto | undefined;
        if (approval?.id && !hasSourceCardClass(approval)) {
          // 实时帧缺分类时不把它当作活动审批，交给真实接口重新核验。
          void refreshCodeSources(approval.codeSessionId);
        } else if (approval?.id && !codeSourceReadRef.current.settledApprovals.has(approval.id)) {
          setCodeApprovals((prev) =>
            prev.some((a) => a.id === approval.id) ? prev : [approval, ...prev]
          );
          setCodeSessions((prev) =>
            prev.map((s) =>
              s.id === approval.codeSessionId
                ? { ...s, status: 'waiting_approval' }
                : s
            )
          );
          notifyCodeAttention('approval', approval.codeSessionId, approval.id);
        }
      } else if (isOwnerRole && event.type === 'code.approval.delivery') {
        const approvalId =
          typeof p.approvalId === 'string' ? p.approvalId : '';
        const deliveryStatus =
          p.deliveryStatus === 'received' ||
          p.deliveryStatus === 'submitted' ||
          p.deliveryStatus === 'stale'
            ? p.deliveryStatus
            : null;
        if (approvalId && deliveryStatus) {
          setCodeApprovals((prev) =>
            prev.map((a) =>
              a.id === approvalId
                ? {
                    ...a,
                    deliveryStatus,
                    receivedAt:
                      typeof p.receivedAt === 'string'
                        ? p.receivedAt
                        : a.receivedAt,
                  }
                : a
            )
          );
        }
      } else if (isOwnerRole && event.type === 'code.approval.resolved') {
        const approvalId =
          typeof p.approvalId === 'string' ? p.approvalId : '';
        const nextStatus = p.status as CodeApprovalStatus | undefined;
        const resolvedSid =
          typeof p.codeSessionId === 'string'
            ? p.codeSessionId
            : typeof p.sessionId === 'string'
              ? p.sessionId
              : '';
        if (approvalId && nextStatus) {
          if (nextStatus !== 'pending') codeSourceReadRef.current.settledApprovals.add(approvalId);
          setCodeApprovals((prev) =>
            prev.map((a) =>
              a.id === approvalId
                ? {
                    ...a,
                    status: nextStatus,
                    closedReason:
                      typeof p.reason === 'string' ? p.reason : a.closedReason,
                  }
                : a
            )
          );
          if (resolvedSid) {
            const nextSessionStatus =
              nextStatus === 'interrupted_offline'
                ? 'interrupted_offline'
                : nextStatus === 'aborted'
                  ? 'aborted'
                  : 'running';
            setCodeSessions((prev) =>
              prev.map((s) =>
                s.id === resolvedSid ? { ...s, status: nextSessionStatus } : s
              )
            );
            if (
              nextSessionStatus === 'aborted' ||
              nextSessionStatus === 'interrupted_offline'
            ) {
              setCodeConcurrentBySession((prev) => {
                const next = { ...prev };
                delete next[resolvedSid];
                return next;
              });
            }
          }
          // 「总是允许」或撤销规则后同步刷新规则摘要与规则弹窗
          void refreshCodeRules();
        }
      } else if (isOwnerRole && event.type === 'backup.failed') {
        const msg =
          typeof p.userMessage === 'string' && p.userMessage.trim()
            ? p.userMessage
            : '异地加密备份失败，请前往中枢设置排查存储配置（本地数据未受影响）';
        const detail =
          typeof p.errorDetail === 'string' ? p.errorDetail : undefined;
        setBackupFailedAlert({ message: msg, detail });
      }
    });
    return () => {
      clearTimeout(sourceTimer);
      stop();
    };
  }, [
    userId,
    isOwnerRole,
    api,
    subscribeWs,
    refreshLists,
    refreshArchived,
    refreshCodeWorkspace,
    refreshCodeSources,
    refreshCodeRules,
    refreshArchivedCodeSessions,
    resolveCodeSessionWriteGate,
    activeCodeSessionId,
    navigate,
    flushQueuedCodeSend,
    applyCodeQueueServerStatus,
    applyCodeRecovery,
    shouldVerifyRecoveryUpdate,
    syncCodeRecovery,
    refreshCodeSubagents,
    retireCodeQueueRun,
    notifyCodeAttention,
    leaveAttentionVisit,
    observeAttentionContext,
    activeQueueIdentityKey,
    captureCurrentQueueIdentity,
    revokeConfirmedCodeTarget,
  ]);

  // M1 S4：重连/回前台后先拉状态快照，再按 seq 补事件与待决卡；对账期间置 syncing 暂停发送
  const reconcileCodeSession = useCallback(
    async (sessionId: string, originIdentity: QueueRequestIdentity | null = null) => {
      const queueIdentity =
        originIdentity && api.isQueueRequestIdentityCurrent(originIdentity)
          ? originIdentity
          : getAcceptedQueueIdentity(sessionId);
      if (!queueIdentity) return;
      setWsSyncing(true);
      // 断线期间可能已经结清；重新核验前不继续暴露缓存的可操作卡。
      codeSourceReadRef.current.epoch += 1;
      setCodeApprovals((previous) => previous.filter((item) => item.codeSessionId !== sessionId || item.status !== 'pending'));
      setCodeQuestionsBySession((previous) => ({ ...previous, [sessionId]: [] }));
      // 队列恢复不依赖会话状态接口，避免单个请求失败阻断队列对账。
      const queueSync = hydrateQueuedCodeSend(sessionId, queueIdentity);
      try {
        const state = await api.getCodeSessionState(sessionId);
        setCodeSessions((prev) =>
          prev.map((session) =>
            session.id === sessionId
              ? {
                  ...session,
                  status: state.session.status,
                  ...(state.session.archivedAt
                    ? { archivedAt: state.session.archivedAt }
                    : {}),
                }
              : session
          )
        );
        const cached = codeRuntimeEventsRef.current[sessionId] ?? [];
        const lastSeq = cached.reduce(
          (max, item) => Math.max(max, item.seq ?? 0),
          0
        );
        const [replay, messages] = await Promise.all([
          api.listCodeSessionEvents(sessionId, lastSeq, 500),
          api.listCodeMessages(sessionId),
          refreshCodeSources(sessionId),
        ]);
        if (replay.items.length > 0) {
          setCodeRuntimeEventsBySession((prev) => {
            const list = prev[sessionId] ?? [];
            const seen = new Set(list.map((item) => item.eventId));
            const merged = [...list];
            for (const item of replay.items) {
              if (!seen.has(item.eventId)) {
                seen.add(item.eventId);
                merged.push(item);
              }
            }
            merged.sort((a, b) => a.seq - b.seq);
            return { ...prev, [sessionId]: merged };
          });
        }
        setCodeMessagesBySession((prev) => ({
          ...prev,
          [sessionId]: Array.isArray(messages.items) ? messages.items : [],
        }));
      } catch {
        // 对账失败不阻塞浏览；下一次 online/回前台会重试
      } finally {
        await queueSync;
        setWsSyncing(false);
      }
    },
    [api, getAcceptedQueueIdentity, hydrateQueuedCodeSend, setWsSyncing, refreshCodeSources]
  );

  useEffect(() => {
    if (!isOwnerRole) {
      pauseAllQueuedCodeSend();
      return;
    }
    const wsStateIdentity = captureCurrentQueueIdentity();
    return subscribeWsState((state) => {
      if (state === 'offline' || state === 'connecting') {
        pauseAllQueuedCodeSend();
        return;
      }
      const restored = resumeQueuedCodeSend();
      const sessionId = codeViewRef.current.sessionId;
      if (restored && sessionId && wsStateIdentity && api.isQueueRequestIdentityCurrent(wsStateIdentity)) {
        void reconcileCodeSession(sessionId, wsStateIdentity);
      }
    });
  }, [
    api,
    isOwnerRole,
    activeQueueIdentityKey,
    captureCurrentQueueIdentity,
    subscribeWsState,
    reconcileCodeSession,
    pauseAllQueuedCodeSend,
    resumeQueuedCodeSend,
  ]);

  useEffect(() => {
    if (!userId || !isOwnerRole) return;
    const onVisible = () => {
      const view = codeViewRef.current;
      if (document.visibilityState !== 'visible' || !view.sessionId || view.draftOpen) return;
      const sessionId = view.sessionId;
      codeSourceReadRef.current.epoch += 1;
      setCodeApprovals((previous) => previous.filter((item) => item.codeSessionId !== sessionId || item.status !== 'pending'));
      setCodeQuestionsBySession((previous) => ({ ...previous, [sessionId]: [] }));
      void refreshCodeSources(sessionId);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [userId, isOwnerRole, refreshCodeSources]);

  const sidebarItems = useMemo<SidebarItem[]>(() => {
    const items: SidebarItem[] = [];
    if (isOwnerRole) {
      const pendingBySession = new Map<string, number>();
      for (const a of codeApprovals) {
        if (a.status === 'pending') {
          pendingBySession.set(
            a.codeSessionId,
            (pendingBySession.get(a.codeSessionId) ?? 0) + 1
          );
        }
      }
      for (const s of codeSessions) {
        const pendingCnt = pendingBySession.get(s.id) ?? 0;
        if (pendingCnt > 0) {
          items.push({
            id: `code:${s.id}`,
            title: s.title,
            subtitle: `${pendingCnt} 条敏感改动待审批`,
            attention: true,
            group: 'code_pending',
            mode: 'code',
          });
        } else {
          items.push({
            id: `code:${s.id}`,
            title: s.title,
            subtitle: `${s.projectName ?? 'Code'} · ${s.status === 'running' ? '执行中' : '就绪'}`,
            group: 'active',
            mode: 'code',
          });
        }
      }
    }

    for (const c of conversations) {
      const dmBot = c.members.find((m) => m.memberType === 'bot');
      const groupBots =
        c.kind === 'group'
          ? c.members
              .filter((m) => m.memberType === 'bot')
              .map((m) => ({
                id: m.id,
                name: m.name,
                avatarColor: m.avatarColor,
                avatarId: m.avatarId,
              }))
          : undefined;
      items.push({
        id: c.id,
        title: c.title,
        subtitle:
          c.kind === 'group'
            ? `模式 ${c.groupMode} · ${c.members.length} 成员`
            : dmBot
              ? dmBot.name
              : c.modelName
                ? c.modelName
                : 'AI 助手单聊',
        kind: c.kind,
        pinnedAt: c.pinnedAt ?? null,
        groupBots,
        group: 'chat',
        mode: 'chat',
      });
    }
    return items;
  }, [conversations, isOwnerRole, codeSessions, codeApprovals]);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConvId) ?? null,
    [conversations, activeConvId]
  );

  // S11/DR-03：单聊显式选择读取本机文件的目标电脑；目标只随所选会话保存，身份切换同帧清空。
  // 纯 Web/未带 sid 的主人也拥有稳定的主人身份键；退出、换号、切服或权限代变化立即换键清场。
  const chatTargetIdentityKey =
    isOwnerRole && userId
      ? JSON.stringify([
          authApiBase,
          authServiceGeneration,
          loginInstanceId ?? '',
          authGeneration,
          userId,
          user?.role ?? '',
          tokenContext.sid ?? '',
          tokenContext.dataEpoch ?? '',
        ])
      : null;
  const chatWorkerTarget = useChatWorkerTarget({
    identityKey: chatTargetIdentityKey,
    role: user?.role ?? null,
    conversationId:
      activeConversation?.kind === 'dm' ? activeConversation.id : null,
    api,
    localInstallId: localWorkerInstallId,
    fallbackNode: effectiveCodeStatus
      ? {
          nodeId: effectiveCodeStatus.nodeId,
          hostname: effectiveCodeStatus.hostname,
          online: effectiveCodeStatus.online,
        }
      : null,
  });
  const chatWorkerTargetRef = useRef(chatWorkerTarget);
  chatWorkerTargetRef.current = chatWorkerTarget;

  const closeCodeAttention = useCallback(() => {
    attentionNavigation.current += 1;
    if (stagedAttentionVisit.current) {
      codeAttention.cancelVisit();
      stagedAttentionVisit.current = null;
    }
    setCodeInboxOwner(null);
    if (directAttention) navigate('/code');
  }, [directAttention, navigate, codeAttention.cancelVisit]);

  const openAttentionSession = async (item: CodeAttentionEventDto) => {
    notificationNavigationRef.current = false;
    const visit = stagedAttentionVisit.current;
    if (!visit || visit.sessionId !== item.sessionId) return;
    const navigation = ++attentionNavigation.current;
    const originPath = pathnameRef.current;
    const accountVersion = codeAccountRef.current.version;
    const viewVersion = codeViewRef.current.version;
    const current = () => stagedAttentionVisit.current === visit && !visit.controller.signal.aborted &&
      api.isRequestIdentityCurrent(visit.identity) && attentionNavigation.current === navigation &&
      pathnameRef.current === originPath &&
      codeAccountRef.current.version === accountVersion && codeViewRef.current.version === viewVersion;
    try {
      if (!current()) return;
      const { parent: session } = await api.getCodeLineage(item.sessionId, visit.identity);
      if (!current()) return;
      if (session?.id !== item.sessionId || session.archivedAt) {
        codeAttention.cancelVisit();
        stagedAttentionVisit.current = null;
        void codeAttention.refreshView();
        showToast('无法打开原会话', '请检查会话是否仍可访问后重试');
        return;
      }
      recordAcceptedQueueSessions([session.id], captureCurrentQueueIdentity());
      setCodeExtraSessions((previous) => ({ ...previous, [session.id]: session }));
      stagedAttentionVisit.current = null;
      closeCodeAttention();
      attentionVisitRef.current = visit;
      setAttentionVisit(visit);
      setCodeDraftOpen(false);
      setActiveCodeSessionId(session.id);
      navigate('/code');
      setAttentionTarget(item);
    } catch {
      if (!current()) return;
      codeAttention.cancelVisit();
      stagedAttentionVisit.current = null;
      void codeAttention.refreshView();
      showToast('无法打开原会话', '请检查会话是否仍可访问后重试');
    }
  };

  /**
   * S24：通知点击按绑定阶段处理——
   * 1) 恢复中/等待权限代：暂存最近一次点击，权威绑定核验后只消费一次；
   * 2) 家人/未登录/无效绑定：只给「通知已失效」安全落点反馈，零原卡/lineage/通知计数读取、零写；
   * 3) 主人已确认绑定：解析不透明引用 → lineage → 按当前身份核实精确原来源与 S18 分类（active）→
   *    进入工作台；只有被点中的有效原卡在 DOM 实际渲染后才提示「已打开待处理事项」；
   *    精确原卡为空/归档/失活/失配一律安全退回 /code/attention 并提示「通知已失效」，全程零自动写。
   */
  notificationClickHandlerRef.current = (payload: NotificationClickPayload, frozenClickInput?: AttentionClickInput | null) => {
    // S22 第 31 轮：在任何 await 之前同步冻结同归属的点击前证据（水位四字段 + 已缓存 intake/归属键）；
    // 暂存点击沿用接收瞬间的冻结输入，消费时绝不重新采样更高水位。
    // S22 第 32 轮：冻结只读本地内存证据、零网络 I/O；能力刷新只在核验原卡有效且可读后由 beginVisit 按需触发，
    // 失效或无映射通知点击在核验前不发出任何 /visits*（含 GET /visits/capability）请求。
    const clickInput = frozenClickInput !== undefined ? frozenClickInput : codeAttention.captureClickInput();
    const phase = notificationBindingPhaseRef.current;
    if (phase === 'hydrating' || phase === 'awaiting') {
      notificationPendingClickRef.current = { payload, clickInput }; // 暂存一次，绑定核验后消费原冻结输入
      return;
    }
    const binding = notificationBindingRef.current;
    if (!isOwnerRole || !userId || phase !== 'ready' || !binding) {
      returnFromNotificationToAuthorized(
        isOwnerRole ? '当前登录无法查看原事项，已返回待处理列表。' : '当前账号无法查看原通知事项，已返回首页。'
      );
      return;
    }
    const resolved = resolveNotificationTarget(payload.targetRef, binding);
    if (!resolved.ok || (payload.kind && normalizeNotificationKind(payload.kind) !== resolved.target.kind)) {
      returnFromNotificationToAuthorized('原通知引用已失效，已返回待处理列表。');
      return;
    }
    const target = resolved.target;
    const identity = api.captureRequestIdentity();
    if (!identity || !api.isRequestIdentityCurrent(identity)) {
      returnFromNotificationToAuthorized('当前登录状态已变化，请重新查看待处理事项。');
      return;
    }
    const lifecycleEpoch = notificationLifecycleRef.current.epoch;
    const bindingKeyAtStart = notificationBindingKey(binding);
    const clickController = new AbortController();
    notificationClickControllerRef.current?.abort();
    notificationClickControllerRef.current = clickController;
    const stillCurrent = () => !clickController.signal.aborted &&
      notificationLifecycleRef.current.epoch === lifecycleEpoch &&
      api.isRequestIdentityCurrent(identity) &&
      notificationBindingPhaseRef.current === 'ready' &&
      notificationBindingRef.current !== null &&
      notificationBindingKey(notificationBindingRef.current) === bindingKeyAtStart;
    void (async () => {
      try {
        const { parent: session } = await api.getCodeLineage(target.sessionId, identity);
        if (!stillCurrent()) return;
        if (!session || session.id !== target.sessionId || session.archivedAt) {
          returnFromNotificationToAuthorized('原会话已归档或无法访问，已返回待处理列表。');
          return;
        }
        // 精确原来源按当前身份读取并核对 S18 分类：缺分类只允许一次重取，空/历史/失活一律按通知失效处理。
        let sourceOutcome: 'active' | 'inactive' | 'missing' | 'unclassified' = 'unclassified';
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const items = target.kind === 'approval'
            ? (await api.listCodeApprovals({ sessionId: target.sessionId, sourceId: target.itemId })).items
            : (await api.listCodeQuestions(target.sessionId, undefined, target.itemId)).items;
          if (!stillCurrent()) return;
          const match = (items ?? []).find((item) => item.id === target.itemId && item.codeSessionId === target.sessionId);
          if (!match) {
            sourceOutcome = 'missing';
            break;
          }
          if (!hasSourceCardClass(match)) continue;
          sourceOutcome = match.cardClass === 'active' ? 'active' : 'inactive';
          break;
        }
        if (!stillCurrent()) return;
        if (sourceOutcome !== 'active') {
          returnFromNotificationToAuthorized('原事项已失效或无法访问，已返回待处理列表。');
          return;
        }
        attentionNavigation.current += 1;
        codeAttention.cancelVisit();
        const snapshot: NotificationAttentionSnapshot | null = target.revision !== null &&
          binding.apiBase === getApiBaseUrl()
          ? { revision: target.revision, ownerId: userId, sessionId: target.sessionId, apiBase: binding.apiBase }
          : null;
        const selectedTarget: CodeAttentionEventDto = {
          id: target.itemId,
          sessionId: target.sessionId,
          kind: target.kind,
          title: target.kind === 'approval' ? '有新的审批等待处理' : '有新的提问等待回答',
          sourceId: target.itemId,
          occurredAt: '',
          readAt: null,
          ignoredAt: null,
        };
        // S22 第 31 轮：把目标原卡身份与工作台显示门槛绑定进 selected；自动标读须等工作台第二次查询确认并呈现活动原卡。
        const visit = codeAttention.beginVisit(target.sessionId, undefined, snapshot, {
          selected: selectedTarget, sourceGate: 'workbench', clickInput,
        });
        if (!visit) {
          returnFromNotificationToAuthorized('当前无法打开原事项，已返回待处理列表。');
          return;
        }
        notificationNavigationRef.current = true;
        stagedAttentionVisit.current = null;
        attentionVisitRef.current = visit;
        setAttentionVisit(visit);
        setCodeInboxOwner(null);
        setCodeDraftOpen(false);
        setCodeExtraSessions((previous) => ({ ...previous, [session.id]: session }));
        setActiveCodeSessionId(session.id);
        setAttentionTarget(selectedTarget);
        setAttentionSourceGate({ targetId: target.itemId, sessionId: target.sessionId, kind: target.kind, status: 'pending' });
        // 成功提示等被点中的活动原卡在工作台 DOM 实际渲染后再给（见下方确认 effect）。
        notificationRenderPendingRef.current = {
          targetId: target.itemId,
          kind: target.kind,
          sessionId: target.sessionId,
        };
        navigate('/code');
        void refreshCodeWorkspace();
      } catch {
        if (!stillCurrent()) return;
        returnFromNotificationToAuthorized('原事项无法访问，已返回待处理列表。');
      }
    })();
  };

  // S24：被点中的有效原卡在工作台 DOM 实际渲染后才确认「已打开待处理事项」；渲染前转为失效则安全退回。
  useEffect(() => {
    const pending = notificationRenderPendingRef.current;
    if (!pending || pathname !== '/code' || activeCodeSessionId !== pending.sessionId) return;
    // S22 第 31 轮：通知直达必须等工作台第二次查询确认活动原卡后才允许提示成功与自动标读。
    if (attentionVisit?.sourceGate === 'workbench' && attentionSourceGateState?.status !== 'confirmed') return;
    const rows: Array<{ id: string; cardClass?: string }> = pending.kind === 'approval'
      ? codeApprovals
      : codeQuestionsBySession[pending.sessionId] ?? [];
    const row = rows.find((item) => item.id === pending.targetId);
    if (!row || row.cardClass !== 'active') return;
    const attribute = pending.kind === 'approval' ? 'data-code-approval-id' : 'data-code-question-id';
    const rendered = Array.from(document.querySelectorAll(`[${attribute}]`))
      .some((element) => element.getAttribute(attribute) === pending.targetId);
    if (!rendered) return;
    notificationRenderPendingRef.current = null;
    const autoReadPlanned = Boolean(attentionVisit?.evidence?.intake && attentionVisit.evidence.automaticRead);
    const detail = notificationOpenDetail(autoReadPlanned, codeAttention.visitSync, attentionVisit?.id ?? null);
    const toastId = showToast('已打开待处理事项', detail);
    notificationOpenToastRef.current = { toastId, visitId: attentionVisit?.id ?? null };
  }, [pathname, activeCodeSessionId, codeApprovals, codeQuestionsBySession, attentionTarget, attentionVisit,
    attentionSourceGateState, codeAttention.preparation, codeAttention.visitSync, showToast]);

  // S22 第 31 轮：已弹出的成功提示跟随真实自动标读结果更新，自动标读发生时不再固定声称「未自动标为已读」。
  useEffect(() => {
    const tracked = notificationOpenToastRef.current;
    if (!tracked || !toast || toast.id !== tracked.toastId) return;
    if (!attentionVisit || attentionVisit.id !== tracked.visitId) return;
    const autoReadPlanned = Boolean(attentionVisit.evidence?.intake && attentionVisit.evidence.automaticRead);
    if (!autoReadPlanned) return;
    const detail = notificationOpenDetail(true, codeAttention.visitSync, attentionVisit.id);
    if (toast.detail === detail) return;
    const toastId = showToast('已打开待处理事项', detail);
    notificationOpenToastRef.current = { toastId, visitId: attentionVisit.id };
  }, [toast, attentionVisit, codeAttention.visitSync, showToast]);

  /** S7：手机端 Code 顶部紧凑面包屑（项目 / 会话标题 / 锁定 / 主机状态） */
  const codeMobileSession = activeCodeSessionId
    ? codeSessions.find((session) => session.id === activeCodeSessionId) ?? null
    : null;
  const codeMobileProjectName =
    codeMobileSession?.projectName ??
    effectiveCodeStatus?.projects?.find((project) => project.id === codeDraftProjectId)
      ?.name ??
    effectiveCodeStatus?.projects?.[0]?.name ??
    '工作区';
  const codeMobileTitle =
    codeMobileSession && !codeDraftOpen ? codeMobileSession.title : '新会话';
  const activeConvKind = activeConversation?.kind ?? null;
  const activeBareModelName =
    activeConversation &&
    activeConversation.kind === 'dm' &&
    !activeConversation.members.some((m) => m.memberType === 'bot')
      ? activeConversation.modelName ?? null
      : null;
  // 裸模型没测过识图（或权限被撤销）时先关掉附图入口；服务端还会再拦一次
  const activeAllowImages = activeBareModelName
    ? bareModels.some(
        (m) =>
          m.providerId === activeConversation?.providerId &&
          m.modelName === activeBareModelName &&
          m.vision === 'yes'
      )
    : true;

  // 仅在切换群聊会话时拉取活跃协作状态，并按版本号丢弃晚到响应避免覆盖实时 WS 进度
  useEffect(() => {
    if (!userId || !activeConvId || activeConvKind !== 'group') {
      return;
    }
    const targetConvId = activeConvId;
    const reqVersion = (collabVersionRef.current[targetConvId] ?? 0) + 1;
    collabVersionRef.current[targetConvId] = reqVersion;
    let active = true;
    api
      .getConversationCollab(targetConvId)
      .then((res) => {
        if (!active || collabVersionRef.current[targetConvId] !== reqVersion) {
          return;
        }
        setCollabByConv((prev) => ({
          ...prev,
          [targetConvId]: res?.active ?? null,
        }));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api, userId, activeConvId, activeConvKind]);

  // 多会话不再复用，创建入口需要防抖，避免双击产生两条重复会话
  const creatingConversationRef = useRef(false);

  const openConversation = (conv: ConversationDto) => {
    setConversations((prev) =>
      prev.some((c) => c.id === conv.id) ? prev : [conv, ...prev]
    );
    setActiveConvId(conv.id);
    setNewConversationOpen(false);
    setNewConversationError(null);
    navigate(`/chat/${conv.id}`);
  };

  const handleOpenBotDm = async (bot: BotDto) => {
    if (creatingConversationRef.current) return;
    creatingConversationRef.current = true;
    try {
      setNewConversationError(null);
      const conv = await api.createConversation({
        kind: 'dm',
        memberUserIds: [],
        botIds: [bot.id],
      });
      openConversation(conv);
    } catch (err) {
      const message =
        err instanceof ApiClientError
          ? err.userMessage
          : '打开对话失败，请稍后重试';
      if (newConversationOpen) {
        setNewConversationError(message);
      } else if (activeConvId) {
        setErrorByConv((prev) => ({
          ...prev,
          [activeConvId]:
            err instanceof ApiClientError
              ? { userMessage: err.userMessage, detailMessage: err.message }
              : { userMessage: '打开对话失败，请稍后重试' },
        }));
      }
    } finally {
      creatingConversationRef.current = false;
    }
  };

  const handleOpenModelDm = async (model: BareModelOption) => {
    if (creatingConversationRef.current) return;
    creatingConversationRef.current = true;
    try {
      setNewConversationError(null);
      const conv = await api.createConversation({
        kind: 'dm',
        memberUserIds: [],
        botIds: [],
        providerId: model.providerId,
        modelName: model.modelName,
      });
      openConversation(conv);
    } catch (err) {
      setNewConversationError(
        err instanceof ApiClientError
          ? err.userMessage
          : '打开模型对话失败，请稍后重试'
      );
    } finally {
      creatingConversationRef.current = false;
    }
  };

  const sendToConversation = async (
    conv: ConversationDto,
    content: string,
    clientMsgId: string,
    images?: ChatImageAttachment[],
    pdfDraftId?: string
  ) => {
    const cid = conv.id;
    const localFileRead = isLocalFileReadCommand(content, pdfDraftId);
    // S11/DR-03：明确选定的目标贯穿本次消息；未指定时省略目标字段，交由服务端沿用已确认绑定或唯一电脑。
    const workerTarget = chatWorkerTargetRef.current.getSendTarget(cid);
    const primaryBot = conv.members.find((m) => m.memberType === 'bot');
    setErrorByConv((prev) => ({ ...prev, [cid]: null }));
    // PDF 正文仅供一次回答，通用的「重试」按钮无法重现附件内容。
    setLastUserMsgByConv((prev) => ({ ...prev, [cid]: pdfDraftId ? '' : content }));

    // 单聊发消息立即进入首包等待态，确保 30s 首包等待期内用户随时可点「停止生成」
    if (conv.kind === 'dm') {
      setStreamingByConv((prev) => {
        // PDF 的权限与草稿状态可能在提交时变化，等新流接管前先保留正在显示的回答。
        const current = prev[cid];
        if (pdfDraftId && current?.streamId !== undefined) {
          return { ...prev, [cid]: { ...current, pendingClientMsgId: clientMsgId } };
        }
        return {
          ...prev,
          [cid]: {
            streamId: current?.streamId,
            pendingClientMsgId: clientMsgId,
            pending: true,
            text: '',
            botName: primaryBot?.name,
            botColor: (primaryBot?.avatarColor as AvatarColor) ?? 'teal',
            botAvatarId: primaryBot?.avatarId ?? undefined,
          },
        };
      });
    }

    try {
      const groupBots = conv.members.filter((m) => m.memberType === 'bot');
      // 仅保留正文中仍然实际存在的 @助手名，彻底杜绝删字后仍残留幽灵 mentionBotIds 误唤醒助手
      const botIdsInText = new Set(
        groupBots.filter((b) => content.includes(`@${b.name}`)).map((b) => b.id)
      );
      const retainedPicked = (mentionsByConv[cid] ?? []).filter((id) =>
        botIdsInText.has(id)
      );
      const mentionBotIds =
        conv.kind === 'group'
          ? Array.from(new Set([...retainedPicked, ...botIdsInText]))
          : [];
      const triggerCollab =
        conv.kind === 'group' ? Boolean(triggerCollabArmedByConv[cid]) : false;

      const res = await api.sendMessage(cid, {
        content,
        clientMsgId,
        mentionBotIds,
        triggerCollab,
        ...(images && images.length > 0 ? { images } : {}),
        ...(pdfDraftId ? { pdfDraftId } : {}),
        ...workerTarget,
      });
      if (localFileRead) {
        chatWorkerTargetRef.current.handleSendSuccess(cid);
      }
      if (conv.kind === 'group') {
        setTriggerCollabArmedByConv((prev) => ({ ...prev, [cid]: false }));
        setMentionsByConv((prev) => ({ ...prev, [cid]: [] }));
      }
      if (conv.kind === 'dm') {
        const ackStreamId = normalizeChatStreamId(res.streamId);
        const latestSeen = latestStreamIdRef.current[cid] ?? 0;
        if (ackStreamId !== undefined) latestStreamIdRef.current[cid] = Math.max(latestSeen, ackStreamId);
        setStreamingByConv((prev) => {
          const cur = prev[cid];
          // 若 WS 的 chat.done / chat.error / chat.stopped 已先到达清除了槽位，或该流已收尾，或更新流已占位，严禁复活旧流
          if (!cur) return prev;
          if (ackStreamId === undefined || (settledStreamIdRef.current[cid] ?? 0) >= ackStreamId) {
            if (cur.pendingClientMsgId !== clientMsgId) return prev;
            if (cur.streamId !== undefined && cur.streamId > (settledStreamIdRef.current[cid] ?? 0)) {
              return { ...prev, [cid]: { ...cur, pendingClientMsgId: undefined } };
            }
            const next = { ...prev };
            delete next[cid];
            return next;
          }
          if (ackStreamId < latestSeen ||
            (cur.streamId !== undefined && ackStreamId < cur.streamId) ||
            (cur.pendingClientMsgId !== undefined && cur.pendingClientMsgId !== clientMsgId)) {
            return prev;
          }
          if (cur.streamId === ackStreamId && !cur.pendingClientMsgId) return prev;
          return {
            ...prev,
            [cid]: {
              streamId: ackStreamId,
              pending: true,
              text: cur.streamId === ackStreamId ? cur.text : '',
              toolCalls: cur.streamId === ackStreamId ? cur.toolCalls : undefined,
              botName: primaryBot?.name,
              botColor: (primaryBot?.avatarColor as AvatarColor) ?? 'teal',
              botAvatarId: primaryBot?.avatarId ?? undefined,
            },
          };
        });
      }
      setMessagesByConv((prev) => {
        const list = prev[cid] ?? [];
        if (list.some((m) => m.id === res.userMessage.id)) {
          return prev;
        }
        return { ...prev, [cid]: [...list, res.userMessage] };
      });
    } catch (err) {
      setStreamingByConv((prev) => {
        const current = prev[cid];
        if (pdfDraftId) {
          if (current?.pendingClientMsgId !== clientMsgId) return prev;
          if (current.streamId !== undefined) {
            return { ...prev, [cid]: { ...current, pendingClientMsgId: undefined } };
          }
        }
        const next = { ...prev };
        delete next[cid];
        return next;
      });
      // 已知 PDF 错误在附件旁提示。其他发送失败仍保留原草稿和附件。
      if (localFileRead && err instanceof ApiClientError) {
        chatWorkerTargetRef.current.handleSendError(cid, err);
      }
      const targetErrorMessage = localFileRead
        ? describeChatTargetSendError(err)
        : null;
      if (!pdfDraftId || !pdfSendError(err)) {
        setErrorByConv((prev) => ({
          ...prev,
          [cid]:
            !pdfDraftId && err instanceof ApiClientError
              ? {
                  userMessage: targetErrorMessage ?? err.userMessage,
                  detailMessage: err.message,
                }
              : { userMessage: '消息发送失败，请稍后重试' },
        }));
      }
      throw err;
    }
  };

  if (!user) {
    return <AuthPage theme={theme} onToggleTheme={toggleTheme} />;
  }

  const isOwner = user.role === 'owner';
  const unreadAttention = codeAttention.summary?.counts.unreadCount;
  const workflowUpgradeTarget = workflowUpgradeProjectId
    ? effectiveCodeStatus?.projects.find(
        (project) => project.id === workflowUpgradeProjectId
      ) ?? null
    : null;

  return (
    <>
      <div className="flex h-dvh min-h-0 flex-col" style={{ color: 'var(--text)' }}>
        {isOwner && !codeAttention.denied && (
          <header className="flex shrink-0 justify-end border-b px-3" style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}>
            <button type="button" aria-haspopup="dialog" aria-expanded={codeInboxOpen}
              aria-label={unreadAttention === undefined ? '打开「需要你」' : `打开「需要你」，${unreadAttention} 条未读`}
              className="flex min-h-10 items-center gap-1.5 rounded-lg px-2 text-xs font-semibold cursor-pointer"
              onClick={() => setCodeInboxOwner(user.id)}>
              <Bell size={16} aria-hidden />需要你
              {!!unreadAttention && <span aria-hidden className="rounded-full px-1.5 text-white" style={{ backgroundColor: 'var(--red)' }}>
                {unreadAttention > 99 ? '99+' : unreadAttention}
              </span>}
            </button>
          </header>
        )}
        {isOwner && visibleProjectDeleteFollowups.length > 0 && (
          <section
            role="region"
            aria-label="工作区删除核对"
            className="flex shrink-0 flex-col gap-1 border-b px-3 py-2 text-xs"
            style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
          >
            {visibleProjectDeleteFollowups.map((entry) => (
              <div key={entry.projectId} className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">
                  {entry.state === 'not_deleted'
                    ? `工作区「${entry.projectName}」尚未删除，项目仍在工作区列表中。`
                    : entry.state === 'cleanup_pending'
                      ? `已撤销授权工作区「${entry.projectName}」，等待电脑确认停止和清理。`
                      : `暂时无法确认工作区「${entry.projectName}」是否已删除${entry.error ? `：${entry.error}` : '。'}`}
                </span>
                <button
                  type="button"
                  className="rounded-lg border px-2 py-1 font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                  style={{ borderColor: 'var(--border)' }}
                  disabled={projectDeleteRecheckingId === entry.projectId}
                  aria-busy={projectDeleteRecheckingId === entry.projectId}
                  onClick={() => void handleRecheckProjectDelete(entry.projectId)}
                >
                  重新核对删除结果
                </button>
                {entry.state === 'not_deleted' && (
                  <button
                    type="button"
                    className="rounded-lg border px-2 py-1 font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                    style={{ borderColor: 'var(--border)' }}
                    disabled={projectDeleteRecheckingId === entry.projectId}
                    onClick={() => void handleRemoveWorkspace(entry.projectId)}
                  >
                    重新删除
                  </button>
                )}
              </div>
            ))}
          </section>
        )}
        <div className="min-h-0 flex-1 [&>div]:h-full">
      <AppShell
        theme={theme}
        onToggleTheme={toggleTheme}
        currentPath={pathname}
        onNavigate={(nextPath) => {
          if (nextPath === '/code' && activeCodeSessionId && !codeDraftOpen &&
              codeAttention.preparation !== 'pending') enterAttentionVisit(activeCodeSessionId);
          navigate(nextPath);
        }}
        sidebarItems={codeAttention.preparation === 'pending' ? sidebarItems.filter((item) => item.mode !== 'code') : sidebarItems}
        availableBots={bots}
        activeItemId={
          pathname.startsWith('/code')
            ? codeDraftOpen || !activeCodeSessionId
              ? null
              : `code:${activeCodeSessionId}`
            : activeConvId
        }
        codeSidebar={
          isOwner && codeAttention.preparation === 'pending' ? (
            <p role="status" className="px-3 py-2 text-xs" style={{ color: 'var(--muted)' }}>正在准备会话…</p>
          ) : isOwner ? (
            <CodeWorkspaceList
              workspaces={effectiveCodeStatus?.projects ?? []}
              sessions={codeSessions}
              activeSessionId={codeDraftOpen ? null : activeCodeSessionId}
              onSelectSession={handleSelectCodeSession}
              onNewSession={handleNewCodeSession}
              onAddWorkspace={handleOpenAddWorkspace}
              onInjectWorkflow={handleInjectCodeWorkflow}
              onUpgradeWorkflow={setWorkflowUpgradeProjectId}
              onRemoveWorkspace={handleRemoveWorkspace}
              onArchiveSession={(sessionId) => {
                if (archivedCodeSessions.some((item) => item.id === sessionId)) {
                  void handleUnarchiveCodeSession(sessionId);
                  return;
                }
                void handleArchiveCodeSession(sessionId);
              }}
              onDeleteSession={(sessionId) => {
                const target = codeSessions.find(
                  (session) => session.id === sessionId
                );
                if (target) handleRequestDeleteCodeSession(target);
              }}
              onCopySessionId={handleCopyCodeSessionId}
              workerOnline={effectiveOnline}
              workerDispatchReady={effectiveDispatchReady}
              workerSurface={workerSurface}
              agentActivity={codeAgentActivity}
              agentQueueBySession={codeAgentQueueBySession}
            />
          ) : undefined
        }
        onNewCodeSession={() => handleNewCodeSession()}
        codeDraftOpen={codeDraftOpen}
        codeMobileHeader={
          isOwner
            ? {
                projectName: codeMobileProjectName,
                title: codeMobileTitle,
                locked: Boolean(codeMobileSession && !codeDraftOpen),
                online: effectiveOnline,
                onlineLabel: effectiveOnline
                  ? workerOnlinePillLabel(workerSurface, onlineDeviceCount)
                  : workerOfflinePillLabel(workerSurface),
              }
            : undefined
        }
        onSelectItem={(id) => {
          if (id.startsWith('code:') && isOwner) {
            handleSelectCodeSession(id.slice(5));
            return;
          }
          setActiveConvId(id);
          navigate(`/chat/${id}`);
        }}
        onSelectBot={(bot) => {
          void handleOpenBotDm(bot);
        }}
        onNewConversation={() => {
          setNewConversationError(null);
          setNewConversationOpen(true);
        }}
        onNewGroup={() => setCreateGroupOpen(true)}
        workerOnline={isOwner ? effectiveOnline : false}
        workerDispatchReady={isOwner ? effectiveDispatchReady : false}
        workerSurface={workerSurface}
        codeWorkerStatusSlot={
          isOwner ? (
            <WorkerStatusPopover
              status={effectiveCodeStatus}
              dispatchReady={effectiveDispatchReady}
              onCreateSession={async (params) => {
                handleNewCodeSession(params.projectId, params.agentId);
              }}
              onAuthorizeLocalDir={handleAuthorizeLocalDirFromOverlay}
              remoteDevices={remoteDevices}
              remoteDevicesLoading={remoteDevicesLoading}
              remoteDevicesError={remoteDevicesError}
              selectedRemoteInstallId={selectedRemoteInstallId}
              remoteOnlineCount={onlineDeviceCount}
              onSelectRemoteDevice={handleSelectRemoteDevice}
              onRefreshRemoteDevices={handleRefreshRemoteDevices}
              // V5-WIN-02 r10（M3-ENG-10）：接管确认模态框打开期间挂起浮层的 Escape / 外部点击监听与复焦，干净移交弹层控制权。
              suspendDismiss={Boolean(legacyClaimRequest)}
            />
          ) : undefined
        }
        onCopyConversationId={(id) => void handleCopyConversationId(id)}
        onRequestRename={handleRequestRename}
        onPinConversation={handlePinConversation}
        archivedCount={archivedConversations.length}
        codeArchivedCount={archivedCodeSessions.length}
        onOpenCodeArchived={handleOpenArchivedCode}
        onArchiveConversation={(id) => {
          // 侧栏没有本地错误条，失败提示已由 toast 兜底；这里接住 rejection 防止控制台噪音
          void handleArchiveConversation(id).catch(() => undefined);
        }}
        onRequestDelete={handleRequestDelete}
        onOpenArchived={handleOpenArchived}
        renderMain={(nav) => {
        if (directAttention) return null;
        const ownerBackupBanner =
          isOwner && backupFailedAlert ? (
            <div
              role="alert"
              className="px-4 py-2 border-b flex items-center justify-between gap-2 flex-wrap text-xs"
              style={{
                backgroundColor: 'var(--red-soft)',
                borderColor: 'var(--border-soft)',
                color: 'var(--red)',
              }}
            >
              <span className="font-semibold">
                {backupFailedAlert.message}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => navigate('/settings')}
                  className="underline font-semibold cursor-pointer"
                >
                  前往备份设置
                </button>
                <button
                  type="button"
                  onClick={() => setBackupFailedAlert(null)}
                  className="opacity-80 cursor-pointer"
                >
                  知道了
                </button>
              </div>
            </div>
          ) : null;

        const wrapOwnerBanner = (content: ReactNode) => (
          <div className="flex-1 flex flex-col min-h-0">
            {ownerBackupBanner}
            {content}
          </div>
        );

        if (nav === 'settings') {
          return wrapOwnerBanner(
            <SettingsPage
              onBotsChanged={() => void refreshLists()}
              onWorkflowsChanged={(bundle) => {
                if (Array.isArray(bundle.skills) && bundle.skills.length === 10) {
                  setCodeWorkflowSkills(bundle.skills);
                }
              }}
              onBackupSucceeded={() => setBackupFailedAlert(null)}
            />
          );
        }

        if (nav === 'code' && isOwner) {
          const sid = activeCodeSession?.id ?? '';
          if (!codeDraftOpen && activeCodeSession && (codeAttention.preparation === 'pending' ||
              !attentionVisit || attentionVisit.sessionId !== sid || attentionVisit.ownerId !== userId)) {
            return wrapOwnerBanner(<p role="status" className="p-4 text-sm" style={{ color: 'var(--muted)' }}>正在准备会话…</p>);
          }
          const activeSkill: WorkflowSkillId =
            (sid ? codeSkillBySession[sid] : undefined) ??
            activeCodeSession?.activeWorkflowSkill ??
            'auto';
          const isActiveTurn =
            activeCodeSession?.status === 'running' ||
            activeCodeSession?.status === 'waiting_approval';
          const sameProjectActive = activeCodeSession
            ? Math.max(
                isActiveTurn ? codeConcurrentBySession[sid] ?? 0 : 0,
                codeSessions.filter(
                  (s) =>
                    s.projectId === activeCodeSession.projectId &&
                    (s.status === 'running' || s.status === 'waiting_approval')
                ).length,
                effectiveCodeStatus?.projects.find(
                  (p) => p.id === activeCodeSession.projectId
                )?.activeSessionCount ?? 0
              )
            : 0;
          const queuedSends = sid ? codeQueueBySession[sid] ?? [] : [];
          const resubmissions = contextResubmissions[sid] ?? [];
          const contextErrorMessage = (error: unknown, fallback: string) => error instanceof ApiClientError
            ? error.userMessage : error instanceof Error && error.message ? error.message : fallback;
          const setTaskError = (message: string | null) => setCodeErrorBySession((previous) => ({ ...previous, [sid]: message }));
          const clearResubmission = (id: string) => setContextResubmissions((previous) => {
            if (!previous[sid]) return previous;
            return { ...previous, [sid]: previous[sid].filter((item) => item.id !== id) };
          });
          const currentVisit = attentionVisit && attentionVisit.sessionId === sid && attentionVisit.ownerId === userId &&
            api.isRequestIdentityCurrent(attentionVisit.identity) ? attentionVisit : null;
          const currentIdentity = api.captureRequestIdentity();
          const historyMatchesVisit = Boolean(currentVisit && currentIdentity && codeMessageLoad &&
            codeMessageLoad.sessionId === sid && codeMessageLoad.viewVersion === codeViewRef.current.version &&
            codeMessageLoad.navigationVersion === attentionNavigation.current &&
            codeMessageLoad.identityGeneration === currentIdentity.generation &&
            currentIdentity.generation === authGeneration &&
            currentVisit.identity.generation === currentIdentity.generation &&
            currentVisit.identity.token === currentIdentity.token);
          const attentionHistoryStatus: 'pending' | 'ready' | 'failed' = historyMatchesVisit && codeMessageLoad
            ? codeMessageLoad.status === 'loading' ? 'pending' : codeMessageLoad.status : 'pending';
          const attentionHistoryWarning = historyMatchesVisit && codeMessageLoad?.status === 'failed'
            ? codeMessageLoad.message : null;
          const attentionWarning = (codeAttention.visitWarning && attentionVisit &&
            codeAttention.visitWarning.visitId === attentionVisit.id && codeAttention.visitWarning.sessionId === sid
            ? codeAttention.visitWarning.message : null) ?? attentionHistoryWarning;
          // S22：仅呈现属于当前访问的同步状态；能力状态（自动暂停/旧 Hub/升级）按当前上下文展示。
          const attentionSync = codeAttention.visitSync && attentionVisit &&
            codeAttention.visitSync.visitId === attentionVisit.id && codeAttention.visitSync.sessionId === sid
            ? codeAttention.visitSync : null;
          const attentionCapability = codeAttention.capability;
          // S22 第 31 轮：仅当显示门槛对应本次访问绑定的通知原卡时，才向工作台暴露第二次查询确认状态。
          const attentionSourceGate = attentionVisit?.sourceGate === 'workbench' && attentionSourceGateState &&
            attentionSourceGateState.sessionId === sid &&
            attentionSourceGateState.targetId === attentionVisit.selected?.sourceId &&
            attentionSourceGateState.kind === attentionVisit.selected?.kind
            ? attentionSourceGateState.status : null;

          return wrapOwnerBanner(
            <CodeWorkbench
              contextView={activeSessionContext}
              contextResubmissions={resubmissions.map((resubmission) => ({
                id: resubmission.id,
                content: resubmission.content,
                onDismiss: () => clearResubmission(resubmission.id),
                onSubmit: () => {
                  try {
                    // 取消只保留输入。重新排队由主人发起并生成新 ID，绑定点击时的当前选择。
                    enqueueContextTask(sid, { ...resubmission, workflowSkill: activeSkill, clientMsgId: makeRetryMsgId() },
                      () => clearResubmission(resubmission.id));
                  } catch (error) {
                    const message = contextErrorMessage(error, '暂时无法重新排队，请稍后重试。');
                    setTaskError(message);
                    showToast('无法重新排队', message);
                  }
                },
              }))}
              attentionTarget={attentionTarget}
              attentionVisit={attentionVisit}
              attentionSourceGate={attentionSourceGate}
              attentionWarning={attentionWarning}
              attentionSync={attentionSync}
              attentionCapability={attentionCapability}
              attentionHistoryStatus={attentionHistoryStatus}
              // S22：普通直进、收件箱直达、恢复后原卡、通知冷起与续期统一进入新版访问协议；
              // 缺证（无可信水位）或非新版协议时由 Hook 内部直接返回，绝不回退旧 PATCH /events action=read。
              onViewAttentionSession={codeAttention.markSessionRead}
              onOpenAttentionInbox={() => setCodeInboxOwner(user.id)}
              onRetryAttentionVisit={codeAttention.denied ? undefined : () => enterAttentionVisit(sid)}
              draftOpen={codeDraftOpen || !activeCodeSession}
              draftProjectId={codeDraftProjectId}
              draftAgentId={codeDraftAgentId}
              draftRuntimeKind={codeDraftRuntimeKind}
              draftInitialContent={codeDraftInitialContent}
              onAddWorkspace={handleOpenAddWorkspace}
              onCreateDraftSession={handleCreateDraftSession}
              onManageModelVisibility={() => navigate('/settings')}
              api={api}
              status={effectiveCodeStatus}
              dispatchReady={effectiveDispatchReady}
              workerSurface={workerSurface}
              agentActivity={codeAgentActivity}
              agentQueueInfo={
                activeCodeSession
                  ? codeAgentQueueBySession[activeCodeSession.id] ?? null
                  : null
              }
              sessions={codeSessions}
              activeSession={activeCodeSession}
              parentSessionTitle={
                activeCodeSession?.parentSessionId
                  ? codeSessions.find(
                      (session) => session.id === activeCodeSession.parentSessionId
                    )?.title ?? null
                  : null
              }
              onBackToParent={
                activeCodeSession?.parentSessionId
                  ? () =>
                      handleSelectCodeSession(
                        activeCodeSession.parentSessionId as string
                      )
                  : undefined
              }
              messages={sid ? codeMessagesBySession[sid] ?? [] : []}
              approvals={codeApprovals}
              rules={codeRules}
              streamingText={sid ? codeStreamBySession[sid] ?? '' : ''}
              streamingThought={
                sid ? codeThoughtBySession[sid] ?? '' : ''
              }
              onLoadEvent={async (eventId) => {
                if (!sid) return null;
                const replay = await api.getCodeSessionEvent(sid, eventId);
                return replay.items[0] ?? null;
              }}
              workflowSkills={codeWorkflowSkills}
              selectedWorkflowSkill={activeSkill}
              draft={sid ? codeDraftBySession[sid] ?? '' : ''}
              codeError={sid
                ? [codeErrorBySession[sid], codeQueueSyncErrorBySession[sid]]
                    .filter(Boolean).join('；') || null
                : null}
              concurrentCount={sameProjectActive}
              connectionState={wsConnectionState}
              onSelectSession={handleSelectCodeSession}
              onWorkflowSkillChange={(skill) => {
                if (!sid) return;
                setCodeSkillBySession((prev) => ({ ...prev, [sid]: skill }));
              }}
              onDraftChange={(next) => {
                if (!sid) return;
                setCodeDraftBySession((prev) => ({ ...prev, [sid]: next }));
              }}
              onSend={async (content, clientMsgId, attachments) => {
                if (!sid) return;
                // V5-WIN-02 r10（M3-SPEC-09）：发消息绑定当前已确认目标快照与许可门禁，
                // 并核对该会话所属项目属于当前目标电脑；历史会话只读，绝不借用当前选中电脑的许可。
                const gate = resolveCodeSessionWriteGate(sid);
                if (!gate.ok) {
                  const blocked = describeCodeWriteBlock(gate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  throw new Error(blocked.message);
                }
                const sendFingerprint = captureCodeTargetFingerprint();
                if (!sendFingerprint) {
                  showToast('该会话暂不可写入', workerPermitPendingGateDetail(workerSurface));
                  throw new Error(workerPermitPendingGateDetail(workerSurface));
                }
                if (wsConnectionState !== 'online') {
                  showToast(
                    '连接正在恢复',
                    '正在与电脑同步，请稍候再发送；已输入内容不会丢失'
                  );
                  throw new Error('WS_NOT_ONLINE');
                }
                const sendScope = codeSourceReadRef.current;
                const sendEpoch = selectionEpochRef.current;
                const actionIdentity = captureCurrentQueueIdentity();
                const isOriginCurrent = () =>
                  codeSourceReadRef.current === sendScope &&
                  selectionEpochRef.current === sendEpoch &&
                  (actionIdentity === null || api.isQueueRequestIdentityCurrent(actionIdentity));
                const replayGuard = () =>
                  isCodeTargetFingerprintUnchanged(sendFingerprint) &&
                  resolveCodeSessionWriteGate(sid).ok;
                setCodeErrorBySession((prev) => ({ ...prev, [sid]: null }));
                const rollbackSend = beginDirectCodeSend(sid, clientMsgId);
                let submission: ReturnType<typeof activeSessionContext.prepareSubmission> | undefined;
                try {
                  submission = activeSessionContext.prepareSubmission(sid, {
                    workflowSkill: activeSkill, workflowMode: activeCodeSession?.workflowMode,
                  });
                  const res = await api.sendCodeMessage(
                    sid,
                    {
                      content,
                      workflowSkill: activeSkill,
                      clientMsgId,
                      attachments,
                      contextExclusion: submission.contextExclusion,
                    },
                    { beforeAuthReplay: replayGuard }
                  );
                  if (!isOriginCurrent()) {
                    rollbackSend();
                    return;
                  }
                  const contextDelivery = res.contextDelivery ?? res.message?.contextDelivery;
                  const queued = 'queued' in res && res.queued === true;
                  if (!submission.accepted(contextDelivery, queued)) {
                    throw new Error('当前任务已在送达前阻断或取消，输入已保留。');
                  }
                  if (queued) {
                    rollbackSend();
                    if (actionIdentity && isOriginCurrent()) {
                      retainServerQueuedCodeSend(
                        sid,
                        {
                          content,
                          workflowSkill: activeSkill,
                          clientMsgId,
                          attachments,
                          contextDelivery,
                          contextExclusion: submission.contextExclusion,
                        },
                        res.queueStatus,
                        actionIdentity
                      );
                    }
                    applyCodeQueuedMessage(sid, res);
                  } else {
                    applyCodeSendSuccess(sid, res, activeSkill);
                  }
                } catch (err) {
                  rollbackSend();
                  submission?.rejected(err);
                  if (!isOriginCurrent()) throw err;
                  setTaskError(contextErrorMessage(err, '发送 Code 任务失败，请稍后重试'));
                  if (err instanceof ApiClientError && err.status === 409) {
                    // 直接发送被服务端拒绝时，以最新活动资格重取，禁止前端自行放行。
                    void refreshCodeSources(sid);
                    void codeAttention.refreshView();
                    showToast('任务暂未发送', codeActivityConflictMessage(err) ?? '当前活动状态已变化，请重新读取后重试。');
                  }
                  throw err;
                }
              }}
              onRetryLast={async () => {
                if (!sid) return;
                // V5-WIN-02 r10（M3-SPEC-09）：重试发消息同样受当前已确认目标快照、许可门禁与会话实际归属约束。
                const gate = resolveCodeSessionWriteGate(sid);
                if (!gate.ok) {
                  const blocked = describeCodeWriteBlock(gate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  return;
                }
                if (wsConnectionState !== 'online') {
                  showToast('连接正在恢复', '请稍候再重试；已执行的操作不会自动撤销');
                  return;
                }
                // V5-WIN-02 r11（M3-SPEC-09）：来源作用域、切机代次、队列身份与目标指纹在回执 await 前冻结，
                // 覆盖「未发生回执读取」分支与释放回执后的发送前复核。
                const retryScope = codeSourceReadRef.current;
                const retryEpoch = selectionEpochRef.current;
                const retryIdentity = captureCurrentQueueIdentity();
                const retryFingerprint = captureCodeTargetFingerprint();
                if (!retryFingerprint) {
                  showToast('该会话暂不可写入', workerPermitPendingGateDetail(workerSurface));
                  return;
                }
                const isRetryOriginCurrent = () =>
                  codeSourceReadRef.current === retryScope &&
                  selectionEpochRef.current === retryEpoch &&
                  (retryIdentity === null || api.isQueueRequestIdentityCurrent(retryIdentity));
                const isRetryTargetCurrent = () =>
                  isRetryOriginCurrent() &&
                  isCodeTargetFingerprintUnchanged(retryFingerprint) &&
                  resolveCodeSessionWriteGate(sid).ok;
                const blockRetryTargetChanged = () => {
                  const refreshedGate = resolveCodeSessionWriteGate(sid);
                  const blocked = describeCodeWriteBlock(
                    refreshedGate.ok ? { waitingPermit: true, notOnTarget: false } : refreshedGate,
                    workerSurface
                  );
                  showToast(blocked.title, blocked.message);
                };
                const lastUserMessage = [
                  ...(codeMessagesBySession[sid] ?? []),
                ]
                  .reverse()
                  .find(
                    (message) =>
                      message.senderType === 'owner' &&
                      message.content.trim()
                  );
                if (!lastUserMessage) {
                  showToast('没有可重试的任务', '请直接输入新的任务');
                  return;
                }
                let previousDelivery = lastUserMessage.clientMsgId
                  ? activeSessionContext.receipts[lastUserMessage.clientMsgId] ?? lastUserMessage.contextDelivery : lastUserMessage.contextDelivery;
                if (lastUserMessage.clientMsgId && previousDelivery) {
                  const view = codeViewRef.current;
                  if (activeSessionContext.data) {
                    const refreshed = await activeSessionContext.refreshDelivery(
                      lastUserMessage.clientMsgId,
                      activeSessionContext.data.scopeKey
                    );
                    if (codeViewRef.current !== view) return;
                    if (!isRetryTargetCurrent()) {
                      blockRetryTargetChanged();
                      return;
                    }
                    // 回执读取失败/未知时保留输入提示并禁止落入发送，绝不凭旧回执重复提交。
                    if (!refreshed) {
                      showToast('请先核对上次送达', '送达记录暂未同步，请稍后重试；本次未重复发送。');
                      return;
                    }
                    previousDelivery = refreshed;
                  }
                  if (codeViewRef.current !== view) return;
                  // V5-WIN-02 r10：等待送达回执期间目标许可或选机可能已变化，发出重试前按同一门禁再复核一次。
                  const refreshedGate = resolveCodeSessionWriteGate(sid);
                  if (!refreshedGate.ok) {
                    const blocked = describeCodeWriteBlock(refreshedGate, workerSurface);
                    showToast(blocked.title, blocked.message);
                    return;
                  }
                  if (previousDelivery.state !== 'delivered' && previousDelivery.state !== 'cancelled') {
                    showToast('请先核对上次送达', '在「本次加载」确认原任务的送达或取消结果后再提交。');
                    return;
                  }
                }
                // 覆盖未发生回执读取（context 未加载/无 clientMsgId）的发送前同目标复核。
                if (!isRetryTargetCurrent()) {
                  blockRetryTargetChanged();
                  return;
                }
                const retrySkill =
                  lastUserMessage.workflowSkill ?? activeSkill;
                setCodeErrorBySession((prev) => ({ ...prev, [sid]: null }));
                const clientMsgId = makeRetryMsgId();
                const rollbackSend = beginDirectCodeSend(sid, clientMsgId);
                let submission: ReturnType<typeof activeSessionContext.prepareSubmission> | undefined;
                const actionIdentity = captureCurrentQueueIdentity();
                const retryReplayGuard = () =>
                  isRetryOriginCurrent() &&
                  isCodeTargetFingerprintUnchanged(retryFingerprint) &&
                  resolveCodeSessionWriteGate(sid).ok;
                try {
                  submission = activeSessionContext.prepareSubmission(sid, {
                    workflowSkill: retrySkill, workflowMode: activeCodeSession?.workflowMode,
                  });
                  const res = await api.sendCodeMessage(
                    sid,
                    {
                      content: lastUserMessage.content,
                      workflowSkill: retrySkill,
                      clientMsgId,
                      attachments: lastUserMessage.attachments,
                      contextExclusion: submission.contextExclusion,
                    },
                    { beforeAuthReplay: retryReplayGuard }
                  );
                  if (!isRetryOriginCurrent()) {
                    rollbackSend();
                    return;
                  }
                  const contextDelivery = res.contextDelivery ?? res.message?.contextDelivery;
                  const queued = 'queued' in res && res.queued === true;
                  if (!submission.accepted(contextDelivery, queued)) {
                    throw new Error('当前任务已在送达前阻断或取消。');
                  }
                  if (queued) {
                    rollbackSend();
                    if (actionIdentity && isRetryOriginCurrent()) {
                      retainServerQueuedCodeSend(
                        sid,
                        {
                          content: lastUserMessage.content,
                          workflowSkill: retrySkill,
                          clientMsgId,
                          attachments: lastUserMessage.attachments,
                          contextDelivery,
                          contextExclusion: submission.contextExclusion,
                        },
                        res.queueStatus,
                        actionIdentity
                      );
                    }
                    applyCodeQueuedMessage(sid, res);
                    showToast('任务已排队', '送达确认后会自动开始');
                  } else {
                    applyCodeSendSuccess(sid, res, retrySkill);
                    showToast(
                      '已重新发送任务',
                      '会按原任务重新执行；已执行的操作不会自动撤销'
                    );
                  }
                } catch (err) {
                  rollbackSend();
                  submission?.rejected(err);
                  if (!isRetryOriginCurrent()) return;
                  const message = contextErrorMessage(err, '重试失败，请稍后重试');
                  setCodeErrorBySession((prev) => ({
                    ...prev,
                    [sid]: message,
                  }));
                  showToast('重试失败', message);
                }
              }}
              queuedSends={queuedSends}
              onQueueSend={(content, clientMsgId, attachments) => {
                if (!sid) return;
                // V5-WIN-02 r10（M3-SPEC-09）：运行中入队同样核对会话实际归属与当前目标许可。
                const gate = resolveCodeSessionWriteGate(sid);
                if (!gate.ok) {
                  const blocked = describeCodeWriteBlock(gate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  throw new Error(blocked.message);
                }
                try {
                  enqueueContextTask(sid, { content, clientMsgId, attachments, workflowSkill: activeSkill });
                  setTaskError(null);
                } catch (error) {
                  setTaskError(contextErrorMessage(error, '排队任务未受理，请稍后重试。'));
                  throw error;
                }
              }}
              onRemoveQueued={(queueItemId) => {
                if (!sid) return;
                const target = queuedSends.find((item) => item.id === queueItemId);
                const delivery = target && activeSessionContext.receipts[target.clientMsgId];
                const account = codeAccountRef.current;
                const actionIdentity = captureCurrentQueueIdentity();
                if (!actionIdentity) return;
                void codeSendQueue.remove(sid, queueItemId, actionIdentity, delivery).then((cancelled) => {
                  if (!cancelled || codeAccountRef.current !== account || !api.isQueueRequestIdentityCurrent(actionIdentity)) return;
                  setContextResubmissions((previous) => ({ ...previous, [sid]: [...(previous[sid] ?? []), cancelled] }));
                  if (codeViewRef.current.sessionId === sid) {
                    void activeSessionContext.refresh();
                    if (activeSessionContext.data) void activeSessionContext.refreshDelivery(cancelled.clientMsgId, activeSessionContext.data.scopeKey);
                    showToast('已取消排队任务', '在「本次加载」核对选择后可以重新排队。');
                  }
                });
              }}
              onFlushQueued={queuedSends[0]?.contextExclusion ? undefined : () => {
                if (!sid) return;
                // V5-WIN-02 r10（M3-SPEC-09）：人工继续发送队首同样按会话归属与当前目标许可复核。
                const gate = resolveCodeSessionWriteGate(sid);
                if (!gate.ok) {
                  const blocked = describeCodeWriteBlock(gate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  return;
                }
                const actionIdentity = captureCurrentQueueIdentity();
                if (!actionIdentity) return;
                void codeSendQueue.retry(sid, actionIdentity);
              }}
              onUpdateSettings={handleApplyCodeSettings}
              onUpdateModelSettings={handleApplyCodeModelSettings}
              onUpdateSessionModes={handleUpdateCodeSessionModes}
              onSaveModelPreferences={handleSaveCodeModelPreferences}
              onLoadModelPreferences={handleLoadCodeModelPreferences}
              onLoadCapabilities={handleLoadCodeCapabilities}
              onRevokeRule={handleRevokeCodeRule}
              onArchiveSession={(sessionId) => {
                if (archivedCodeSessions.some((item) => item.id === sessionId)) {
                  void handleUnarchiveCodeSession(sessionId);
                  return;
                }
                void handleArchiveCodeSession(sessionId);
              }}
              onDeleteSession={(sessionId) => {
                const target = codeSessions.find(
                  (session) => session.id === sessionId
                );
                if (target) handleRequestDeleteCodeSession(target);
              }}
              onCopySessionId={handleCopyCodeSessionId}
              onFallbackCursorAgent={handleFallbackToCursorAgent}
              subagentRuns={
                sid ? codeSubagentsByParent[sid] ?? [] : []
              }
              onStopSubagent={(childSessionId) => {
                void api
                  .abortCodeSession(childSessionId)
                  .then(() => {
                    if (sid) void refreshCodeSubagents(sid);
                    void refreshCodeWorkspace();
                  })
                  .catch(() => undefined);
              }}
              onOpenSubagent={(childSessionId) => {
                handleSelectCodeSession(childSessionId);
              }}
              recovery={sid ? codeRecoveryBySession[sid] ?? null : null}
              recoveryBusy={codeRecoveryBusy}
              onConfirmRecovery={() => {
                if (!sid) return;
                // V5-WIN-02 r10（M3-SPEC-09）：确认恢复会重新派发到会话所属电脑，按会话归属与当前目标许可门禁复核。
                const recoveryGate = resolveCodeSessionWriteGate(sid);
                if (!recoveryGate.ok) {
                  const blocked = describeCodeWriteBlock(recoveryGate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  return;
                }
                const recoveryFingerprint = captureCodeTargetFingerprint();
                if (!recoveryFingerprint) {
                  showToast('恢复未重发', workerPermitPendingGateDetail(workerSurface));
                  return;
                }
                const recoveryReplayGuard = () =>
                  isCodeTargetFingerprintUnchanged(recoveryFingerprint) &&
                  resolveCodeSessionWriteGate(sid).ok;
                const accountVersion = codeAccountRef.current.version;
                const actionVersion = (codeRecoveryVersionRef.current[sid] ?? 0) + 1;
                codeRecoveryVersionRef.current[sid] = actionVersion;
                setCodeRecoveryBusy(true);
                void api
                  .confirmCodeRecovery(sid, { beforeAuthReplay: recoveryReplayGuard })
                  .then(async (dto) => {
                    if (codeAccountRef.current.version !== accountVersion) return;
                    const current = await resolveRecoveryAction(dto, actionVersion, accountVersion);
                    if (!current || codeAccountRef.current.version !== accountVersion) return;
                    void refreshCodeMessages(sid);
                    showToast(
                      current.status === 'recovered'
                        ? '原生会话已恢复'
                        : current.status === 'recovering'
                          ? '正在恢复原生会话'
                          : current.status === 'recovery_blocked'
                            ? '账号不一致，已暂停恢复'
                            : current.status === 'reset_required'
                              ? '已放弃恢复'
                              : '恢复失败，请查看提示'
                    );
                  })
                  .catch((err: unknown) => {
                    if (codeAccountRef.current.version !== accountVersion) return;
                    if (codeRecoveryVersionRef.current[sid] !== actionVersion) return;
                    showToast(
                      err instanceof ApiClientError
                        ? err.userMessage
                        : '恢复失败，请稍后重试'
                    );
                  })
                  .finally(() => {
                    if (codeAccountRef.current.version === accountVersion) setCodeRecoveryBusy(false);
                  });
              }}
              onRetryRecovery={() => {
                if (!sid) return;
                // V5-WIN-02 r10（M3-SPEC-09）：重试恢复同样是派发型写动作，按会话归属与当前目标许可门禁复核。
                const recoveryGate = resolveCodeSessionWriteGate(sid);
                if (!recoveryGate.ok) {
                  const blocked = describeCodeWriteBlock(recoveryGate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  return;
                }
                const recoveryFingerprint = captureCodeTargetFingerprint();
                if (!recoveryFingerprint) {
                  showToast('恢复未重发', workerPermitPendingGateDetail(workerSurface));
                  return;
                }
                const recoveryReplayGuard = () =>
                  isCodeTargetFingerprintUnchanged(recoveryFingerprint) &&
                  resolveCodeSessionWriteGate(sid).ok;
                const accountVersion = codeAccountRef.current.version;
                const actionVersion = (codeRecoveryVersionRef.current[sid] ?? 0) + 1;
                codeRecoveryVersionRef.current[sid] = actionVersion;
                setCodeRecoveryBusy(true);
                void api
                  .retryCodeRecovery(sid, { beforeAuthReplay: recoveryReplayGuard })
                  .then(async (dto) => {
                    if (codeAccountRef.current.version !== accountVersion) return;
                    const current = await resolveRecoveryAction(dto, actionVersion, accountVersion);
                    if (!current || codeAccountRef.current.version !== accountVersion) return;
                    void refreshCodeMessages(sid);
                    showToast(
                      current.status === 'recovered'
                        ? '原生会话已恢复'
                        : current.status === 'recovering'
                          ? '正在恢复原生会话'
                          : current.status === 'recovery_blocked'
                          ? '账号不一致，已暂停恢复'
                          : current.status === 'reset_required'
                            ? '已放弃恢复'
                            : '恢复失败，请查看提示'
                    );
                  })
                  .catch((err: unknown) => {
                    if (codeAccountRef.current.version !== accountVersion) return;
                    if (codeRecoveryVersionRef.current[sid] !== actionVersion) return;
                    showToast(
                      err instanceof ApiClientError
                        ? err.userMessage
                        : '恢复失败，请稍后重试'
                    );
                  })
                  .finally(() => {
                    if (codeAccountRef.current.version === accountVersion) setCodeRecoveryBusy(false);
                  });
              }}
              onAbandonRecovery={() => {
                if (!sid) return;
                const accountVersion = codeAccountRef.current.version;
                const isOriginalAccount = () =>
                  codeAccountRef.current.version === accountVersion;
                const originViewVersion = codeViewRef.current.version;
                const isOriginalView = () =>
                  codeViewRef.current.version === originViewVersion &&
                  codeViewRef.current.sessionId === sid &&
                  !codeViewRef.current.draftOpen &&
                  codeViewRef.current.pathname.startsWith('/code');
                codeRecoveryVersionRef.current[sid] =
                  (codeRecoveryVersionRef.current[sid] ?? 0) + 1;
                setCodeRecoveryBusy(true);
                void api
                  .abandonCodeRecovery(sid)
                  .then(async (dto) => {
                    if (!isOriginalAccount()) return;
                    applyCodeRecovery(dto);
                    void refreshCodeMessages(sid);
                    if (dto.status !== 'reset_required') {
                      showToast('恢复状态已变化', '请查看原会话的最新状态');
                      return;
                    }
                    if (!isOriginalView()) {
                      showToast('已放弃恢复', '可返回原会话新建并带摘要');
                      return;
                    }
                    // 旧服务端未返回摘要时，先保留已加载的消息；尚未加载则补读。
                    let oldMessages = codeMessagesBySessionRef.current[sid];
                    if (!dto.handoffSummary?.trim() && oldMessages === undefined) {
                      try {
                        const result = await api.listCodeMessages(sid);
                        if (!isOriginalAccount()) return;
                        oldMessages = Array.isArray(result.items) ? result.items : [];
                      } catch {
                        if (!isOriginalAccount()) return;
                        showToast('读取旧会话摘要失败', '放弃已成功，聊天记录已保留，请稍后重试');
                        return;
                      }
                    }
                    const summary = dto.handoffSummary?.trim()
                      ? dto.handoffSummary
                      : (oldMessages ?? [])
                          .slice(-20)
                          .map((message) => message.content.trim())
                          .filter(Boolean)
                          .join('\n')
                          .slice(0, 4000);
                    if (!isOriginalView()) {
                      showToast('已放弃恢复', '可返回原会话新建并带摘要');
                      return;
                    }
                    setCodeDraftProjectId(activeCodeSession?.projectId ?? null);
                    setCodeDraftAgentId(activeCodeSession?.agentId ?? null);
                    setCodeDraftRuntimeKind(activeCodeSession?.runtimeKind ?? null);
                    setCodeDraftInitialContent(summary);
                    leaveAttentionVisit();
                    setCodeDraftOpen(true);
                    showToast(
                      '已打开新会话草稿',
                      summary ? '请确认摘要后再发送' : '旧会话暂无可用摘要，请输入任务后发送'
                    );
                  })
                  .catch((err: unknown) => {
                    if (!isOriginalAccount()) return;
                    showToast(
                      err instanceof ApiClientError
                        ? err.userMessage
                        : '放弃恢复失败，请稍后重试'
                    );
                  })
                  .finally(() => {
                    if (isOriginalAccount()) setCodeRecoveryBusy(false);
                  });
              }}
              onDismissRecovery={() => {
                if (!sid) return;
                codeRecoveryVersionRef.current[sid] =
                  (codeRecoveryVersionRef.current[sid] ?? 0) + 1;
                delete codeRecoverySnapshotRef.current[sid];
                setCodeRecoveryBySession((prev) => {
                  const next = { ...prev };
                  delete next[sid];
                  return next;
                });
              }}
              worktree={sid ? codeWorktreeBySession[sid] ?? null : null}
              worktreeBusy={sid ? Boolean(codeWorktreeBusyBySession[sid]) : false}
              onRefreshWorktree={() => {
                if (sid) void refreshCodeWorktree(sid);
              }}
              onKeepWorktree={(keep) => {
                if (!sid || codeWorktreeBusyBySession[sid]) return;
                // V5-WIN-02 r10（M3-SPEC-09）：worktree 写动作按会话实际归属与当前目标许可复核。
                const worktreeGate = resolveCodeSessionWriteGate(sid);
                if (!worktreeGate.ok) {
                  const blocked = describeCodeWriteBlock(worktreeGate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  return;
                }
                const worktreeFingerprint = captureCodeTargetFingerprint();
                if (!worktreeFingerprint) {
                  showToast('隔离目录操作未发起', workerPermitPendingGateDetail(workerSurface));
                  return;
                }
                const worktreeReplayGuard = () =>
                  isCodeTargetFingerprintUnchanged(worktreeFingerprint) &&
                  resolveCodeSessionWriteGate(sid).ok;
                codeWorktreeVersionRef.current[sid] =
                  (codeWorktreeVersionRef.current[sid] ?? 0) + 1;
                setCodeWorktreeBusyBySession((prev) => ({ ...prev, [sid]: true }));
                void api
                  .keepCodeWorktree(sid, keep, { beforeAuthReplay: worktreeReplayGuard })
                  .then(async (res) => {
                    setCodeWorktreeBySession((prev) => ({ ...prev, [sid]: res.worktree }));
                    await refreshCodeWorktree(sid);
                    showToast(keep ? '已保留隔离目录' : '已取消保留隔离目录');
                  })
                  .catch((err: unknown) => {
                    showToast(
                      '保留设置失败',
                      err instanceof ApiClientError ? err.userMessage : '请稍后重试'
                    );
                  })
                  .finally(() => {
                    setCodeWorktreeBusyBySession((prev) => ({ ...prev, [sid]: false }));
                  });
              }}
              onMergeWorktree={() => {
                if (!sid || codeWorktreeBusyBySession[sid]) return;
                // V5-WIN-02 r10（M3-SPEC-09）：合并回主分支在会话所属电脑执行，按实际归属与当前目标许可复核。
                const worktreeGate = resolveCodeSessionWriteGate(sid);
                if (!worktreeGate.ok) {
                  const blocked = describeCodeWriteBlock(worktreeGate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  return;
                }
                const worktreeFingerprint = captureCodeTargetFingerprint();
                if (!worktreeFingerprint) {
                  showToast('隔离目录操作未发起', workerPermitPendingGateDetail(workerSurface));
                  return;
                }
                const worktreeReplayGuard = () =>
                  isCodeTargetFingerprintUnchanged(worktreeFingerprint) &&
                  resolveCodeSessionWriteGate(sid).ok;
                codeWorktreeVersionRef.current[sid] =
                  (codeWorktreeVersionRef.current[sid] ?? 0) + 1;
                setCodeWorktreeBusyBySession((prev) => ({ ...prev, [sid]: true }));
                void api
                  .mergeCodeWorktree(sid, { beforeAuthReplay: worktreeReplayGuard })
                  .then(async (res) => {
                    if (res.merged) {
                      showToast(
                        '已合并回主分支',
                        res.cleanup?.removed
                          ? 'worktree 已自动清理'
                          : `worktree 已保留：${res.cleanup?.reasons.join('；') ?? '清理未完成'}`
                      );
                    } else {
                      showToast(
                        res.conflict ? '合并冲突' : '合并失败',
                        res.conflict
                          ? `冲突文件：${res.conflictFiles.slice(0, 6).join('、')}`
                          : res.error ?? '请检查主项目状态'
                      );
                    }
                    await refreshCodeWorktree(sid);
                    void refreshCodeWorkspace();
                  })
                  .catch(async (err: unknown) => {
                    showToast(
                      '合并失败',
                      err instanceof Error ? err.message : '请检查主项目状态'
                    );
                    await refreshCodeWorktree(sid);
                  })
                  .finally(() => {
                    setCodeWorktreeBusyBySession((prev) => ({ ...prev, [sid]: false }));
                  });
              }}
              onCleanupWorktree={() => {
                if (!sid || codeWorktreeBusyBySession[sid]) return;
                // V5-WIN-02 r10（M3-SPEC-09）：清理隔离目录在会话所属电脑执行，按实际归属与当前目标许可复核。
                const worktreeGate = resolveCodeSessionWriteGate(sid);
                if (!worktreeGate.ok) {
                  const blocked = describeCodeWriteBlock(worktreeGate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  return;
                }
                const worktreeFingerprint = captureCodeTargetFingerprint();
                if (!worktreeFingerprint) {
                  showToast('隔离目录操作未发起', workerPermitPendingGateDetail(workerSurface));
                  return;
                }
                const worktreeReplayGuard = () =>
                  isCodeTargetFingerprintUnchanged(worktreeFingerprint) &&
                  resolveCodeSessionWriteGate(sid).ok;
                codeWorktreeVersionRef.current[sid] =
                  (codeWorktreeVersionRef.current[sid] ?? 0) + 1;
                setCodeWorktreeBusyBySession((prev) => ({ ...prev, [sid]: true }));
                void api
                  .cleanupCodeWorktree(sid, { beforeAuthReplay: worktreeReplayGuard })
                  .then(async (res) => {
                    showToast(
                      res.removed ? '已清理 worktree' : 'worktree 已保留',
                      res.removed
                        ? '分支与目录已删除'
                        : res.reasons.join('；') || '仍有风险，未删除'
                    );
                    await refreshCodeWorktree(sid);
                    void refreshCodeWorkspace();
                  })
                  .catch(async (err: unknown) => {
                    showToast(
                      '清理失败',
                      err instanceof Error ? err.message : '请稍后重试'
                    );
                    await refreshCodeWorktree(sid);
                  })
                  .finally(() => {
                    setCodeWorktreeBusyBySession((prev) => ({ ...prev, [sid]: false }));
                  });
              }}
              onAbort={async () => {
                if (!sid) return;
                const result = await api.abortCodeSession(sid);
                setCodeSessions((prev) =>
                  prev.map((s) =>
                    s.id === sid
                      ? {
                          ...s,
                          status: 'aborted',
                          stopRequestedAt: result.stopRequestedAt ?? null,
                        }
                      : s
                  )
                );
                if (result.stopping) {
                  showToast('正在停止当前任务', '15 秒内请勿重复发送');
                }
                setCodeApprovals((prev) =>
                  prev.map((a) =>
                    a.codeSessionId === sid && a.status === 'pending'
                      ? { ...a, status: 'aborted' }
                      : a
                  )
                );
                setCodeConcurrentBySession((prev) => {
                  const next = { ...prev };
                  delete next[sid];
                  return next;
                });
                setCodeStreamBySession((prev) => {
                  const next = { ...prev };
                  delete next[sid];
                  return next;
                });
                delete codeStreamPartsRef.current[sid];
                setCodeThoughtBySession((prev) => {
                  const next = { ...prev };
                  delete next[sid];
                  return next;
                });
              }}
              onDecideApproval={async (approvalId, decision) => {
                const scope = codeSourceReadRef.current;
                // V5-WIN-02 r11（M3-SPEC-09）：按实际审批卡 ID 从最新数据解析归属会话与原卡来源，
                // 校验匹配的待处理项后统一走会话写门禁；未知数据失败关闭，不放行。
                const approvalGate = resolveCodeApprovalCardGate(approvalId);
                const knownApproval = approvalGate.card;
                const approvalSessionId = approvalGate.sessionId;
                if (!approvalGate.ok || !knownApproval || !approvalSessionId) {
                  const blocked = describeCodeWriteBlock(approvalGate, workerSurface);
                  showToast(blocked.title, blocked.message);
                  throw new Error(blocked.message);
                }
                const approvalFingerprint = captureCodeTargetFingerprint();
                const approvalReplayGuard = () =>
                  approvalFingerprint !== null &&
                  isCodeTargetFingerprintUnchanged(approvalFingerprint) &&
                  resolveCodeSessionWriteGate(approvalSessionId).ok;
                let res: Awaited<ReturnType<NBotApiClient['decideCodeApproval']>>;
                try {
                  res = await api.decideCodeApproval(
                    approvalId,
                    decision,
                    { beforeAuthReplay: approvalReplayGuard }
                  );
                } catch (error) {
                  if (error instanceof ApiClientError && error.status === 409) {
                    void refreshCodeSources(approvalSessionId);
                    showToast('审批状态已变化', codeActivityConflictMessage(error) ?? '当前活动状态已变化，请重新读取后重试。');
                  }
                  throw error;
                }
                if (codeSourceReadRef.current !== scope) return;
                scope.epoch += 1;
                if (res.status !== 'pending') scope.settledApprovals.add(approvalId);
                const latestApprovals = codeApprovalsRef.current;
                const matched = latestApprovals.find((a) => a.id === approvalId);
                const targetSid = matched?.codeSessionId ?? approvalSessionId;
                if (decision === 'abort') {
                  for (const item of latestApprovals) {
                    if (item.codeSessionId === targetSid && item.status === 'pending') scope.settledApprovals.add(item.id);
                  }
                }
                setCodeApprovals((prev) =>
                  prev.map((a) => {
                    if (a.id === approvalId) {
                      return {
                        ...a,
                        status: res.status as CodeApprovalStatus,
                        decidedAt: res.decidedAt,
                        decisionKind:
                          res.decisionKind ?? a.decisionKind ?? null,
                        ruleId: res.ruleId ?? a.ruleId ?? null,
                      };
                    }
                    if (
                      decision === 'abort' &&
                      targetSid &&
                      a.codeSessionId === targetSid &&
                      a.status === 'pending'
                    ) {
                      return { ...a, status: 'aborted', decidedAt: res.decidedAt };
                    }
                    return a;
                  })
                );
                if (targetSid) {
                  setCodeSessions((prev) =>
                    prev.map((s) =>
                      s.id === targetSid
                        ? {
                            ...s,
                            status: decision === 'abort' ? 'aborted' : 'running',
                          }
                        : s
                    )
                  );
                  if (decision === 'abort') {
                    setCodeConcurrentBySession((prev) => {
                      const next = { ...prev };
                      delete next[targetSid];
                      return next;
                    });
                  }
                }
                if (decision === 'always_allow') {
                  showToast(
                    '已添加总是允许规则',
                    '仅当前工作区 + 完全相同操作生效，可随时撤销'
                  );
                  void refreshCodeRules();
                } else if (decision === 'deny') {
                  showToast('已拒绝本次操作', '本地文件保持零改动');
                }
                // 成功决议已使旧快照失效；显式重取由服务端判定历史，不能让并发实时刷新被丢弃后留下空列表。
                if (res.status !== 'pending' && targetSid) void refreshCodeSources(targetSid);
              }}
              questions={
                activeCodeSessionId
                  ? codeQuestionsBySession[activeCodeSessionId] ?? []
                  : []
              }
              runtimeEvents={
                activeCodeSessionId
                  ? codeRuntimeEventsBySession[activeCodeSessionId] ?? []
                  : []
              }
              onAnswerQuestion={handleAnswerCodeQuestion}
              onForkSession={handleForkCodeSession}
              onInjectWorkflow={(projectId) =>
                api.injectProjectWorkflow(projectId)
              }
            />
          );
        }

        if (activeConversation) {
          const cid = activeConversation.id;
          const slot = streamingByConv[cid];
          const retryContent = lastUserMsgByConv[cid];
          const draft = draftByConv[cid] ?? '';
          const isGroup = activeConversation.kind === 'group';
          const groupBots = activeConversation.members.filter(
            (m) => m.memberType === 'bot'
          );
          const groupHumanCount = activeConversation.members.filter(
            (m) => m.memberType === 'user'
          ).length;
          const showDiscussBtn =
            isGroup &&
            groupHumanCount >= 2 &&
            activeConversation.groupMode !== 'A';
          const discussArmed = Boolean(triggerCollabArmedByConv[cid]);
          // 允许中文字符紧贴输入 @ 唤醒助手选择器，同时排除邮箱地址片段
          const showMentionPicker =
            isGroup && /(?:^|[^A-Za-z0-9._-])@[^\s@]*$/.test(draft);

          const handleStopActive = async () => {
            try {
              await api.stopConversation(cid);
              setCollabByConv((prev) => ({ ...prev, [cid]: null }));
            } catch (err) {
              setErrorByConv((prev) => ({
                ...prev,
                [cid]:
                  err instanceof ApiClientError
                    ? {
                        userMessage: err.userMessage,
                        detailMessage: err.message,
                      }
                    : { userMessage: '停止生成请求失败，请重试' },
              }));
            }
          };

          return wrapOwnerBanner(
            <ChatThread
              key={cid}
              api={api}
              userRole={user.role}
              conversation={activeConversation}
              messages={messagesByConv[cid] ?? []}
              isStreaming={Boolean(slot?.pending)}
              streamingText={slot?.text ?? ''}
              streamingBotName={slot?.botName}
              streamingBotColor={slot?.botColor}
              streamingBotAvatarId={slot?.botAvatarId}
              streamingToolCalls={slot?.toolCalls}
              draft={draft}
              onDraftChange={(next) =>
                setDraftByConv((prev) => ({ ...prev, [cid]: next }))
              }
              onSend={(content, clientMsgId, images, pdfDraftId) =>
                sendToConversation(activeConversation, content, clientMsgId, images, pdfDraftId)
              }
              onStop={handleStopActive}
              allowImages={activeAllowImages}
              onRenameConversation={
                isGroup && !isOwner
                  ? undefined
                  : async (title) => {
                      const updated = await api.renameConversation(cid, {
                        title,
                      });
                      setConversations((prev) =>
                        prev.map((c) =>
                          c.id === updated.id
                            ? mergeConversationDto(c, updated)
                            : c
                        )
                      );
                    }
              }
              onArchiveConversation={
                isGroup && !isOwner
                  ? undefined
                  : () =>
                      handleArchiveConversation(cid, { silentError: true })
              }
              chatError={errorByConv[cid]}
              onOpenSearch={() => setChatSearchOpen(true)}
              focusMessageId={chatFocusByConv[cid] ?? null}
              summary={chatSummaryByConv[cid] ?? null}
              onHandoffToCode={
                isOwnerRole
                  ? (content) =>
                      setChatToCodeSource({
                        title: activeConversation.title,
                        content,
                      })
                  : undefined
              }
              headerRightSlot={
                isGroup ? (
                  <GroupCollabPopover
                    conversation={activeConversation}
                    collabState={collabByConv[cid] ?? null}
                    canEditMaxRounds={isOwner}
                    onUpdateMode={async (patch) => {
                      const updated = await api.updateConversationMode(
                        cid,
                        patch
                      );
                      setConversations((prev) =>
                        prev.map((c) =>
                          c.id === updated.id
                            ? mergeConversationDto(c, updated)
                            : c
                        )
                      );
                    }}
                    onStop={handleStopActive}
                    triggerCollabArmed={discussArmed}
                    onArmTriggerCollab={() =>
                      setTriggerCollabArmedByConv((prev) => ({
                        ...prev,
                        [cid]: !prev[cid],
                      }))
                    }
                  />
                ) : undefined
              }
              aboveComposerSlot={
                (activeConversation.kind === 'dm' && isOwnerRole) ||
                showMentionPicker ? (
                  <div className="flex flex-col gap-1">
                    {activeConversation.kind === 'dm' && isOwnerRole && (
                      <WorkerDevicePicker
                        key={activeConversation.id}
                        options={chatWorkerTarget.options}
                        selected={chatWorkerTarget.selected}
                        selectedState={chatWorkerTarget.selectedState}
                        loaded={chatWorkerTarget.loaded}
                        loading={chatWorkerTarget.loading}
                        loadError={chatWorkerTarget.loadError}
                        notice={chatWorkerTarget.notice}
                        onOpen={() => void chatWorkerTarget.refreshDevices()}
                        onRefresh={() => void chatWorkerTarget.refreshDevices()}
                        onSelect={chatWorkerTarget.selectTarget}
                        onClear={chatWorkerTarget.clearSelection}
                      />
                    )}
                    {showMentionPicker && (
                      <MentionPicker
                        bots={groupBots}
                        visible={showMentionPicker}
                        onSelect={(bot) => {
                          setDraftByConv((prev) => {
                            const cur = prev[cid] ?? '';
                            const replaced = cur.replace(
                              /@[^\s]*$/,
                              `@${bot.name} `
                            );
                            return { ...prev, [cid]: replaced };
                          });
                          setMentionsByConv((prev) => ({
                            ...prev,
                            [cid]: Array.from(
                              new Set([...(prev[cid] ?? []), bot.id])
                            ),
                          }));
                        }}
                      />
                    )}
                  </div>
                ) : undefined
              }
              composerLeftSlot={
                showDiscussBtn ? (
                  <button
                    type="button"
                    onClick={() =>
                      setTriggerCollabArmedByConv((prev) => ({
                        ...prev,
                        [cid]: !prev[cid],
                      }))
                    }
                    aria-pressed={discussArmed}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full border text-xs font-semibold cursor-pointer"
                    style={{
                      backgroundColor: discussArmed
                        ? 'var(--ink-btn)'
                        : 'var(--subtle-bg)',
                      color: discussArmed
                        ? 'var(--ink-btn-text)'
                        : 'var(--text)',
                      borderColor: discussArmed
                        ? 'var(--ink-btn)'
                        : 'var(--border)',
                    }}
                  >
                    <Sparkles size={12} />
                    <span>{discussArmed ? '已选发起讨论' : '发起讨论'}</span>
                  </button>
                ) : undefined
              }
              renderMessageFooter={(msg) => {
                const mems = extractedByMsgId[msg.id];
                if (!mems || mems.length === 0) return null;
                return (
                  <div className="flex flex-col gap-1">
                    {mems.map((mem) => (
                      <MemoryInlineToast
                        key={mem.id}
                        memory={mem}
                        onEdit={async (memoryId, patch) => {
                          const updated = await api.updateMemory(memoryId, patch);
                          setExtractedByMsgId((prev) => ({
                            ...prev,
                            [msg.id]: (prev[msg.id] ?? []).map((item) =>
                              item.id === memoryId ? updated : item
                            ),
                          }));
                        }}
                        onDelete={async (memoryId) => {
                          await api.deleteMemory(memoryId);
                          setExtractedByMsgId((prev) => ({
                            ...prev,
                            [msg.id]: (prev[msg.id] ?? []).filter(
                              (item) => item.id !== memoryId
                            ),
                          }));
                        }}
                      />
                    ))}
                  </div>
                );
              }}
              onRetry={
                isOwner && retryContent
                  ? () => {
                      void sendToConversation(
                        activeConversation,
                        retryContent,
                        makeRetryMsgId()
                      ).catch(() => undefined);
                    }
                  : undefined
              }
            />
          );
        }

        return wrapOwnerBanner(
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="max-w-md text-center flex flex-col items-center gap-4">
              <BotAvatar color="teal" size={48} label="家庭生活助理" />
              <h2 className="text-base font-bold">
                欢迎来到 NBot，{user.displayName}
              </h2>
              <p
                className="text-xs leading-relaxed"
                style={{ color: 'var(--muted)' }}
              >
                当前暂无聊天记录。选择左侧或下方对家人开放的助手，即可开始文字或语音对话。
              </p>
              {bots.length > 0 && (
                <div className="flex flex-wrap justify-center gap-2 pt-1">
                  {bots.map((bot) => (
                    <button
                      key={bot.id}
                      type="button"
                      onClick={() => void handleOpenBotDm(bot)}
                      className="inline-flex items-center gap-2 px-3.5 py-2 rounded-full border text-xs font-semibold cursor-pointer"
                      style={{
                        backgroundColor: 'var(--card-bg)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      <BotAvatar
                        color={bot.avatarColor}
                        size={20}
                        label={bot.name}
                      />
                      <span>{bot.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        );
      }}
      />
        </div>
      </div>
      <NewConversationModal
        open={newConversationOpen}
        bots={bots}
        models={bareModels}
        error={newConversationError}
        onClose={() => {
          setNewConversationOpen(false);
          setNewConversationError(null);
        }}
        onPickBot={handleOpenBotDm}
        onPickModel={handleOpenModelDm}
      />
      <CreateGroupModal
        open={createGroupOpen}
        bots={bots}
        onClose={() => setCreateGroupOpen(false)}
        onCreated={(created) => {
          openConversation(created);
        }}
      />
      <ArchivedConversationsSheet
        open={archivedOpen}
        items={archivedConversations}
        isOwner={isOwnerRole}
        busyId={archivedBusyId}
        closeOnEscape={!deleteTarget}
        onClose={() => setArchivedOpen(false)}
        onRestore={handleRestoreArchived}
        onPurge={handleRequestDelete}
      />
      <DeleteConversationDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget?.title ?? ''}
        kind={deleteTarget?.kind ?? 'dm'}
        busy={deleteSaving}
        error={deleteError}
        onClose={() => {
          if (!deleteSaving) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={() => void handleDeleteConfirm()}
      />
      <CodeArchivedSheet
        open={archivedCodeOpen}
        items={archivedCodeSessions}
        busyId={archivedCodeBusyId}
        error={archivedCodeError}
        onClose={() => {
          setArchivedCodeOpen(false);
          setArchivedCodeError(null);
        }}
        onRestore={(session) => void handleUnarchiveCodeSession(session.id)}
        onPurge={(session) => handleRequestDeleteCodeSession(session)}
        onOpen={handleOpenArchivedCodeSession}
      />
      <DeleteCodeSessionDialog
        open={Boolean(deleteCodeTarget)}
        sessionTitle={deleteCodeTarget?.title ?? ''}
        busy={deleteCodeBusy}
        error={deleteCodeError}
        onCancel={() => {
          if (!deleteCodeBusy) {
            setDeleteCodeTarget(null);
            setDeleteCodeError(null);
          }
        }}
        onConfirm={() => void handleConfirmDeleteCodeSession()}
      />
      <RenameConversationDialog
        open={Boolean(renameTarget)}
        initialTitle={renameTarget?.title ?? ''}
        saving={renameSaving}
        error={renameError}
        onClose={() => {
          if (!renameSaving) {
            setRenameTarget(null);
            setRenameError(null);
          }
        }}
        onSave={(title) => void handleRenameSave(title)}
      />
      {isOwner && (
        <WorkflowUpgradeModal
          open={Boolean(workflowUpgradeTarget)}
          projectId={workflowUpgradeTarget?.id ?? null}
          projectName={workflowUpgradeTarget?.name ?? ''}
          projectPath={workflowUpgradeTarget?.absPath ?? ''}
          onClose={() => setWorkflowUpgradeProjectId(null)}
          onPreview={(projectId) => api.previewCodeWorkflowUpgrade(projectId)}
          onApply={(projectId, expectedBundleVersion) =>
            api.applyCodeWorkflowUpgrade(projectId, expectedBundleVersion)
          }
          onApplied={handleWorkflowUpgradeApplied}
        />
      )}
      {isOwner && (
        <AddWorkspaceDialog
          open={addWorkspaceOpen}
          onClose={() => setAddWorkspaceOpen(false)}
          onSubmit={handleAddWorkspace}
          localDirectoryTarget={localDirectoryTarget}
        />
      )}
      {isOwner && (
        <LegacyProjectClaimDialog
          open={Boolean(legacyClaimRequest)}
          projectName={legacyClaimRequest?.name ?? ''}
          absPath={legacyClaimRequest?.absPath ?? ''}
          busy={legacyClaimBusy}
          error={legacyClaimError}
          // V5-WIN-02 r10（M3-ENG-09/M3-SPEC-09）：目标快照/许可/选机变化时旧确认同步失效，禁用确认并提示重新确认。
          confirmDisabled={legacyClaimTargetInvalid}
          targetNotice={legacyClaimTargetInvalid ? LEGACY_CLAIM_TARGET_CHANGED_NOTICE : null}
          // V5-WIN-02 r10（M3-ENG-10）：状态浮层入口关闭后把焦点还给侧栏电脑状态触发按钮。
          returnFocusFallback={
            legacyClaimRequest?.origin === 'popover-authorize'
              ? statusPopoverTriggerElement
              : undefined
          }
          onConfirm={() => void handleConfirmLegacyClaim()}
          onCancel={handleCancelLegacyClaim}
        />
      )}
      <ToastHost toast={toast} onDismiss={dismissToast} />
      {chatSearchOpen && (
        <ChatSearchModal
          api={api}
          conversationId={activeConvId ?? undefined}
          onClose={() => setChatSearchOpen(false)}
          onSelect={(hit: ChatSearchHitDto) => {
            const conv = conversations.find(
              (c) => c.id === hit.conversationId
            );
            if (conv) {
              openConversation(conv);
            } else {
              setActiveConvId(hit.conversationId);
            }
            setChatFocusByConv((prev) => ({
              ...prev,
              [hit.conversationId]: hit.messageId,
            }));
            setChatSearchOpen(false);
          }}
        />
      )}
      {chatToCodeSource && (
        <ChatToCodeModal
          online={effectiveOnline}
          dispatchReady={effectiveDispatchReady}
          workerSurface={workerSurface}
          projects={effectiveCodeStatus?.projects ?? []}
          sourceTitle={chatToCodeSource.title}
          initialContent={chatToCodeSource.content}
          onClose={() => setChatToCodeSource(null)}
          onSubmit={async ({ projectId, content }) => {
            await handleCreateDraftSession({
              projectId,
              agentId: 'codex',
              permissionMode: 'approval',
              workflowSkill: 'auto',
              title: `Chat 转交：${chatToCodeSource.title}`.slice(0, 120),
              content,
              clientMsgId: crypto.randomUUID(),
            });
            setChatToCodeSource(null);
          }}
        />
      )}
      {codeInboxOpen && <CodeAttentionInbox
        key={userId}
        state={codeAttention}
        sessions={[...codeSessions, ...Object.values(codeExtraSessions)]}
        onClose={closeCodeAttention}
        onBeforeOpenSession={(entry) => {
          stagedAttentionVisit.current = codeAttention.beginVisit(entry.selected.sessionId, entry);
        }}
        onOpenSession={(item) => void openAttentionSession(item)}
      />}
    </>
  );
}

export interface AppProps {
  initialSession?: StoredSession | null;
  initialPath?: string;
  disableAutoWs?: boolean;
}

export function App({
  initialSession,
  initialPath,
  disableAutoWs = false,
}: AppProps = {}) {
  return (
    <AuthProvider
      initialSession={initialSession}
      disableAutoWs={disableAutoWs}
    >
      <AppContent initialPath={initialPath} />
    </AuthProvider>
  );
}

export default App;
