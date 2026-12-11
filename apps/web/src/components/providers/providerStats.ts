/**
 * 服务商卡片统计（apps/web）
 * 职责：按既有能力口径算模型数、家人数、待测试数，避免卡片和弹窗各写一套。
 */
import {
  effectiveModelCapability,
  isGptImageModel,
  type ProviderSummary,
} from '@nbot/shared';

export interface ProviderModelStats {
  models: number;
  family: number;
  untested: number;
  visionYes: number;
  toolYes: number;
  visionNo: number;
}

export function providerModelStats(provider: ProviderSummary): ProviderModelStats {
  const isVoice = provider.kind === 'siliconflow_asr';
  const stats: ProviderModelStats = {
    models: provider.models.length,
    family: isVoice
      ? 0
      : (provider.familyModels ?? []).filter(
          (model) =>
            provider.models.includes(model) && !isGptImageModel(model)
        ).length,
    untested: 0,
    visionYes: 0,
    toolYes: 0,
    visionNo: 0,
  };
  if (isVoice) return stats;
  for (const model of provider.models) {
    const cap = effectiveModelCapability(model, provider.modelCaps);
    if (isGptImageModel(model) || cap.imageGen) {
      stats.visionNo += 1;
      continue;
    }
    if (cap.vision === 'yes') stats.visionYes += 1;
    if (cap.vision === 'no') stats.visionNo += 1;
    if (cap.toolCall === 'yes') stats.toolYes += 1;
    if (cap.vision === 'untested' || cap.toolCall === 'untested') {
      stats.untested += 1;
    }
  }
  return stats;
}

/** 把 Token 数显示成 128K / 1M；未知显示「未知」 */
export function formatTokenCount(value: number | undefined): string {
  if (!value || value <= 0) return '未知';
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : millions.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(value);
}

export function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未知';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function providerKindLabel(kind: ProviderSummary['kind']): string {
  if (kind === 'anthropic_compat') return 'Anthropic 兼容';
  if (kind === 'siliconflow_asr') return '语音转写';
  return 'OpenAI 兼容';
}
