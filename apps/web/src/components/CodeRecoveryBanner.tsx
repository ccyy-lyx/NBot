/**
 * B2-4 S4：原生会话恢复状态横幅。
 * 覆盖待恢复、恢复中、账号阻断、失败、恢复成功及放弃状态；
 * 放弃前先确认，再由上层打开带摘要的新会话草稿。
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
  // 已放弃的会话仍需保留接力入口，不能像恢复成功提示一样自动消失。
  const autoDismiss = status === 'recovered';

  useEffect(() => {
    if (!autoDismiss || !onDismiss) return;
    const timer = window.setTimeout(onDismiss, AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [autoDismiss, onDismiss, recovery.status]);

  if (status === 'none') return null;

  const tone =
    status === 'recovery_blocked' || status === 'pending'
      ? {
          background: 'var(--warn-bg)',
          color: 'var(--warn-text)',
          border: 'var(--warn-border)',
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
    status === 'pending'
      ? `会话断线后待恢复校验。${recovery.error ? `（${recovery.error}）` : ''}请重试恢复或选择放弃并新建。`
      : status === 'recovering'
        ? '正在恢复上次原生会话…'
        : status === 'recovery_blocked'
          ? `上次会话所属账号与当前不一致或无法校验，继续可能串号。${
              recovery.error ? `（${recovery.error}）` : ''
            }`
          : status === 'recovery_failed'
            ? `恢复失败：${recovery.error ?? '未知原因'}。聊天记录已保留，崩溃前工具结果未知且不会自动重放。`
            : status === 'recovered'
              ? '已恢复上次原生会话；如崩溃时有工具在执行，其结果未知，请确认后再继续。'
              : '已放弃恢复；最近上下文摘要已保留，可带摘要新建会话。';

  const canConfirm = status === 'recovery_blocked' && onConfirm;
  // 待恢复状态与失败状态都允许主动重试；请求期间按钮统一禁用。
  const canRetry =
    (status === 'pending' || status === 'recovery_failed') && onRetry;
  const canAbandon =
    (status === 'pending' ||
      status === 'recovery_blocked' ||
      status === 'recovery_failed' ||
      status === 'reset_required') &&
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
                    status === 'reset_required'
                      ? '将打开带摘要的新会话草稿，不会立即发送。继续？'
                      : '放弃后将打开新会话草稿并带入最近上下文摘要，不会立即发送。继续？'
                  )
                ) {
                  onAbandon?.();
                }
              }}
            >
              {status === 'reset_required' ? '新建并带摘要' : '放弃并新建'}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
