/**
 * 远程敏感操作审批与逐行 Diff 对比卡片（apps/web，仅主人挂载）
 * 职责：高亮展示逐行增删 Diff 或完整待执行命令、永久等待提醒标签，
 * 并提供「批准写入 / 拒绝 / 中止任务」三按钮（同步防双击提交，决议后即时切换状态标签）。
 */
import { Check, ShieldAlert, Terminal, X, XOctagon } from 'lucide-react';
import { useRef, useState } from 'react';
import {
  CODE_AGENT_DISPLAY_NAMES,
  type ApprovalDecision,
  type CodeApprovalDto,
} from '@nbot/shared';
import { ApiClientError } from '../lib/api';

const STATUS_BADGE: Record<
  CodeApprovalDto['status'],
  { label: string; bg: string; color: string }
> = {
  pending: {
    label: '永久等待人工审批',
    bg: 'var(--orange-soft)',
    color: 'var(--orange)',
  },
  approved: {
    label: '已批准落盘',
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
  interrupted_offline: {
    label: '因电脑离线已中断',
    bg: 'var(--red-soft)',
    color: 'var(--red)',
  },
};

export interface ApprovalDiffCardProps {
  approval: CodeApprovalDto;
  workerOnline: boolean;
  onDecide: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
}

export function ApprovalDiffCard({
  approval,
  workerOnline,
  onDecide,
}: ApprovalDiffCardProps) {
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const lockRef = useRef(false);

  const badge = STATUS_BADGE[approval.status];
  const isPending = approval.status === 'pending';
  const canAct = isPending && workerOnline && !submitting;

  const actionLabel =
    approval.actionType === 'file_delete'
      ? '删除本地文件'
      : approval.actionType === 'terminal_exec'
        ? '执行终端命令'
        : '修改 / 写入本地文件';

  const handleDecision = async (decision: ApprovalDecision) => {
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
          : '提交审批决议失败，请重试'
      );
    } finally {
      lockRef.current = false;
      setSubmitting(false);
    }
  };

  const diffLines = approval.diffText ? approval.diffText.split('\n') : [];

  return (
    <article
      className="rounded-3xl border p-4 flex flex-col gap-3 text-xs"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: isPending ? 'var(--orange)' : 'var(--border)',
      }}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-1.5 font-bold text-sm">
            {approval.actionType === 'terminal_exec' ? (
              <Terminal size={15} />
            ) : (
              <ShieldAlert size={15} />
            )}
            <span>{actionLabel}</span>
          </div>
          <div style={{ color: 'var(--muted)' }}>
            {approval.sessionTitle && (
              <span>会话：{approval.sessionTitle} · </span>
            )}
            {approval.projectName && <span>项目：{approval.projectName} · </span>}
            {approval.agentId && (
              <span>
                助手：{CODE_AGENT_DISPLAY_NAMES[approval.agentId] ?? approval.agentId}
              </span>
            )}
            {approval.targetPath && <span> · 文件：{approval.targetPath}</span>}
          </div>
        </div>

        <span
          className="px-2.5 py-1 rounded-full text-[11px] font-semibold shrink-0"
          style={{ backgroundColor: badge.bg, color: badge.color }}
        >
          {badge.label}
        </span>
      </div>

      {/* 逐行彩色 Unified Diff 或完整待执行命令 */}
      {approval.commandText && (
        <pre
          className="p-3 rounded-2xl overflow-x-auto font-mono text-[11px] leading-relaxed"
          style={{ backgroundColor: 'var(--subtle-bg)' }}
        >
          $ {approval.commandText}
        </pre>
      )}

      {diffLines.length > 0 && (
        <div
          className="rounded-2xl border overflow-x-auto font-mono text-[11px] leading-relaxed"
          style={{
            backgroundColor: 'var(--canvas-bg)',
            borderColor: 'var(--border-soft)',
          }}
        >
          {diffLines.map((line, idx) => {
            const isAdd = line.startsWith('+') && !line.startsWith('+++');
            const isDel = line.startsWith('-') && !line.startsWith('---');
            const isHunk = line.startsWith('@@');
            return (
              <div
                key={idx}
                className="px-3 py-0.5 whitespace-pre"
                style={{
                  backgroundColor: isAdd
                    ? 'rgba(16, 185, 129, 0.14)'
                    : isDel
                      ? 'rgba(239, 68, 68, 0.14)'
                      : isHunk
                        ? 'rgba(59, 130, 246, 0.10)'
                        : 'transparent',
                  color: isAdd
                    ? 'var(--green)'
                    : isDel
                      ? 'var(--red)'
                      : isHunk
                        ? 'var(--link-blue)'
                        : 'var(--text)',
                }}
              >
                {line || ' '}
              </div>
            );
          })}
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
        <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
          <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
            {workerOnline
              ? '绝不超时自动放行，等待你确认后再改动本地文件'
              : '主力电脑离线，暂无法批准或执行'}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!canAct}
              onClick={() => void handleDecision('approve')}
              className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-40"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              <Check size={13} />
              <span>
                {approval.actionType === 'terminal_exec'
                  ? '批准执行'
                  : '批准写入'}
              </span>
            </button>
            <button
              type="button"
              disabled={!canAct}
              onClick={() => void handleDecision('reject')}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full border font-semibold cursor-pointer disabled:opacity-40"
              style={{ borderColor: 'var(--border)' }}
            >
              <X size={13} />
              <span>拒绝</span>
            </button>
            <button
              type="button"
              disabled={!canAct}
              onClick={() => void handleDecision('abort')}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-40"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              <XOctagon size={13} />
              <span>中止任务</span>
            </button>
          </div>
        </div>
      )}
    </article>
  );
}
