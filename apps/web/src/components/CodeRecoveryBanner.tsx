/**
 * B2-4 S4：原生会话恢复状态横幅。
 * recovering / blocked / failed / recovered / reset_required 五种展示；
 * 账号阻断与失败提供确认、重试、放弃入口，不自动新建会话。
 */
import { AlertTriangle, CheckCircle2, Loader2, X } from 'lucide-react';
import { useEffect } from 'react';
import type { CodeRecoveryDto } from '@nbot/shared';

export interface CodeRecoveryBannerProps {
  recovery: CodeRecoveryDto;
  busy?: boolean;
  onConfirm?: () => void;
  onRetry?: () => void;
  onAbandon?: () => void;
  onDismiss?: () => void;
}

const AUTO_DISMISS_MS = 4000;

export function CodeRecoveryBanner({
  recovery,
  busy = false,
  onConfirm,
  onRetry,
  onAbandon,
  onDismiss,
}: CodeRecoveryBannerProps) {
  const status = recovery.status ?? 'none';
  const autoDismiss = status === 'recovered' || status === 'reset_required';

  useEffect(() => {
    if (!autoDismiss || !onDismiss) return;
    const timer = window.setTimeout(onDismiss, AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [autoDismiss, onDismiss, recovery.status]);

  if (status === 'none') return null;

  const tone =
    status === 'recovery_blocked'
      ? {
          background: 'var(--amber-soft, #fef3c7)',
          color: 'var(--amber, #b45309)',
          border: 'var(--amber-border, #f59e0b)',
          icon: <AlertTriangle size={14} className="shrink-0" />,
        }
      : status === 'recovery_failed'
        ? {
            background: 'var(--red-soft, #fee2e2)',
            color: 'var(--red)',
            border: 'var(--red-border, #f87171)',
            icon: <AlertTriangle size={14} className="shrink-0" />,
          }
        : status === 'recovered'
          ? {
              background: 'var(--green-soft, #dcfce7)',
              color: 'var(--green)',
              border: 'var(--green-border, #86efac)',
              icon: <CheckCircle2 size={14} className="shrink-0" />,
            }
          : status === 'recovering'
            ? {
                background: 'var(--warn-bg)',
                color: 'var(--warn-text)',
                border: 'var(--warn-border)',
                icon: (
                  <Loader2 size={14} className="shrink-0 animate-spin" />
                ),
              }
            : {
                background: 'var(--subtle-bg)',
                color: 'var(--text-2)',
                border: 'var(--border)',
                icon: <AlertTriangle size={14} className="shrink-0" />,
              };

  const text =
    status === 'recovering'
      ? '正在恢复上次原生会话…'
      : status === 'recovery_blocked'
        ? `上次会话所属账号与当前不一致或无法校验，继续可能串号。${
            recovery.error ? `（${recovery.error}）` : ''
          }`
        : status === 'recovery_failed'
          ? `恢复失败：${recovery.error ?? '未知原因'}。聊天记录已保留，崩溃前工具结果未知且不会自动重放。`
          : status === 'recovered'
            ? '已恢复上次原生会话；如崩溃时有工具在执行，其结果未知，请确认后再继续。'
            : '已放弃恢复；最近上下文摘要已写入聊天记录，如需继续请新建会话。';

  const canConfirm = status === 'recovery_blocked' && onConfirm;
  const canRetry = status === 'recovery_failed' && onRetry;
  const canAbandon =
    (status === 'recovery_blocked' || status === 'recovery_failed') &&
    onAbandon;

  return (
    <div
      role="status"
      aria-live="polite"
      className="mx-3 min-[900px]:mx-4 mt-3 px-3.5 py-2.5 rounded-2xl border text-xs flex flex-col gap-2"
      style={{
        backgroundColor: tone.background,
        color: tone.color,
        borderColor: tone.border,
      }}
    >
      <div className="flex items-start gap-2">
        {tone.icon}
        <span className="min-w-0 break-words">{text}</span>
        {autoDismiss && onDismiss ? (
          <button
            type="button"
            aria-label="关闭恢复提示"
            className="ml-auto shrink-0 rounded-full p-0.5 cursor-pointer"
            style={{ color: 'inherit' }}
            onClick={onDismiss}
          >
            <X size={13} />
          </button>
        ) : null}
      </div>
      {canConfirm || canRetry || canAbandon ? (
        <div className="flex items-center gap-2 flex-wrap pl-5">
          {canConfirm ? (
            <button
              type="button"
              className="px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
              style={{ borderColor: 'currentColor' }}
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    '当前账号与上次不同或无法校验，继续可能把旧会话跑到新账号下。仍然继续？'
                  )
                ) {
                  onConfirm?.();
                }
              }}
            >
              仍然继续
            </button>
          ) : null}
          {canRetry ? (
            <button
              type="button"
              className="px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
              style={{ borderColor: 'currentColor' }}
              disabled={busy}
              onClick={onRetry}
            >
              重试恢复
            </button>
          ) : null}
          {canAbandon ? (
            <button
              type="button"
              className="px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
              style={{ borderColor: 'currentColor' }}
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    '放弃后不会自动新建会话；会把最近上下文摘要写入聊天记录。继续？'
                  )
                ) {
                  onAbandon?.();
                }
              }}
            >
              放弃并新建
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
