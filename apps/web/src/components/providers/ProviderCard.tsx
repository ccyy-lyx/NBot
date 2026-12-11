/**
 * 模型服务商卡片（apps/web）
 * 职责：一张卡片看清协议、状态、模型/家人/待测试数量与最后更新时间，并直达模型管理。
 */
import { Pencil, RefreshCw, Trash2 } from 'lucide-react';
import type { ProviderSummary } from '@nbot/shared';
import {
  formatUpdatedAt,
  providerKindLabel,
  providerModelStats,
} from './providerStats';

export interface ProviderCardProps {
  provider: ProviderSummary;
  busy?: boolean;
  onOpenModels: () => void;
  onEdit: () => void;
  onToggleEnabled: () => void;
  onDiscover: () => void;
  onDelete: () => void;
}

export function ProviderCard({
  provider,
  busy = false,
  onOpenModels,
  onEdit,
  onToggleEnabled,
  onDiscover,
  onDelete,
}: ProviderCardProps) {
  const stats = providerModelStats(provider);
  const isVoice = provider.kind === 'siliconflow_asr';

  return (
    <div
      className="rounded-2xl border p-4 flex flex-col gap-3 min-w-0"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
        opacity: provider.enabled ? 1 : 0.66,
      }}
    >
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <span
            aria-hidden
            className="w-2.5 h-2.5 rounded-full shrink-0"
            style={{
              backgroundColor: provider.enabled ? 'var(--green)' : 'var(--muted)',
            }}
          />
          <div className="min-w-0">
            <div className="font-semibold text-sm truncate">{provider.name}</div>
            <div className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
              {providerKindLabel(provider.kind)}
              {!provider.enabled && ' · 已停用'}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            aria-label={`编辑模型源 ${provider.name}`}
            onClick={onEdit}
            className="p-1.5 rounded-lg cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)' }}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            aria-label={`删除模型源 ${provider.name}`}
            onClick={onDelete}
            disabled={busy}
            className="p-1.5 rounded-lg cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      <div className="text-[11px] flex flex-col gap-0.5 min-w-0">
        <span className="truncate" title={provider.baseUrl}>
          {provider.baseUrl}
        </span>
        <span style={{ color: 'var(--muted)' }}>密钥 {provider.apiKeyMask}</span>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px]">
        <button
          type="button"
          onClick={onOpenModels}
          className="font-semibold underline decoration-dotted cursor-pointer"
        >
          模型 {stats.models}
        </button>
        <span style={{ color: 'var(--muted)' }}>家人 {stats.family}</span>
        <span
          style={{
            color: stats.untested > 0 ? 'var(--orange, #c2761b)' : 'var(--muted)',
            fontWeight: stats.untested > 0 ? 600 : 400,
          }}
        >
          {isVoice
            ? '不参与能力测试'
            : stats.untested > 0
              ? `待测试 ${stats.untested}`
              : '能力已测'}
        </span>
        <span style={{ color: 'var(--muted)' }}>
          更新 {formatUpdatedAt(provider.updatedAt)}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <button
          type="button"
          onClick={onOpenModels}
          className="px-3 py-1.5 rounded-full text-[11px] font-semibold border cursor-pointer"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            borderColor: 'var(--border)',
          }}
        >
          模型管理
        </button>
        <button
          type="button"
          onClick={onDiscover}
          disabled={busy}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-[11px] border cursor-pointer disabled:opacity-60"
          style={{ borderColor: 'var(--border)' }}
        >
          <RefreshCw size={12} />
          <span>{busy ? '同步中...' : '重新拉取模型'}</span>
        </button>
        <button
          type="button"
          onClick={onToggleEnabled}
          disabled={busy}
          className="px-3 py-1.5 rounded-full text-[11px] border cursor-pointer disabled:opacity-60"
          style={{ borderColor: 'var(--border)' }}
        >
          {provider.enabled ? '停用' : '启用'}
        </button>
      </div>
    </div>
  );
}
