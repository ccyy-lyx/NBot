/**
 * Code 工作台容器（apps/web，仅主人挂载）
 * 职责：根据是否处于新会话草稿态，切换 CodeDraftSession 与 CodeThread；
 * 草稿态提供面包屑与主机状态，活跃态沿用 CodeThread 的会话头与输入条。
 */
import { useEffect, useRef } from 'react';
import type { CodeAgentId, CodeAttentionEventDto, RuntimeKind } from '@nbot/shared';
import type { CodeSessionContextView } from '../hooks/useCodeSessionContext';
import type { ContextQueuedSend } from '../hooks/useCodeSendQueue';
import type { AttentionCapabilityView, AttentionVisit, AttentionVisitSync } from '../hooks/useCodeAttention';
import { CodeDraftSession, type CodeDraftCreateParams } from './CodeDraftSession';
import { CodeThread, type CodeThreadProps } from './CodeThread';
import { CodeRulesView, type ContextResubmission } from './SessionCapabilitiesPopover';

export interface CodeWorkbenchProps extends CodeThreadProps {
  draftOpen: boolean;
  draftProjectId: string | null;
  draftAgentId: CodeAgentId | null;
  draftRuntimeKind?: RuntimeKind | null;
  draftInitialContent?: string;
  onAddWorkspace: () => void;
  onCreateDraftSession: (params: CodeDraftCreateParams) => Promise<void>;
  attentionTarget?: CodeAttentionEventDto;
  attentionVisit?: AttentionVisit | null;
  attentionWarning?: string | null;
  /** S22：本次访问的同步状态（pending/accepted/partial/stale/unknown/closed）。 */
  attentionSync?: AttentionVisitSync | null;
  /** S22 第 31 轮：通知直达原卡的工作台第二次查询确认状态；未确认前不得发最终标读。 */
  attentionSourceGate?: 'pending' | 'confirmed' | null;
  /** S22：能力发现状态（自动暂停/旧 Hub/升级拒绝/网络/无权）。 */
  attentionCapability?: AttentionCapabilityView | null;
  /** 目标会话消息历史已成功读取（空会话也算成功）；读取中或失败时不得确认标读。 */
  attentionHistoryStatus?: 'pending' | 'ready' | 'failed';
  onViewAttentionSession?: (visit: AttentionVisit) => Promise<void>;
  onOpenAttentionInbox?: () => void;
  onRetryAttentionVisit?: () => void;
  contextView?: CodeSessionContextView;
  contextResubmissions?: ContextResubmission[];
  queuedSends?: ContextQueuedSend[];
}

function prioritizeSource<T extends { id: string }>(items: T[], id: string | null) {
  const target = items.find((item) => item.id === id);
  return target ? [target, ...items.filter((item) => item !== target)] : items;
}

export function CodeWorkbench({
  draftOpen,
  draftProjectId,
  draftAgentId,
  draftRuntimeKind,
  draftInitialContent,
  onAddWorkspace,
  onCreateDraftSession,
  attentionTarget,
  attentionVisit,
  attentionWarning,
  attentionSync,
  attentionSourceGate = null,
  attentionCapability,
  attentionHistoryStatus = 'pending',
  onViewAttentionSession,
  onOpenAttentionInbox,
  onRetryAttentionVisit,
  contextView,
  contextResubmissions,
  queuedSends = [],
  ...threadProps
}: CodeWorkbenchProps) {
  const sessionId = draftOpen ? undefined : threadProps.activeSession?.id;
  const selected = attentionTarget?.sessionId === sessionId ? attentionTarget : undefined;
  const sourceRef = useRef<HTMLDivElement>(null);
  const approval = selected?.kind === 'approval' ? threadProps.approvals.find((item) => item.id === selected.sourceId) : undefined;
  const question = selected?.kind === 'question'
    ? threadProps.questions?.find((item) => item.id === selected.sourceId) : undefined;
  const sourceReady = Boolean(approval || question);
  // 只有审批/提问需要等待精确原卡和服务端分类；普通近期动态没有原卡，目标会话消息成功可读后即可确认冻结访问。
  const requiresSourceCard = attentionVisit?.selected?.kind === 'approval' || attentionVisit?.selected?.kind === 'question';
  // S22 第 31 轮：通知直达还须等工作台第二次查询确认活动原卡，再配合原卡实际呈现与消息历史就绪才提交。
  const requiresVerifiedSource = attentionVisit?.sourceGate === 'workbench';
  const historyReady = attentionHistoryStatus === 'ready';
  const approvalIndex = approval && approval.scope !== 'outside'
    ? threadProps.approvals.filter((item) => item.codeSessionId === sessionId && item.scope === 'outside').length : 0;

  useEffect(() => {
    if (!sessionId || !onViewAttentionSession || attentionVisit?.sessionId !== sessionId) return;
    // 审批/提问先等精确原卡分类到位；历史卡只读，不能因为打开它而自动标读。
    if (requiresSourceCard && !sourceReady) return;
    if (requiresSourceCard && (approval?.cardClass === 'history' || question?.cardClass === 'history')) return;
    if (requiresVerifiedSource && attentionSourceGate !== 'confirmed') return;
    // 消息历史读取失败、读取中或已不属于本次访问时都不写标读；空会话成功也由 ready 明确表达。
    if (!historyReady) return;
    // 只确认已冻结的访问；重复挂载不会重新采集点击后的数据。
    void onViewAttentionSession(attentionVisit);
  }, [sessionId, attentionVisit, onViewAttentionSession, requiresSourceCard, requiresVerifiedSource, attentionSourceGate,
    sourceReady, approval?.cardClass, question?.cardClass, historyReady]);

  useEffect(() => {
    if (!sourceReady || !sessionId) return;
    // 消息历史到位后，将原有审批/提问区带入视口，避免滚动惯例直接落到长会话末尾。
    const frame = requestAnimationFrame(() => {
      const cards = sourceRef.current?.querySelector('.nbot-layer-content');
      // CodeThread 先显示工作区外审批，再显示工作区内审批，两组各自保留原有表单。
      const target = selected?.kind === 'question'
        ? Array.from(cards?.querySelectorAll<HTMLElement>('[data-code-question-id]') ?? [])
            .find((element) => element.dataset.codeQuestionId === selected.sourceId)
        : Array.from(cards?.querySelectorAll<HTMLElement>('[data-code-approval-id]') ?? [])
            .find((element) => element.dataset.codeApprovalId === selected?.sourceId) ??
          cards?.querySelectorAll<HTMLElement>('article')[approvalIndex];
      target?.scrollIntoView?.({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [sessionId, selected, sourceReady, approvalIndex, threadProps.messages]);

  if (draftOpen || !threadProps.activeSession) {
    return (
      <CodeDraftSession
        status={threadProps.status}
        dispatchReady={threadProps.dispatchReady}
        workerSurface={threadProps.workerSurface}
        api={threadProps.api}
        workflowSkills={threadProps.workflowSkills}
        initialProjectId={draftProjectId}
        initialAgentId={draftAgentId}
        initialRuntimeKind={draftRuntimeKind}
        initialContent={draftInitialContent}
        onAddWorkspace={onAddWorkspace}
        onCreateAndSend={onCreateDraftSession}
        onLoadCapabilities={threadProps.onLoadCapabilities}
        onSaveModelPreferences={threadProps.onSaveModelPreferences}
        onManageModelVisibility={threadProps.onManageModelVisibility}
      />
    );
  }

  // 保留原处理表单，将收件箱命中的那张卡排在同类事项的首位。
  const visibleQueuedSends = queuedSends.map((item) => ({ ...item,
    contextDelivery: contextView?.receipts[item.clientMsgId] ?? item.contextDelivery }));
  // S22：访问进行中的中性状态与能力提示（自动暂停/旧 Hub/升级）；断网与无权不画成需升级。
  const syncStatus = attentionSync?.state === 'pending' ? '正在核对并标记已读…'
    : attentionSync?.state === 'accepted' ? '正在保存已读状态…' : null;
  const capabilityNotice = attentionCapability && attentionCapability.state !== 'ready' &&
    attentionCapability.state !== 'unknown' && attentionCapability.state !== 'denied'
    ? attentionCapability.message : null;
  return <div ref={sourceRef} className="flex min-h-0 flex-1 flex-col">
    {attentionWarning && <div role="alert" className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-sm"
      style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)', borderColor: 'var(--border)' }}>
      <span>{attentionWarning}</span>
      {onOpenAttentionInbox && <button type="button" className="font-semibold underline" onClick={onOpenAttentionInbox}>打开收件箱</button>}
      {onRetryAttentionVisit && <button type="button" className="font-semibold underline" onClick={onRetryAttentionVisit}>重新进入会话</button>}
    </div>}
    {syncStatus && <div role="status" className="border-b px-4 py-1 text-xs"
      style={{ color: 'var(--muted)', borderColor: 'var(--border)' }}>{syncStatus}</div>}
    {capabilityNotice && <div role="status" className="border-b px-4 py-1 text-xs"
      style={{ color: 'var(--muted)', borderColor: 'var(--border)' }}>{capabilityNotice}</div>}
    <CodeRulesView.Provider value={contextView ? { ...contextView, queuedDeliveries: visibleQueuedSends, resubmissions: contextResubmissions,
      selectedWorkflowSkill: threadProps.selectedWorkflowSkill } : null}>
      <CodeThread key={sessionId} {...threadProps} queuedSends={visibleQueuedSends}
        approvals={approval ? prioritizeSource(threadProps.approvals, approval.id) : threadProps.approvals}
        questions={question && threadProps.questions ? prioritizeSource(threadProps.questions, question.id) : threadProps.questions}
      />
    </CodeRulesView.Provider>
  </div>;
}
