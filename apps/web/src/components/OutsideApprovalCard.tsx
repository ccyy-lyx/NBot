/**
 * 工作区外操作三选一审批卡（apps/web，仅主人挂载）
 * 职责：
 * 1) 明确标识「工作区外操作」，展示 Diff 或完整命令；
 * 2) 提供「本次同意 / 总是允许 / 不允许」三个决议，分别对应 allow_once / always_allow / deny；
 * 3) 总是允许只按当前工作区 + 完全相同操作生效，可撤销；不允许只拒绝本次，本地零改动。
 */
import { Check, Globe2, ShieldCheck, X } from 'lucide-react';
import { useRef, useState } from 'react';
import {
  CODE_AGENT_DISPLAY_NAMES,
  type CodeApprovalDto,
  type OutsideApprovalDecision,
} from '@nbot/shared';
import { ApiClientError } from '../lib/api';
import { ApprovalTargetPreview } from './ApprovalTargetPreview';
import { CODE_ACTION_LABELS } from './codePermissionMeta';

export interface OutsideApprovalCardProps {
  approval: CodeApprovalDto;
  workerOnline: boolean;
  /** 不可审批时展示的大白话原因（如历史会话所属电脑未就绪）；缺省沿用离线文案。 */
  blockedHint?: string | null;
  onDecide: (
    approvalId: string,
    decision: OutsideApprovalDecision
  ) => Promise<void>;
}

const STATUS_LABEL: Record<
  CodeApprovalDto['status'],
  { label: string; bg: string; color: string }
> = {
  pending: {
    label: '等待你的决定',
    bg: 'var(--orange-soft)',
    color: 'var(--orange)',
  },
  approved: {
    label: '已同意',
    bg: 'var(--green-soft)',
    color: 'var(--green)',
  },
  rejected: {
    label: '已拒绝（本地零改动）',
    bg: 'var(--subtle-bg)',
    color: 'var(--text-2)',
  },
  aborted: {
    label: '已中止任务',
    bg: 'var(--red-soft)',
    color: 'var(--red)',
  },
  withdrawn: {
    label: '工具调用已撤回',
    bg: 'var(--subtle-bg)',
    color: 'var(--text-2)',
  },
  interrupted_offline: {
    label: '因电脑离线已中断',
    bg: 'var(--red-soft)',
    color: 'var(--red)',
  },
};

export function OutsideApprovalCard({
  approval,
  workerOnline,
  blockedHint = null,
  onDecide,
}: OutsideApprovalCardProps) {
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const lockRef = useRef(false);
  const isPending = approval.status === 'pending';
  const canAct = isPending && workerOnline && !submitting;
  const badge = STATUS_LABEL[approval.status];
  const deliveryLabel =
    approval.deliveryStatus === 'received'
      ? 'Agent 已收到'
      : approval.deliveryStatus === 'submitted'
        ? '已提交，等待 Agent 收到'
        : approval.deliveryStatus === 'stale'
          ? '待对账（未收到 Agent 回执）'
          : null;
  const decisionLabel =
    approval.decisionKind === 'always'
      ? '已保存为「总是允许」规则'
      : approval.decisionKind === 'once'
        ? '仅本次同意'
        : approval.decisionKind === 'deny'
          ? '本次操作已拒绝，本地零改动'
          : null;

  const handleDecision = async (decision: OutsideApprovalDecision) => {
    if (!canAct || lockRef.current) return;
    lockRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onDecide(approval.id, decision);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '提交工作区外审批决议失败，请重试'
      );
    } finally {
      lockRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <article
      className="w-full rounded-3xl border p-4 flex flex-col gap-3 text-xs"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: isPending ? 'var(--orange)' : 'var(--border)',
      }}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex flex-col gap-0.5 min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-sm">
            <Globe2 size={15} />
            <span>{CODE_ACTION_LABELS[approval.actionType]}</span>
          </div>
          <div style={{ color: 'var(--muted)' }}>
            {approval.sessionTitle && (
              <span>会话：{approval.sessionTitle} · </span>
            )}
            {approval.projectName && (
              <span>工作区：{approval.projectName} · </span>
            )}
            {approval.agentId && (
              <span>
                助手：
                {CODE_AGENT_DISPLAY_NAMES[approval.agentId] ??
                  approval.agentId}
              </span>
            )}
            {approval.targetPath && (
              <span className="break-all"> · 目标：{approval.targetPath}</span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className="px-2.5 py-1 rounded-full text-[10.5px] font-bold"
            style={{
              backgroundColor: 'var(--orange-soft)',
              color: 'var(--orange)',
            }}
          >
            工作区外操作
          </span>
          <span
            className="px-2.5 py-1 rounded-full text-[11px] font-semibold"
            style={{ backgroundColor: badge.bg, color: badge.color }}
          >
            {badge.label}
          </span>
        </div>
      </div>

      {(approval.mcpServer || approval.mcpTool || deliveryLabel) && (
        <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
          {approval.mcpServer && (
            <span
              className="px-2 py-0.5 rounded-full"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                color: 'var(--text-2)',
              }}
            >
              MCP · {approval.mcpServer}
              {approval.mcpTool ? ` / ${approval.mcpTool}` : ''}
            </span>
          )}
          {deliveryLabel && (
            <span style={{ color: 'var(--muted)' }}>{deliveryLabel}</span>
          )}
        </div>
      )}

      <ApprovalTargetPreview approval={approval} />

      {decisionLabel && (
        <div
          className="rounded-xl px-3 py-1.5 text-[11px]"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            color: 'var(--text-2)',
          }}
        >
          {decisionLabel}
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3 py-1.5"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {errorMsg}
        </div>
      )}

      {isPending && (
        <div
          className="flex flex-col gap-2 pt-1 sticky bottom-0 -mx-1 px-1 pb-1"
          style={{ backgroundColor: 'var(--card-bg)' }}
        >
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              disabled={!canAct}
              onClick={() => void handleDecision('allow_once')}
              className="inline-flex flex-1 min-w-[96px] min-[900px]:flex-none items-center justify-center gap-1 px-3.5 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-40"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              <Check size={13} />
              <span>本次同意</span>
            </button>
            <button
              type="button"
              disabled={!canAct}
              onClick={() => void handleDecision('always_allow')}
              className="inline-flex flex-1 min-w-[96px] min-[900px]:flex-none items-center justify-center gap-1 px-3.5 py-1.5 rounded-full border font-semibold cursor-pointer disabled:opacity-40"
              style={{
                borderColor: 'var(--border)',
                backgroundColor: 'var(--card-bg)',
              }}
            >
              <ShieldCheck size={13} />
              <span>总是允许</span>
            </button>
            <button
              type="button"
              disabled={!canAct}
              onClick={() => void handleDecision('deny')}
              className="inline-flex flex-1 min-w-[96px] min-[900px]:flex-none items-center justify-center gap-1 px-3 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-40"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              <X size={13} />
              <span>不允许</span>
            </button>
          </div>
          <div className="text-[10.5px] leading-relaxed" style={{ color: 'var(--muted)' }}>
            {workerOnline
              ? '本次同意只放行这一次；总是允许仅对当前工作区 + 完全相同操作生效，可随时撤销；不允许只拒绝这次操作，本地文件保持零改动。'
              : blockedHint ?? '电脑离线，暂无法处理工作区外操作。'}
          </div>
        </div>
      )}
    </article>
  );
}
