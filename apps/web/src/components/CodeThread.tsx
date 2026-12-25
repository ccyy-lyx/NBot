/**
 * Code 远程工作台主会话视图（apps/web，仅主人挂载）
 * 职责：
 * 1) 顶部展示当前授权项目与按需接入工作流入口（电脑状态统一在左下角头像旁）；
 * 2) 当同目录存在 >=2 活跃会话时醒目提示并发覆盖风险（通过审批把控写入顺序）；
 * 3) 嵌入逐行彩色 Diff 永久审批卡片、消息工作流技能标签、10 项带描述下拉；
 * 4) 目标电脑离线时明确禁用发送与语音并按当前模式提示原因，但允许完整查阅历史记录与 Diff。
 */
import {
  AlertTriangle,
  Folder,
  FolderGit2,
  GitBranch,
  Lock,
  MoreHorizontal,
  Paperclip,
  RotateCcw,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { useRef, useState, useMemo, useEffect } from 'react';
import {
  BUILTIN_WORKFLOW_SKILLS,
  CODE_AGENT_DISPLAY_NAMES,
  getWorkflowSkillMeta,
  type CodeAgentCapabilitiesDto,
  type CodeAgentActivityDto,
  type CodeAgentQueueStateDto,
  type CodeAgentId,
  type CodeApprovalDecision,
  type CodeApprovalDto,
  type CodeAttachmentMetaDto,
  type CodeMessageDto,
  type CodeMessageEventItem,
  type CodeModelPreferencesDto,
  type CodePermissionRuleDto,
  type CodeQuestionDto,
  type CodeRecoveryDto,
  type CodeSessionDto,
  type CodeStreamEventDto,
  type CodeSubagentRunDto,
  type CodeWorktreeStatusDto,
  type CodeToolMeta,
  type CodeWebSearchMode,
  type CodeWorkspaceStatusDto,
  type CodeWorkflowMode,
  type InjectWorkflowResp,
  type WorkflowSkillId,
  type WorkflowSkillMeta,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import { useStreamFollow } from '../hooks/useStreamFollow';
import type { NBotApiClient } from '../lib/api';
import type { ContextQueuedSend } from '../hooks/useCodeSendQueue';
import type { CodeModelPreferencePatch } from '../lib/codeModelPreferences';
import { normalizeLegacyEvents } from '../lib/codeEvents';
import { deriveCodeTimelineItems } from '../lib/codeTimeline';
import {
  WORKER_SESSION_NOT_ON_TARGET_HINT,
  workerOfflineComposerHint,
  workerPermitPendingComposerHint,
  type WorkerSurfaceMode,
} from '../lib/codeWorkerCopy';
import { isCodeSessionOnTargetDevice } from '../lib/codeStatusSource';
import { AgentModelControl, type CodeAgentSettingsParams } from './AgentModelControl';
import { ApprovalDiffCard } from './ApprovalDiffCard';
import { ApprovalTargetPreview } from './ApprovalTargetPreview';
import { CodeTimelineMinimap } from './CodeTimelineMinimap';
import { SessionCapabilitiesPopover } from './SessionCapabilitiesPopover';
import { WebSearchMenu } from './WebSearchMenu';
import { WorkflowModeMenu } from './WorkflowModeMenu';
import { CodePlanPanel, type CodePlanStep } from './CodePlanPanel';
import { MessageMarkdown } from './message/MessageMarkdown';
import { CodeWorkLog } from './message/CodeWorkLog';
import { CodeThinkingRow } from './message/CodeThinkingRow';
import { MessageMeta } from './message/MessageMeta';
import { CodeSessionMenu } from './CodeSessionMenu';
import { CodeQuestionCard } from './CodeQuestionCard';
import { CodeRecoveryBanner } from './CodeRecoveryBanner';
import { CodeChildSessionBanner } from './CodeChildSessionBanner';
import { CodeRuntimeBadge } from './CodeRuntimeBadge';
import { CodeSubagentPanel } from './CodeSubagentPanel';
import { CodeWorktreePanel } from './CodeWorktreePanel';
import { CodeUsageBadge, type CodeUsageInfo } from './CodeUsageBadge';
import { ComposerBar } from './ComposerBar';
import { InjectWorkflowModal } from './InjectWorkflowModal';
import { OutsideApprovalCard } from './OutsideApprovalCard';
import { PermissionRulesDialog } from './PermissionRulesDialog';
import { WorkflowSkillDropdown } from './WorkflowSkillDropdown';

/** O9：消息旁的模式标签；历史消息无值时省略 */
const WORKFLOW_MODE_SHORT: Record<CodeWorkflowMode, string> = {
  nbot: 'NBot',
  native: '原生',
  off: '关闭',
};

/** S18：服务端原事项分类是唯一动作边界；缺失或未知分类一律按只读处理。 */
function isActiveSourceCard(item: Pick<CodeApprovalDto | CodeQuestionDto, 'cardClass'>): boolean {
  return item.cardClass === 'active';
}

function sourceInactiveLabel(reason?: CodeApprovalDto['inactiveReason']): string {
  switch (reason) {
    case 'archived':
      return '旧事项已归档';
    case 'superseded':
      return '旧事项已被新事项替代';
    case 'unavailable':
      return '旧事项当前不可用';
    default:
      return '历史事项仅供查看';
  }
}

function approvalStatusLabel(status: CodeApprovalDto['status']): string {
  switch (status) {
    case 'pending':
      return '仍待审批（历史，只读）';
    case 'approved':
      return '已批准';
    case 'rejected':
      return '已拒绝';
    case 'aborted':
      return '已中止';
    case 'withdrawn':
      return '已撤回';
    case 'interrupted_offline':
      return '因电脑离线已中断';
    default:
      return status;
  }
}

function questionStatusLabel(status: CodeQuestionDto['status']): string {
  switch (status) {
    case 'pending':
      return '仍待回答（历史，只读）';
    case 'answered':
      return '已回答';
    case 'closed':
      return '已关闭';
    default:
      return status;
  }
}

/** 历史审批保留真实详情与状态，但不复用带操作按钮的活动卡。 */
function CodeApprovalHistoryCard({ approval }: { approval: CodeApprovalDto }) {
  return (
    <article
      data-code-approval-id={approval.id}
      aria-label="历史审批（只读）"
      className="w-full rounded-3xl border p-4 flex flex-col gap-3 text-xs"
      style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex flex-col gap-0.5">
          <div className="font-bold text-sm">审批事项（历史）</div>
          <div style={{ color: 'var(--muted)' }}>
            {approval.sessionTitle ? '会话：' + approval.sessionTitle + ' · ' : ''}
            {approval.projectName ? '项目：' + approval.projectName : ''}
            {approval.targetPath ? ' · 文件：' + approval.targetPath : ''}
          </div>
        </div>
        <span
          className="px-2.5 py-1 rounded-full text-[11px] font-semibold shrink-0"
          style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
        >
          {approvalStatusLabel(approval.status)}
        </span>
      </div>
      <div
        className="rounded-xl px-3 py-1.5 text-[11px]"
        style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
      >
        {sourceInactiveLabel(approval.inactiveReason)}
      </div>
      <ApprovalTargetPreview approval={approval} />
    </article>
  );
}

/** 历史提问保留题目、真实状态和失效原因，不渲染输入控件或提交按钮。 */
function CodeQuestionHistoryCard({ question }: { question: CodeQuestionDto }) {
  return (
    <section
      data-code-question-id={question.id}
      aria-label="历史提问（只读）"
      className="rounded-xl border p-3 text-sm"
      style={{ borderColor: 'var(--border-soft)', backgroundColor: 'var(--card-bg)' }}
    >
      <div className="flex items-center justify-between gap-2 mb-2">
        <span className="font-medium">{question.title}</span>
        <span
          className="px-2 py-0.5 rounded-full text-[11px]"
          style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
        >
          {questionStatusLabel(question.status)}
        </span>
      </div>
      <div
        className="rounded-lg px-2 py-1.5 text-[11px]"
        style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
      >
        {sourceInactiveLabel(question.inactiveReason)}
      </div>
      {question.questions.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1 text-[12px]" style={{ color: 'var(--muted)' }}>
          {question.questions.map((item) => <li key={item.id}>{item.title}</li>)}
        </ul>
      )}
    </section>
  );
}

export interface CodeThreadProps {
  api: NBotApiClient;
  status: CodeWorkspaceStatusDto | null;
  /** V5-WIN-02 r9：目标电脑是否已确认可派发（同快照 online && canDispatch===true）；未传时兼容按 online。 */
  dispatchReady?: boolean;
  /** V5-WIN-02：桌面本地模式用「本机」口径，远程模式用「电脑」口径。 */
  workerSurface?: WorkerSurfaceMode;
  /** B2-2：agy 等活动锁状态；其他会话运行中时显示提示条 */
  agentActivity?: CodeAgentActivityDto | null;
  /** B2-2 S3：当前会话的 agy 排队态 */
  agentQueueInfo?: CodeAgentQueueStateDto | null;
  sessions: CodeSessionDto[];
  activeSession: CodeSessionDto | null;
  messages: CodeMessageDto[];
  approvals: CodeApprovalDto[];
  /** M9 S6：当前工作区「总是允许」规则 */
  rules?: CodePermissionRuleDto[];
  /** S3：当前会话未决的原生结构化提问 */
  questions?: CodeQuestionDto[];
  /** S3：当前会话持久事件（计划/用量/子代理/提问/审批） */
  runtimeEvents?: CodeStreamEventDto[];
  /** M1 S5：WS 连接态；非 online 时显示顶部状态条 */
  connectionState?: 'connecting' | 'online' | 'syncing' | 'offline';
  streamingText?: string;
  /** 流式思考；与正文分开，默认折叠，不拼进气泡 */
  streamingThought?: string;
  /** 按 eventId 读取单条完整事件（结果卡「展开完整输出」） */
  onLoadEvent?: (eventId: string) => Promise<CodeStreamEventDto | null>;
  workflowSkills?: readonly WorkflowSkillMeta[];
  selectedWorkflowSkill: WorkflowSkillId;
  draft: string;
  codeError?: string | null;
  concurrentCount: number;
  onSelectSession: (sessionId: string) => void;
  onWorkflowSkillChange: (skill: WorkflowSkillId) => void;
  onDraftChange: (next: string) => void;
  onSend: (
    content: string,
    clientMsgId: string,
    attachments?: CodeAttachmentMetaDto[]
  ) => Promise<void>;
  onAbort: () => Promise<void>;
  /** 中止/失败后重新发送上一条用户任务（不自动撤销已执行操作） */
  onRetryLast?: () => Promise<void> | void;
  /** S3：运行中默认排队，只有显式「打断并发送」才调用 onSend */
  queuedSends?: ContextQueuedSend[];
  onQueueSend?: (
    content: string,
    clientMsgId: string,
    attachments?: CodeAttachmentMetaDto[]
  ) => void;
  onRemoveQueued?: (queueItemId: string) => void;
  /** 失败队首的人工重试入口；不传时只展示错误 */
  onFlushQueued?: () => void;
  onDecideApproval: (
    approvalId: string,
    decision: CodeApprovalDecision
  ) => Promise<void>;
  /** M9 S6：应用 Agent / 模型 / 思考强度 / 权限 */
  onUpdateSettings: (params: CodeAgentSettingsParams) => Promise<void>;
  /** 模型/档位点选即生效；不传时回退到 onUpdateSettings 的“应用”按钮 */
  onUpdateModelSettings?: (params: CodeAgentSettingsParams) => Promise<void>;
  /** O9：工作流三模式 / 联网三态；保存后下一条消息生效 */
  onUpdateSessionModes?: (patch: {
    workflowMode?: CodeWorkflowMode;
    webSearchMode?: CodeWebSearchMode;
  }) => Promise<void>;
  /** 选择器内收藏/隐藏保存；组件独立测试可不传 */
  onSaveModelPreferences?: (
    agentId: CodeAgentId,
    patch: CodeModelPreferencePatch,
    expectedRevision: number
  ) => Promise<CodeModelPreferencesDto>;
  /** 旧服务端没有偏好快照时按需读取 */
  onLoadModelPreferences?: (
    agentId: CodeAgentId
  ) => Promise<CodeModelPreferencesDto | null>;
  /** 跳转设置页「模型可见性」 */
  onManageModelVisibility?: () => void;
  /** 按需读取模型目录；打开选择器或点刷新时调用 */
  onLoadCapabilities?: (
    agentId: CodeAgentId,
    refresh?: boolean,
    cwd?: string
  ) => Promise<CodeAgentCapabilitiesDto>;
  /** M9 S6：撤销「总是允许」规则 */
  onRevokeRule: (ruleId: string) => Promise<void>;
  onInjectWorkflow: (projectId: string) => Promise<InjectWorkflowResp>;
  /** S3：提交原生结构化提问答复 */
  onAnswerQuestion?: (
    questionId: string,
    answers: CodeQuestionDto['answers']
  ) => Promise<void>;
  /** S5：分叉原生会话（OpenCode 等支持的通道） */
  onForkSession?: () => Promise<void>;
  /** B2-1：父会话下的子任务 */
  subagentRuns?: CodeSubagentRunDto[];
  onStopSubagent?: (childSessionId: string) => void;
  onOpenSubagent?: (childSessionId: string) => void;
  /** B2-3：当前会话的 worktree 状态与操作 */
  worktree?: CodeWorktreeStatusDto | null;
  worktreeBusy?: boolean;
  onRefreshWorktree?: () => void;
  onMergeWorktree?: () => void;
  onKeepWorktree?: (keep: boolean) => void;
  onCleanupWorktree?: () => void;
  /** B2-4：原生会话恢复状态与操作 */
  recovery?: CodeRecoveryDto | null;
  recoveryBusy?: boolean;
  onConfirmRecovery?: () => void;
  onRetryRecovery?: () => void;
  onAbandonRecovery?: () => void;
  onDismissRecovery?: () => void;
  /** B2-6：子会话身份与返回父会话 */
  parentSessionTitle?: string | null;
  onBackToParent?: () => void;
  /** 会话生命周期：归档 / 删除 / 复制 ID */
  onArchiveSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onCopySessionId?: (sessionId: string) => void;
  /** Cursor 无正文时：打开 cursor-agent 草稿（不自动重放上一轮） */
  onFallbackCursorAgent?: () => void;
}

export function CodeThread({
  api,
  status,
  dispatchReady,
  agentActivity = null,
  agentQueueInfo = null,
  sessions,
  activeSession,
  messages,
  approvals,
  rules = [],
  questions = [],
  runtimeEvents = [],
  connectionState = 'online',
  streamingText = '',
  streamingThought = '',
  onLoadEvent,
  workflowSkills = BUILTIN_WORKFLOW_SKILLS,
  selectedWorkflowSkill,
  draft,
  codeError,
  concurrentCount,
  onSelectSession,
  onWorkflowSkillChange,
  onDraftChange,
  onSend,
  onAbort,
  onRetryLast,
  queuedSends = [],
  onQueueSend,
  onRemoveQueued,
  onFlushQueued,
  onDecideApproval,
  onUpdateSettings,
  onUpdateModelSettings,
  onUpdateSessionModes,
  onSaveModelPreferences,
  onLoadModelPreferences,
  onManageModelVisibility,
  onLoadCapabilities,
  onRevokeRule,
  onInjectWorkflow,
  onAnswerQuestion,
  onForkSession,
  subagentRuns = [],
  onStopSubagent,
  onOpenSubagent,
  worktree = null,
  worktreeBusy = false,
  onRefreshWorktree,
  onMergeWorktree,
  onKeepWorktree,
  onCleanupWorktree,
  recovery = null,
  recoveryBusy = false,
  onConfirmRecovery,
  onRetryRecovery,
  onAbandonRecovery,
  onDismissRecovery,
  parentSessionTitle = null,
  onBackToParent,
  onArchiveSession,
  onDeleteSession,
  onCopySessionId,
  onFallbackCursorAgent,
  workerSurface = 'remote',
}: CodeThreadProps) {
  const [injectOpen, setInjectOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [stoppingExpired, setStoppingExpired] = useState(false);
  const [attachments, setAttachments] = useState<CodeAttachmentMetaDto[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isCompact = useIsCompactViewport();
  const [runningSendMode, setRunningSendMode] = useState<'queue' | 'interrupt'>(
    'queue'
  );
  // M1 S16：停止请求 15 秒内显示“正在停止”；超时显示“待确认”，不永久卡住
  useEffect(() => {
    const requestedAt = activeSession?.stopRequestedAt;
    if (!requestedAt) {
      setStoppingExpired(false);
      return;
    }
    const elapsed = Date.now() - new Date(requestedAt).getTime();
    const remaining = 15_000 - elapsed;
    if (remaining <= 0) {
      setStoppingExpired(true);
      return;
    }
    setStoppingExpired(false);
    const timer = setTimeout(() => setStoppingExpired(true), remaining);
    return () => clearTimeout(timer);
  }, [activeSession?.stopRequestedAt]);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const headerMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!headerMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (!headerMenuRef.current?.contains(event.target as Node)) {
        setHeaderMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setHeaderMenuOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [headerMenuOpen]);
  const workerOnline = Boolean(status?.online);
  // V5-WIN-02 r10（M3-SPEC-09）：历史会话保留只读浏览；写动作必须按会话实际归属项目所在电脑核对。
  // 会话所属项目不在当前选中电脑的已授权项目内时，即使当前电脑已确认可派发也绝不借用其许可。
  const sessionOnOtherComputer = Boolean(
    activeSession && status && !isCodeSessionOnTargetDevice(activeSession.projectId, status)
  );
  // V5-WIN-02 r9：在线展示与写入许可分离；online 但 canDispatch 非 true/未知时仅保留浏览，发消息/排队禁用。
  const workerWriteAllowed =
    (typeof dispatchReady === 'boolean' ? workerOnline && dispatchReady : workerOnline) &&
    !sessionOnOtherComputer;
  // 审批/提问等会话内写动作被阻止时的通俗原因（与输入框提示同一口径）。
  const approvalWriteBlockedHint = sessionOnOtherComputer
    ? WORKER_SESSION_NOT_ON_TARGET_HINT
    : !workerOnline
      ? workerOfflineComposerHint(workerSurface)
      : !workerWriteAllowed
        ? workerPermitPendingComposerHint(workerSurface)
        : null;
  const isRunning =
    activeSession?.status === 'running' ||
    activeSession?.status === 'waiting_approval';
  const isWaitingSubagent = activeSession?.status === 'waiting_subagent';

  const sessionApprovals = activeSession
    ? approvals.filter((a) => a.codeSessionId === activeSession.id)
    : approvals.filter((a) => a.status === 'pending');
  const activeApprovals = sessionApprovals.filter(isActiveSourceCard);
  const historyApprovals = sessionApprovals.filter((approval) => !isActiveSourceCard(approval));
  const outsideApprovals = activeApprovals.filter(
    (approval) => approval.scope === 'outside'
  );
  const insideApprovals = activeApprovals.filter(
    (approval) => approval.scope !== 'outside'
  );

  const activeProject = activeSession
    ? status?.projects.find((p) => p.id === activeSession.projectId) ?? null
    : status?.projects[0] ?? null;

  const activeQuestions = questions.filter(isActiveSourceCard);
  const historyQuestions = questions.filter((question) => !isActiveSourceCard(question));
  const latestPlanEvent = [...runtimeEvents]
    .reverse()
    .find((event) => event.kind === 'plan');
  const planSteps: CodePlanStep[] = (() => {
    const raw = latestPlanEvent?.payload?.steps ?? latestPlanEvent?.payload?.plan;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item): CodePlanStep | null => {
        if (!item || typeof item !== 'object') return null;
        const record = item as Record<string, unknown>;
        const title =
          typeof record.title === 'string'
            ? record.title
            : typeof record.step === 'string'
              ? record.step
              : '';
        if (!title) return null;
        const status =
          record.status === 'completed' ||
          record.status === 'in_progress' ||
          record.status === 'failed' ||
          record.status === 'pending'
            ? record.status
            : undefined;
        return {
          id: typeof record.id === 'string' ? record.id : undefined,
          title,
          status,
        };
      })
      .filter((step): step is CodePlanStep => step !== null);
  })();

  const latestUsageEvent = [...runtimeEvents]
    .reverse()
    .find((event) => event.kind === 'usage');
  const usageInfo: CodeUsageInfo | null = latestUsageEvent?.payload
    ? {
        inputTokens: Number(latestUsageEvent.payload.inputTokens) || undefined,
        outputTokens: Number(latestUsageEvent.payload.outputTokens) || undefined,
        totalTokens: Number(latestUsageEvent.payload.totalTokens) || undefined,
        cost:
          typeof latestUsageEvent.payload.cost === 'number'
            ? latestUsageEvent.payload.cost
            : undefined,
        currency:
          typeof latestUsageEvent.payload.currency === 'string'
            ? latestUsageEvent.payload.currency
            : undefined,
        compaction:
          typeof latestUsageEvent.payload.compaction === 'string'
            ? latestUsageEvent.payload.compaction
            : undefined,
      }
    : null;

  const subagentEvents = runtimeEvents.filter(
    (event) => event.kind === 'subagent'
  );

  // 旧消息的 thought 可能是一条 delta 一个事件；展示前合并，避免「N 条」碎块。
  const normalizedMessages = useMemo(
    () =>
      (messages ?? [])
        .filter((message): message is CodeMessageDto => Boolean(message))
        .map((message) =>
          message.events.length > 0
            ? { ...message, events: normalizeLegacyEvents(message.events) }
            : message
        ),
    [messages]
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const lastMessageLength = normalizedMessages[normalizedMessages.length - 1]?.content.length ?? 0;
  const lastMessageId = normalizedMessages[normalizedMessages.length - 1]?.id ?? null;
  const canRetryLast =
    activeSession?.status === 'aborted' ||
    activeSession?.status === 'failed' ||
    activeSession?.status === 'interrupted_offline';
  const lastOwnerMessageId =
    [...normalizedMessages].reverse().find((message) => message.senderType === 'owner')?.id ?? null;
  const { showPill, onScroll, scrollToBottom } = useStreamFollow({
    containerRef: scrollRef,
    contentKey: `${normalizedMessages.length}:${lastMessageLength}:${streamingText.length}:${runtimeEvents.length}`,
    resetKey: `${activeSession?.id ?? ''}:${lastOwnerMessageId ?? ''}`,
    enabled: Boolean(activeSession),
  });

  // O8：会话内用户轮次导轨；只锚 owner 消息，预览取该轮最后一条助手正文。
  const timelineItems = useMemo(
    () => deriveCodeTimelineItems(normalizedMessages),
    [normalizedMessages]
  );
  const [activeTimelineIndex, setActiveTimelineIndex] = useState(0);
  const timelineFrameRef = useRef<number | null>(null);

  useEffect(() => {
    setActiveTimelineIndex(0);
  }, [activeSession?.id]);

  useEffect(
    () => () => {
      if (timelineFrameRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(timelineFrameRef.current);
      }
    },
    []
  );

  const jumpToTimeline = (index: number) => {
    const item = timelineItems[index];
    const container = scrollRef.current;
    if (!item || !container) return;
    setActiveTimelineIndex(index);
    const target = container.querySelector<HTMLElement>(
      `[data-code-message-id="${item.messageId}"]`
    );
    if (!target) return;
    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const top = Math.max(0, target.offsetTop - 24);
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top, behavior: reduced ? 'auto' : 'smooth' });
    } else {
      container.scrollTop = top;
    }
  };

  const updateActiveTimeline = () => {
    const container = scrollRef.current;
    if (!container || timelineItems.length === 0) return;
    const anchor = container.scrollTop + 80;
    let next = 0;
    timelineItems.forEach((item, index) => {
      const target = container.querySelector<HTMLElement>(
        `[data-code-message-id="${item.messageId}"]`
      );
      if (target && target.offsetTop <= anchor) next = index;
    });
    setActiveTimelineIndex((current) => (current === next ? current : next));
  };

  const handleMessageScroll = () => {
    onScroll();
    if (timelineItems.length < 2) return;
    if (typeof requestAnimationFrame !== 'function') {
      updateActiveTimeline();
      return;
    }
    if (timelineFrameRef.current !== null) return;
    timelineFrameRef.current = requestAnimationFrame(() => {
      timelineFrameRef.current = null;
      updateActiveTimeline();
    });
  };

  // O9：模式切换只 PATCH 当前会话；失败由菜单展示，父层保持旧值。
  const [modePending, setModePending] = useState(false);
  const updateSessionMode = async (patch: {
    workflowMode?: CodeWorkflowMode;
    webSearchMode?: CodeWebSearchMode;
  }) => {
    if (!onUpdateSessionModes) return;
    setModePending(true);
    try {
      await onUpdateSessionModes(patch);
    } finally {
      setModePending(false);
    }
  };

  // 流式阶段：只取最近一轮的工具事件，避免把历史轮次混进“正在执行”
  const liveProcessEvents = useMemo<CodeMessageEventItem[]>(() => {
    const toolEvents = runtimeEvents.filter(
      (event) =>
        event.kind === 'tool_call' ||
        event.kind === 'diff' ||
        event.kind === 'error'
    );
    const lastRunId = [...toolEvents].reverse().find((event) => event.runId)?.runId;
    const scoped = lastRunId
      ? toolEvents.filter((event) => event.runId === lastRunId)
      : toolEvents.slice(-50);
    const mapped: CodeMessageEventItem[] = scoped.map((event) => ({
      kind: event.kind as CodeMessageEventItem['kind'],
      eventId: event.eventId,
      providerItemId: event.providerItemId ?? undefined,
      title: event.title,
      detail: event.content ?? '',
      commandText: event.commandText,
      diffText: event.diffText,
      targetPath: event.targetPath,
      tool:
        event.payload && typeof event.payload.tool === 'object'
          ? (event.payload.tool as CodeToolMeta)
          : undefined,
      contentKind:
        (event.payload?.contentKind as
          | 'text'
          | 'binary'
          | 'utf16'
          | undefined) ?? 'text',
      timestamp: event.timestamp,
    }));
    if (streamingThought.trim()) {
      return [
        {
          kind: 'thought',
          detail: streamingThought,
          timestamp: new Date().toISOString(),
        },
        ...mapped,
      ];
    }
    return mapped;
  }, [runtimeEvents, streamingThought]);

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* 顶部栏：桌面显示项目/会话标题 + 7 助手浮层；手机改用 AppShell 紧凑面包屑 */}
      {!isCompact && (
      <header
        className="nbot-layer-header flex px-4 py-3 border-b items-center justify-between gap-2 flex-wrap"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <div
            className="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
            style={{ backgroundColor: 'var(--subtle-bg)' }}
          >
            <Terminal size={15} />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold truncate">
              {activeSession ? activeSession.title : 'Code 远程工作台'}
            </div>
            <div
              className="text-[11px] truncate"
              style={{ color: 'var(--muted)' }}
            >
              {activeSession
                ? `${activeSession.projectName ?? ''} · ${CODE_AGENT_DISPLAY_NAMES[activeSession.agentId] ?? activeSession.agentId} · 默认零污染目标仓库`
                : '选择或新建已授权本地项目会话，7 大外部助手免内网穿透协作'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {activeSession && (
            <CodeRuntimeBadge
              runtimeKind={activeSession.runtimeKind ?? 'acp'}
              badge={activeSession.runtimeBadge}
              implementation={activeSession.runtimeImpl}
              reason={activeSession.runtimeReason}
            />
          )}
          {activeSession?.runtimeKind === 'opencode-server' &&
            activeSession.externalSessionRef &&
            !isRunning &&
            !isWaitingSubagent &&
            onForkSession && (
              <button
                type="button"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--card-bg)',
                  borderColor: 'var(--border)',
                }}
                onClick={() => void onForkSession()}
              >
                <GitBranch size={11} />
                分叉会话
              </button>
            )}
          {activeSession && runtimeEvents.length > 0 && (
            <CodeUsageBadge usage={usageInfo} />
          )}
          {activeSession && (
            <span
              role="status"
              aria-label="工作区已锁定"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                borderColor: 'var(--border)',
                color: 'var(--text-2)',
              }}
              title="会话创建后工作区固定；如需换目录请新建会话"
            >
              <Lock size={11} />
              <span>工作区已锁定</span>
            </span>
          )}
          {activeProject && workerOnline && (
            <button
              type="button"
              onClick={() => setInjectOpen(true)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full border text-xs font-semibold cursor-pointer"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
              }}
            >
              <FolderGit2 size={13} />
              <span>接入工作流到项目</span>
            </button>
          )}
          {activeSession &&
            (onArchiveSession || onDeleteSession || onCopySessionId) && (
              <div className="relative" ref={headerMenuRef}>
                <button
                  type="button"
                  aria-label="会话操作"
                  aria-haspopup="menu"
                  onClick={() => setHeaderMenuOpen((value) => !value)}
                  className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer"
                  style={{
                    borderColor: 'var(--border)',
                    backgroundColor: 'var(--card-bg)',
                    color: 'var(--text-2)',
                  }}
                >
                  <MoreHorizontal size={14} />
                </button>
                {headerMenuOpen ? (
                  <div
                    className="absolute right-0 top-9 z-30 min-w-[160px] rounded-xl border p-1"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      borderColor: 'var(--border)',
                      boxShadow: 'var(--shadow-pop)',
                    }}
                  >
                    <CodeSessionMenu
                      session={activeSession}
                      onArchive={() => {
                        setHeaderMenuOpen(false);
                        onArchiveSession?.(activeSession.id);
                      }}
                      onDelete={() => {
                        setHeaderMenuOpen(false);
                        onDeleteSession?.(activeSession.id);
                      }}
                      onCopy={() => {
                        setHeaderMenuOpen(false);
                        onCopySessionId?.(activeSession.id);
                      }}
                    />
                  </div>
                ) : null}
              </div>
            )}
          {activeSession && (
            <>
              <WorkflowModeMenu
                value={activeSession.workflowMode ?? 'nbot'}
                onChange={(mode) => updateSessionMode({ workflowMode: mode })}
                disabled={!onUpdateSessionModes}
                pending={modePending}
              />
              <WebSearchMenu
                value={activeSession.webSearchMode ?? 'inherit'}
                onChange={(mode) => updateSessionMode({ webSearchMode: mode })}
                disabledReason={
                  !onUpdateSessionModes
                    ? '当前环境不能修改联网设置'
                    : activeSession.agentId !== 'codex'
                      ? '当前助手暂不支持原生联网开关'
                      : null
                }
                pending={modePending}
              />
              <SessionCapabilitiesPopover
                session={activeSession}
                onLoadServers={
                  api
                    ? async () => (await api.listCodeMcpServers()).items
                    : undefined
                }
                onLoadContext={
                  api
                    ? async () => api.getCodeContext(activeSession.id)
                    : undefined
                }
              />
            </>
          )}
        </div>
      </header>
      )}
      {activeSession?.parentSessionId ? (
        <CodeChildSessionBanner
          parentTitle={parentSessionTitle}
          onBackToParent={onBackToParent}
        />
      ) : null}
      {agentActivity &&
        (agentActivity.state === 'running' ||
          agentActivity.state === 'stale') &&
        agentActivity.sessionId &&
        agentActivity.sessionId !== activeSession?.id && (
          <div
            className="px-4 py-2 text-[11px] border-b flex items-center gap-1.5"
            style={{
              borderColor: 'var(--border-soft)',
              backgroundColor:
                agentActivity.state === 'stale'
                  ? 'var(--red-soft, #fee2e2)'
                  : 'var(--subtle-bg)',
              color:
                agentActivity.state === 'stale'
                  ? 'var(--red)'
                  : 'var(--text-2)',
            }}
          >
            <span
              aria-hidden="true"
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{
                backgroundColor:
                  agentActivity.state === 'stale'
                    ? 'var(--red)'
                    : 'var(--green)',
              }}
            />
            <span className="truncate">
              {CODE_AGENT_DISPLAY_NAMES[agentActivity.agentId]} 会话《
              {agentActivity.sessionTitle ?? agentActivity.sessionId}》
              {agentActivity.state === 'stale'
                ? '运行状态未知；可停止后重试。'
                : '正在运行；当前会话的新任务会进入排队。'}
            </span>
          </div>
        )}
      {agentQueueInfo && (
        <div
          className="px-4 py-2 text-[11px] border-b flex items-center gap-1.5"
          style={{
            borderColor: 'var(--border-soft)',
            backgroundColor: agentQueueInfo.full
              ? 'var(--red-soft, #fee2e2)'
              : 'var(--warn-bg)',
            color: agentQueueInfo.full
              ? 'var(--red)'
              : 'var(--warn-text)',
          }}
        >
          <span className="min-w-0 break-words">
            {agentQueueInfo.full
              ? `agy 队列已满（${agentQueueInfo.queueLength} 个等待），请稍后再试。`
              : `当前 agy 任务排队第 ${agentQueueInfo.position ?? 1} 位（共 ${agentQueueInfo.queueLength} 个等待）；前面的任务结束后会自动开始。`}
          </span>
        </div>
      )}
      {recovery ? (
        <CodeRecoveryBanner
          recovery={recovery}
          busy={recoveryBusy}
          onConfirm={onConfirmRecovery}
          onRetry={onRetryRecovery}
          onAbandon={onAbandonRecovery}
          onDismiss={onDismissRecovery}
        />
      ) : null}

      {/* 多会话快速切换栏 */}
      {sessions.length > 0 && (
        <div
          className="px-3 min-[900px]:px-4 py-2 border-b flex items-center gap-1.5 overflow-x-auto"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          {sessions.map((s) => {
            const active = activeSession?.id === s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onSelectSession(s.id)}
                className="px-3 py-1 rounded-full text-xs font-semibold border shrink-0 cursor-pointer"
                style={{
                  backgroundColor: active
                    ? 'var(--ink-btn)'
                    : 'var(--subtle-bg)',
                  color: active ? 'var(--ink-btn-text)' : 'var(--text)',
                  borderColor: active ? 'var(--ink-btn)' : 'var(--border-soft)',
                }}
              >
                {s.title}
              </button>
            );
          })}
        </div>
      )}

      {/* 同目录 >=2 活跃会话并发覆盖提醒横幅 */}
      {concurrentCount >= 2 && (
        <div
          role="status"
          className="mx-3 min-[900px]:mx-4 mt-3 px-3.5 py-2 rounded-2xl border text-xs flex items-center gap-2"
          style={{
            backgroundColor: 'var(--warn-bg)',
            color: 'var(--warn-text)',
            borderColor: 'var(--warn-border)',
          }}
        >
          <AlertTriangle size={14} className="shrink-0" />
          <span>
            当前目录已有 {concurrentCount}{' '}
            个活跃会话，若同时修改文件可能互相覆盖，请通过审批把控写入顺序
          </span>
        </div>
      )}

      {/* M1 S16：停止请求状态条；15 秒内“正在停止”，超时“待确认” */}
      {activeSession?.stopRequestedAt && (
        <div
          role="status"
          aria-live="polite"
          className="mx-3 min-[900px]:mx-4 mt-3 px-3.5 py-2 rounded-2xl border text-xs flex items-center gap-2"
          style={{
            backgroundColor: stoppingExpired
              ? 'var(--warn-bg)'
              : 'var(--subtle-bg)',
            color: stoppingExpired ? 'var(--warn-text)' : 'var(--text-2)',
            borderColor: stoppingExpired
              ? 'var(--warn-border)'
              : 'var(--border-soft)',
          }}
        >
          {stoppingExpired ? (
            <AlertTriangle size={14} className="shrink-0" />
          ) : (
            <RotateCcw size={14} className="shrink-0 animate-spin" />
          )}
          <span>
            {stoppingExpired
              ? '停止请求待确认：助手尚未返回终止回执；可等待电脑恢复或重新发送'
              : '正在停止当前任务，请稍候；15 秒内请勿重复发送'}
          </span>
        </div>
      )}

      {/* M1 S5：WS 重连/同步状态条；不阻塞浏览，只暂停发送 */}
      {connectionState !== 'online' && (
        <div
          role="status"
          aria-live="polite"
          className="mx-3 min-[900px]:mx-4 mt-3 px-3.5 py-2 rounded-2xl border text-xs flex items-center gap-2"
          style={{
            backgroundColor:
              connectionState === 'offline'
                ? 'var(--warn-bg)'
                : 'var(--subtle-bg)',
            color:
              connectionState === 'offline'
                ? 'var(--warn-text)'
                : 'var(--text-2)',
            borderColor:
              connectionState === 'offline'
                ? 'var(--warn-border)'
                : 'var(--border-soft)',
          }}
        >
          {connectionState === 'offline' ? (
            <AlertTriangle size={14} className="shrink-0" />
          ) : (
            <RotateCcw size={14} className="shrink-0 animate-spin" />
          )}
          <span>
            {connectionState === 'offline'
              ? '连接已断开，正在自动重连；历史内容仍可查看，发送暂不可用'
              : connectionState === 'syncing'
                ? '正在同步会话、审批与提问，发送暂不可用；完成后自动恢复'
                : '正在连接云端…'}
          </span>
        </div>
      )}

      {/* 消息、实时思考步骤与逐行 Diff 审批卡片流；O1 固定为最低层 */}
      <div className="nbot-layer-content flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollRef}
          onScroll={handleMessageScroll}
          className="flex-1 overflow-y-auto px-3 min-[900px]:pl-12 min-[900px]:pr-5 py-4 flex flex-col gap-3.5"
        >
        {activeSession?.status === 'waiting_subagent' && (
          <div
            role="status"
            className="self-center rounded-full border px-3 py-1 text-[11px]"
            style={{
              color: 'var(--warn-text)',
              backgroundColor: 'var(--warn-bg)',
              borderColor: 'var(--warn-border)',
            }}
          >
            正在等待子任务完成；全部结束后会自动继续
          </div>
        )}
        <CodeSubagentPanel
          runs={subagentRuns}
          waiting={activeSession?.status === 'waiting_subagent'}
          onStop={onStopSubagent}
          onOpen={onOpenSubagent}
        />
        {worktree ? (
          <CodeWorktreePanel
            worktree={worktree}
            busy={worktreeBusy}
            onRefresh={onRefreshWorktree}
            onMerge={onMergeWorktree}
            onKeep={onKeepWorktree}
            onCleanup={onCleanupWorktree}
          />
        ) : null}
        {activeQuestions.map((question) => (
          <div key={question.id} data-code-question-id={question.id}>
            <CodeQuestionCard
              question={question}
              disabled={!onAnswerQuestion || !workerWriteAllowed}
              onAnswer={async (answers) => {
                if (!onAnswerQuestion) return;
                await onAnswerQuestion(question.id, answers);
              }}
            />
          </div>
        ))}

        {historyQuestions.map((question) => (
          <CodeQuestionHistoryCard key={question.id} question={question} />
        ))}

        {planSteps.length > 0 && <CodePlanPanel steps={planSteps} />}

        {subagentEvents.length > 0 && (
          <section
            className="rounded-xl border px-3 py-2 text-[12px]"
            style={{
              borderColor: 'var(--border-soft)',
              backgroundColor: 'var(--subtle-bg)',
            }}
            aria-label="子代理"
          >
            <div className="font-medium mb-1">子代理</div>
            <ul className="flex flex-col gap-1">
              {subagentEvents.slice(-6).map((event) => {
                const payload = event.payload ?? {};
                const title =
                  typeof payload.title === 'string'
                    ? payload.title
                    : event.content || '子任务';
                const status =
                  typeof payload.status === 'string' ? payload.status : '';
                return (
                  <li key={event.eventId} className="flex items-center gap-2">
                    <span className="truncate">{title}</span>
                    {status ? <span className="opacity-60">{status}</span> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {outsideApprovals.length > 0 && (
          <div className="flex flex-col gap-2.5">
            {outsideApprovals.map((apv) => (
              <div key={apv.id} data-code-approval-id={apv.id}>
                <OutsideApprovalCard
                  approval={apv}
                  workerOnline={workerWriteAllowed}
                  blockedHint={approvalWriteBlockedHint}
                  onDecide={onDecideApproval}
                />
              </div>
            ))}
          </div>
        )}

        {insideApprovals.length > 0 && (
          <div className="flex flex-col gap-2.5">
            {insideApprovals.map((apv) => (
              <div key={apv.id} data-code-approval-id={apv.id}>
                <ApprovalDiffCard
                  approval={apv}
                  workerOnline={workerWriteAllowed}
                  blockedHint={approvalWriteBlockedHint}
                  onDecide={onDecideApproval}
                />
              </div>
            ))}
          </div>
        )}

        {historyApprovals.length > 0 && (
          <div className="flex flex-col gap-2.5">
            {historyApprovals.map((approval) => (
              <CodeApprovalHistoryCard key={approval.id} approval={approval} />
            ))}
          </div>
        )}

        {!activeSession ? (
          <div className="my-auto text-center flex flex-col items-center gap-2 py-8">
            <Terminal size={32} style={{ color: 'var(--muted)' }} />
            <p className="text-sm font-semibold">尚未选择 Code 会话</p>
            <p className="text-xs max-w-sm" style={{ color: 'var(--muted)' }}>
              点击左下角头像旁的电脑状态，选择已授权本地项目与任意就绪外部助手即可开始远程开发。
            </p>
          </div>
        ) : normalizedMessages.length === 0 &&
          !streamingText &&
          !streamingThought &&
          !isRunning ? (
          <div className="my-auto text-center flex flex-col items-center gap-2 py-8">
            <p className="text-sm font-semibold">{activeSession.title}</p>
            <p className="text-xs max-w-sm" style={{ color: 'var(--muted)' }}>
              直接输入需求并发送即可自动携带所选内置工作流规范（默认零污染目标仓库）；修改文件或执行命令前会先暂停等待你远程审批。
            </p>
          </div>
        ) : (
          normalizedMessages.map((msg) => {
            if (msg.senderType === 'system') {
              if (!msg.content.trim() && msg.events.length === 0) return null;
              return (
                <div key={msg.id} className="self-center w-full flex flex-col items-center gap-1.5 max-w-[90%]">
                  {msg.content.trim() ? (
                    <div
                      className="text-xs px-3 py-1.5 rounded-full"
                      style={{
                        backgroundColor: 'var(--subtle-bg)',
                        color: 'var(--text-2)',
                      }}
                    >
                      {msg.content}
                    </div>
                  ) : null}
                  {msg.events.length > 0 ? (
                    <CodeWorkLog
                      events={msg.events}
                      endedAt={msg.createdAt}
                      onLoadEvent={onLoadEvent}
                    />
                  ) : null}
                  {msg.events.length > 0 ? (
                    <CodeThinkingRow
                      api={api}
                      sessionId={activeSession.id}
                      events={msg.events}
                    />
                  ) : null}
                  {onRetryLast && canRetryLast && msg.id === lastMessageId ? (
                    <button
                      type="button"
                      disabled={!workerWriteAllowed}
                      onClick={() => void onRetryLast()}
                      title={
                        sessionOnOtherComputer
                          ? WORKER_SESSION_NOT_ON_TARGET_HINT
                          : '会重新发送上一条任务；已执行的操作不会自动撤销'
                      }
                      className="self-center inline-flex items-center gap-1 px-3 py-1 rounded-full text-[10.5px] font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      style={{
                        backgroundColor: 'var(--ink-btn)',
                        color: 'var(--ink-btn-text)',
                      }}
                    >
                      <RotateCcw size={10} />
                      <span>重试本任务</span>
                    </button>
                  ) : null}
                  {onFallbackCursorAgent &&
                  msg.events.some(
                    (event) =>
                      event.kind === 'error' &&
                      (event.detail.includes('CURSOR_NO_ASSISTANT_TEXT') ||
                        event.detail.includes('未返回助手正文'))
                  ) ? (
                    <div className="self-start rounded-2xl border px-3 py-2 flex flex-col gap-1.5" style={{ borderColor: 'var(--orange)', backgroundColor: 'var(--orange-soft)' }}>
                      <div className="text-[10.5px]" style={{ color: 'var(--orange)' }}>
                        当前 Cursor 通道没有返回正文。可改用 cursor-agent 通道新建会话继续；不会自动重放上一轮已执行的工具。
                      </div>
                      <button
                        type="button"
                        onClick={onFallbackCursorAgent}
                        className="self-start inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-bold cursor-pointer"
                        style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
                      >
                        改用 cursor-agent 新建会话
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            }

            if (msg.senderType === 'owner') {
              const skillMeta = msg.workflowSkill
                ? getWorkflowSkillMeta(msg.workflowSkill)
                : null;
              return (
                <div
                  key={msg.id}
                  data-code-message-id={msg.id}
                  className="self-end max-w-[84%] flex flex-col items-end gap-1"
                >
                  {msg.workflowSkill && (
                    <span
                      className="px-2 py-0.5 rounded-full text-[10px] font-semibold"
                      style={{
                        backgroundColor: 'var(--subtle-bg)',
                        color: 'var(--text-2)',
                      }}
                    >
                      工作流：{msg.workflowSkill}
                      {skillMeta ? `（${skillMeta.shortName}）` : ''}
                      {msg.workflowMode
                        ? ` · ${WORKFLOW_MODE_SHORT[msg.workflowMode]}`
                        : ''}
                    </span>
                  )}
                  <div
                    className="px-4 py-2.5 rounded-3xl rounded-br-md text-sm leading-relaxed whitespace-pre-wrap break-words"
                    style={{
                      backgroundColor: 'var(--user-bubble)',
                      color: 'var(--user-bubble-text)',
                    }}
                  >
                    {msg.content}
                  </div>
                </div>
              );
            }

            return (
              <div
                key={msg.id}
                data-testid="code-assistant-message"
                className="code-assistant-row self-start w-full flex flex-col gap-1.5"
              >
                {msg.events.length > 0 && (
                  <CodeWorkLog
                    events={msg.events}
                    endedAt={msg.createdAt}
                    onLoadEvent={onLoadEvent}
                  />
                )}
                {msg.events.length > 0 && (
                  <CodeThinkingRow
                    api={api}
                    sessionId={activeSession.id}
                    events={msg.events}
                  />
                )}
                {onFallbackCursorAgent &&
                msg.events.some(
                  (event) =>
                    event.kind === 'error' &&
                    (event.detail.includes('CURSOR_NO_ASSISTANT_TEXT') ||
                      event.detail.includes('未返回助手正文'))
                ) ? (
                  <div className="rounded-2xl border px-3 py-2 flex flex-col gap-1.5" style={{ borderColor: 'var(--orange)', backgroundColor: 'var(--orange-soft)' }}>
                    <div className="text-[10.5px]" style={{ color: 'var(--orange)' }}>
                      当前 Cursor 通道没有返回正文。可改用 cursor-agent 通道新建会话继续；不会自动重放上一轮已执行的工具。
                    </div>
                    <button
                      type="button"
                      onClick={onFallbackCursorAgent}
                      className="self-start inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-bold cursor-pointer"
                      style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
                    >
                      改用 cursor-agent 新建会话
                    </button>
                  </div>
                ) : null}
                {msg.content.trim() ? (
                  <div className="code-assistant-content w-full">
                    <MessageMarkdown text={msg.content} />
                  </div>
                ) : null}
                <MessageMeta text={msg.content} timestamp={msg.createdAt} />
              </div>
            );
          })
        )}

        {(streamingText || streamingThought || isRunning) &&
          activeSession && (
          <div className="code-assistant-row self-start w-full flex flex-col gap-1.5">
            <div className="flex items-center gap-2 pl-1">
              {activeSession.status === 'waiting_approval' ? (
                <span className="text-xs font-semibold" style={{ color: 'var(--orange)' }}>
                  已暂停，等待你的远程审批...
                </span>
              ) : null}
              {workerOnline && (
                <button
                  type="button"
                  onClick={() => void onAbort()}
                  className="ml-auto inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[11px] font-semibold cursor-pointer"
                  style={{
                    backgroundColor: 'var(--card-bg)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <Square size={10} />
                  <span>中止任务</span>
                </button>
              )}
            </div>
            {liveProcessEvents.some((event) => event.kind !== 'thought') && (
              <CodeWorkLog
                events={liveProcessEvents}
                live
                onLoadEvent={onLoadEvent}
              />
            )}
            {streamingThought.trim() && !streamingText ? (
              <CodeThinkingRow
                api={api}
                sessionId={activeSession.id}
                events={[]}
                live
                streamingThought={streamingThought}
              />
            ) : null}
            {streamingText && (
              <div className="code-assistant-content w-full">
                <MessageMarkdown
                  text={streamingText}
                  isStreaming
                  streamingId={activeSession.id}
                />
              </div>
            )}
          </div>
        )}

        {codeError && (
          <div
            role="alert"
            className="self-center max-w-md rounded-2xl border px-4 py-2.5 text-xs"
            style={{
              backgroundColor: 'var(--red-soft)',
              color: 'var(--red)',
              borderColor: 'var(--red-border)',
            }}
          >
            {codeError}
          </div>
        )}
        </div>
        <CodeTimelineMinimap
          items={timelineItems}
          activeIndex={activeTimelineIndex}
          onJump={jumpToTimeline}
        />
        {showPill ? (
          <button
            type="button"
            className="code-scroll-pill"
            onClick={() => scrollToBottom()}
          >
            ↓ 回到底部
          </button>
        ) : null}
      </div>

      {/* 底部输入条：集成 10 项带描述工作流下拉；主机离线时明确禁用发送与语音 */}
      {activeSession && (
        <>
          {/* S3 止血：运行中发消息先选排队或打断；等待子任务时只能排队 */}
          {(isRunning || isWaitingSubagent) && (
            <div className="px-4 pt-2" aria-label="运行中发送方式">
              <div
                className="w-full max-w-3xl mx-auto rounded-2xl border px-3 py-2 flex items-center gap-2 flex-wrap text-[11px]"
                style={{
                  backgroundColor: 'var(--subtle-bg)',
                  borderColor: 'var(--border)',
                }}
              >
                <span style={{ color: 'var(--muted)' }}>
                  {isWaitingSubagent
                    ? '正在等待子任务，发送会进入排队：'
                    : '当前轮次运行中，发送时：'}
                </span>
                <button
                  type="button"
                  aria-pressed={runningSendMode === 'queue'}
                  onClick={() => setRunningSendMode('queue')}
                  className="px-2.5 py-1 rounded-full border font-semibold cursor-pointer"
                  style={{
                    backgroundColor:
                      runningSendMode === 'queue'
                        ? 'var(--ink-btn)'
                        : 'var(--card-bg)',
                    color:
                      runningSendMode === 'queue'
                        ? 'var(--ink-btn-text)'
                        : 'var(--text)',
                    borderColor:
                      runningSendMode === 'queue'
                        ? 'var(--ink-btn)'
                        : 'var(--border)',
                  }}
                >
                  排队发送（默认）
                </button>
                {!isWaitingSubagent && (
                  <button
                    type="button"
                    aria-pressed={runningSendMode === 'interrupt'}
                    onClick={() => setRunningSendMode('interrupt')}
                    className="px-2.5 py-1 rounded-full border font-semibold cursor-pointer"
                    style={{
                      backgroundColor:
                        runningSendMode === 'interrupt'
                          ? 'var(--orange-soft)'
                          : 'var(--card-bg)',
                      color:
                        runningSendMode === 'interrupt'
                          ? 'var(--orange)'
                          : 'var(--text)',
                      borderColor:
                        runningSendMode === 'interrupt'
                          ? 'var(--orange)'
                          : 'var(--border)',
                    }}
                  >
                    打断并发送
                  </button>
                )}
                {workerOnline && (
                  <button
                    type="button"
                    onClick={() => void onAbort()}
                    className="ml-auto px-2.5 py-1 rounded-full border font-semibold cursor-pointer inline-flex items-center gap-1"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      borderColor: 'var(--border)',
                      color: 'var(--red)',
                    }}
                  >
                    <Square size={10} />
                    <span>{isWaitingSubagent ? '停止全部' : '停止当前轮次'}</span>
                  </button>
                )}
              </div>
              {runningSendMode === 'interrupt' && !isWaitingSubagent && (
                <p
                  className="w-full max-w-3xl mx-auto mt-1 text-[10.5px]"
                  style={{ color: 'var(--orange)' }}
                >
                  发送会停止当前轮次并开始新任务，不是在同一轮里追加要求。
                </p>
              )}
            </div>
          )}

          {/* 排队列表：Hub 持久化项等待服务端回执，失败任务不自动重投 */}
          {queuedSends.length > 0 && (
            <div className="px-4 pt-2" aria-label="排队中的任务">
              <div
                className="w-full max-w-3xl mx-auto rounded-2xl border px-3 py-2 flex flex-col gap-1.5"
                style={{
                  backgroundColor: 'var(--card-bg)',
                  borderColor: 'var(--border)',
                }}
              >
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="font-semibold">
                    排队 {queuedSends.length} 条
                  </span>
                  <span style={{ color: 'var(--muted)' }}>
                    {queuedSends[0]?.serverManaged
                      ? '由 Hub 保存，等待送达确认'
                      : '当前轮次结束后自动发送'}
                  </span>
                  {!isRunning &&
                    !isWaitingSubagent &&
                    onFlushQueued &&
                    !queuedSends[0]?.serverManaged && (
                      <button
                        type="button"
                        disabled={!workerWriteAllowed}
                        title={
                          sessionOnOtherComputer
                            ? WORKER_SESSION_NOT_ON_TARGET_HINT
                            : undefined
                        }
                        onClick={onFlushQueued}
                        className="ml-auto px-2 py-0.5 rounded-full border text-[10.5px] font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        style={{
                          backgroundColor: 'var(--subtle-bg)',
                          borderColor: 'var(--border)',
                          color: 'var(--text)',
                        }}
                      >
                        继续发送队首
                      </button>
                  )}
                </div>
                {queuedSends.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 text-[11px]"
                  >
                    <span
                      className="flex-1 min-w-0 truncate"
                      title={item.content}
                    >
                      {(item.content ?? '').split(/\r?\n/)[0].slice(0, 60)}
                    </span>
                    {item.status === 'sending' && (
                      <span style={{ color: 'var(--muted)' }}>
                        {item.serverManaged ? '等待回执…' : '发送中…'}
                      </span>
                    )}
                    {item.status === 'queued' && item.serverManaged && (
                      <span style={{ color: 'var(--muted)' }}>
                        {item.contextDelivery?.state === 'blocked' ? '已阻断，可尝试取消' :
                          item.contextDelivery?.state === 'unknown' ? '送达未确认，请先核对' : '等待派发…'}
                      </span>
                    )}
                    {item.status === 'failed' && (
                      <span style={{ color: 'var(--red)' }}>
                        发送失败：{item.error ?? '请重试'}
                      </span>
                    )}
                    {onRemoveQueued &&
                      (!item.serverManaged ||
                        (item.serverId && item.status !== 'sending')) && (
                      <button
                        type="button"
                        aria-label={`删除排队任务 ${(item.content ?? '')
                        .split(/\r?\n/)[0]
                        .slice(0, 60)}`}
                        onClick={() => onRemoveQueued(item.id)}
                        className="w-5 h-5 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
                        style={{
                          backgroundColor: 'var(--subtle-bg)',
                          color: 'var(--muted)',
                        }}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {isCompact && activeSession && (
            <div
              className="flex items-center gap-1.5 px-4 pt-1 overflow-x-auto"
              aria-label="会话模式"
            >
              <WorkflowModeMenu
                value={activeSession.workflowMode ?? 'nbot'}
                onChange={(mode) => updateSessionMode({ workflowMode: mode })}
                disabled={!onUpdateSessionModes}
                pending={modePending}
              />
              <WebSearchMenu
                value={activeSession.webSearchMode ?? 'inherit'}
                onChange={(mode) => updateSessionMode({ webSearchMode: mode })}
                disabledReason={
                  !onUpdateSessionModes
                    ? '当前环境不能修改联网设置'
                    : activeSession.agentId !== 'codex'
                      ? '当前助手暂不支持原生联网开关'
                      : null
                }
                pending={modePending}
              />
              <SessionCapabilitiesPopover
                session={activeSession}
                onLoadServers={
                  api
                    ? async () => (await api.listCodeMcpServers()).items
                    : undefined
                }
                onLoadContext={
                  api
                    ? async () => api.getCodeContext(activeSession.id)
                    : undefined
                }
              />
            </div>
          )}

          {isCompact && timelineItems.length >= 2 && (
            <div
              className="flex items-center justify-end gap-1.5 px-4 pt-1"
              aria-label="会话轮次导航"
            >
              <button
                type="button"
                disabled={activeTimelineIndex <= 0}
                onClick={() => jumpToTimeline(activeTimelineIndex - 1)}
                className="px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-30"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                上一轮
              </button>
              <button
                type="button"
                disabled={activeTimelineIndex >= timelineItems.length - 1}
                onClick={() => jumpToTimeline(activeTimelineIndex + 1)}
                className="px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-30"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                下一轮
              </button>
              <button
                type="button"
                onClick={() => scrollToBottom()}
                className="px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                最新
              </button>
            </div>
          )}

          <ComposerBar
            api={api}
            layout="code"
            hasAttachments={attachments.length > 0}
            draft={draft}
            onDraftChange={onDraftChange}
            onSend={async (content, clientMsgId) => {
              // 运行中/等待子任务默认只入队；只有显式「打断并发送」才走原有发送
              if (
                (isWaitingSubagent ||
                  (isRunning && runningSendMode === 'queue')) &&
                onQueueSend
              ) {
                onQueueSend(
                  content,
                  clientMsgId,
                  attachments.length > 0 ? attachments : undefined
                );
                setAttachments([]);
                setAttachError(null);
                return;
              }
              const current = attachments;
              await onSend(content, clientMsgId, current);
              setAttachments([]);
              setAttachError(null);
            }}
          disabled={
            !workerWriteAllowed || uploading || Boolean(activeSession?.archivedAt)
          }
          disabledHint={
            activeSession?.archivedAt
              ? '该会话已归档，请先在「已归档」中恢复后再发送（历史仍可查看）'
              : sessionOnOtherComputer
                ? WORKER_SESSION_NOT_ON_TARGET_HINT
                : !workerOnline
                  ? workerOfflineComposerHint(workerSurface)
                  : !workerWriteAllowed
                    ? workerPermitPendingComposerHint(workerSurface)
                    : undefined
          }
          placeholder="直接输入开发任务（@ 引用文件，$ 使用技能，/ 输入命令）..."
          metaSlot={
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                aria-label="当前工作区"
                title="会话创建后工作区已锁定；如需换目录请新建会话"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full border text-[11px] font-semibold max-w-[160px]"
                style={{
                  backgroundColor: 'var(--subtle-bg)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-2)',
                }}
              >
                <Folder size={11} className="shrink-0" />
                <span className="truncate">
                  {activeProject?.name ?? activeSession.projectName ?? '工作区'}
                </span>
                <Lock size={9} className="shrink-0" />
              </span>
              <WorkflowSkillDropdown
                value={selectedWorkflowSkill}
                options={workflowSkills}
                disabled={!workerWriteAllowed}
                onChange={onWorkflowSkillChange}
              />
            </div>
          }
          leftSlot={
            <div className="flex items-center gap-1.5 flex-nowrap min-w-0">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                aria-label="选择附件"
                onChange={(event) => {
                  const files = event.target.files;
                  if (!files || files.length === 0 || !activeSession) return;
                  setUploading(true);
                  setAttachError(null);
                  void (async () => {
                    try {
                      for (const file of Array.from(files)) {
                        const saved = await api.uploadCodeAttachment(
                          activeSession.id,
                          file
                        );
                        setAttachments((prev) => [...prev, saved]);
                      }
                    } catch (err) {
                      setAttachError(
                        err instanceof Error
                          ? err.message
                          : '附件上传失败，请重试'
                      );
                    } finally {
                      setUploading(false);
                      if (fileInputRef.current) {
                        fileInputRef.current.value = '';
                      }
                    }
                  })();
                }}
              />
              <button
                type="button"
                aria-label="添加附件"
                disabled={!workerWriteAllowed || uploading}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full border text-[11px] font-semibold disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--card-bg)',
                  borderColor: 'var(--border)',
                }}
              >
                <Paperclip size={11} />
                <span>{uploading ? '上传中…' : '附件'}</span>
              </button>
              {attachments.map((file) => (
                <span
                  key={file.id}
                  className="inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[10px] max-w-[180px]"
                  style={{
                    borderColor: 'var(--border-soft)',
                    backgroundColor: 'var(--subtle-bg)',
                  }}
                  title={file.name}
                >
                  <span className="truncate">{file.name}</span>
                  <button
                    type="button"
                    aria-label={`移除附件 ${file.name}`}
                    onClick={() =>
                      setAttachments((prev) =>
                        prev.filter((item) => item.id !== file.id)
                      )
                    }
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
              {attachError ? (
                <span role="alert" className="text-[10px] text-red-600">
                  {attachError}
                </span>
              ) : null}
            </div>
          }
          rightSlot={
            <AgentModelControl
              status={status}
              session={activeSession}
              rules={rules}
              disabled={!workerWriteAllowed}
              onApply={onUpdateSettings}
              onApplyModel={onUpdateModelSettings}
              onSaveModelPreferences={onSaveModelPreferences}
              onLoadModelPreferences={onLoadModelPreferences}
              onManageModelVisibility={onManageModelVisibility}
              onLoadCapabilities={onLoadCapabilities}
              onManageRules={() => setRulesOpen(true)}
            />
          }
        />
        </>
      )}

      {activeProject && (
        <InjectWorkflowModal
          open={injectOpen}
          projectName={activeProject.name}
          projectPath={activeProject.absPath}
          onClose={() => setInjectOpen(false)}
          onConfirmInject={() => onInjectWorkflow(activeProject.id)}
        />
      )}

      <PermissionRulesDialog
        open={rulesOpen}
        rules={rules}
        currentProjectId={activeSession?.projectId ?? null}
        currentProjectName={
          activeProject?.name ?? activeSession?.projectName ?? ''
        }
        onClose={() => setRulesOpen(false)}
        onRevoke={onRevokeRule}
      />
    </div>
  );
}
