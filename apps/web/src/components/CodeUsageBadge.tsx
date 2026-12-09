/**
 * 用量/压缩徽标（apps/web）
 * 职责：展示原生 usage 事件；缺失时显示「未提供」，绝不补假 0。
 */
import { Coins, Gauge } from 'lucide-react';

export interface CodeUsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cost?: number;
  currency?: string;
  compaction?: 'running' | 'completed' | 'failed' | string;
}

export interface CodeUsageBadgeProps {
  usage?: CodeUsageInfo | null;
  compaction?: string | null;
}

function formatNumber(value?: number): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value.toLocaleString('zh-CN');
}

export function CodeUsageBadge({ usage, compaction }: CodeUsageBadgeProps) {
  const total = formatNumber(usage?.totalTokens);
  const cost =
    typeof usage?.cost === 'number' && Number.isFinite(usage.cost)
      ? `${usage.currency ?? '$'}${usage.cost.toFixed(4)}`
      : null;
  const hasUsage = Boolean(total || cost || compaction);

  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px]"
      style={{
        borderColor: 'var(--border-soft)',
        backgroundColor: 'var(--subtle-bg)',
        color: 'var(--text-secondary, #475569)',
      }}
      title={
        hasUsage
          ? `输入 ${formatNumber(usage?.inputTokens) ?? '未提供'} / 输出 ${
              formatNumber(usage?.outputTokens) ?? '未提供'
            }`
          : '该助手未提供用量信息'
      }
      aria-label="用量信息"
    >
      {total ? <Gauge size={11} /> : null}
      {total ? <span>{total} tokens</span> : null}
      {cost ? (
        <>
          <Coins size={11} />
          <span>{cost}</span>
        </>
      ) : null}
      {compaction ? <span>压缩 · {compaction}</span> : null}
      {!hasUsage ? <span>用量未提供</span> : null}
    </span>
  );
}
