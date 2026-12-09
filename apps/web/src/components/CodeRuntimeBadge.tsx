/**
 * 运行时徽标（apps/web）
 * 职责：按真实通道展示原生 / 官方 ACP / 只读 CLI / 回退，并可通过 title 查看回退原因；
 * 不静默降级，不让页面把回退通道伪装成原生。
 */
import { Cpu, RotateCcw, ShieldQuestion, TerminalSquare } from 'lucide-react';
import {
  CODE_RUNTIME_LABELS,
  type CodeRuntimeBadgeKind,
  type RuntimeKind,
} from '@nbot/shared';

export interface CodeRuntimeBadgeProps {
  runtimeKind: RuntimeKind;
  badge?: CodeRuntimeBadgeKind;
  implementation?: string | null;
  reason?: string | null;
  compact?: boolean;
}

const BADGE_TEXT: Record<CodeRuntimeBadgeKind, string> = {
  native: '原生',
  acp: 'ACP',
  cli: '只读 CLI',
  fallback: '回退',
};

export function CodeRuntimeBadge({
  runtimeKind,
  badge = runtimeKind === 'acp' ? 'acp' : 'native',
  implementation,
  reason,
  compact = false,
}: CodeRuntimeBadgeProps) {
  const Icon =
    badge === 'cli'
      ? TerminalSquare
      : badge === 'fallback'
        ? RotateCcw
        : badge === 'acp'
          ? ShieldQuestion
          : Cpu;
  const color =
    badge === 'native'
      ? 'var(--success-text, #166534)'
      : badge === 'fallback'
        ? 'var(--warning-text, #92400e)'
        : 'var(--text-secondary, #475569)';
  const label = CODE_RUNTIME_LABELS[runtimeKind] ?? runtimeKind;
  const title = [
    `实际通道：${label}`,
    implementation ? `实现：${implementation}` : '',
    reason ? `说明：${reason}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <span
      title={title}
      aria-label={`运行通道 ${label}（${BADGE_TEXT[badge]}）`}
      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] leading-4"
      style={{
        color,
        borderColor: 'var(--border-soft)',
        backgroundColor: 'var(--subtle-bg)',
      }}
    >
      <Icon size={11} />
      {compact ? BADGE_TEXT[badge] : `${label} · ${BADGE_TEXT[badge]}`}
      {reason ? <span className="opacity-70">?</span> : null}
    </span>
  );
}
