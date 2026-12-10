/**
 * Code 模型选择器的展示层归组（apps/web）
 * 职责：把 agy `models` 输出里 `Gemini 4 Neon (High)` 这类思考档变体合并为一个基础模型，
 * 仅影响展示与选择；底层仍使用 provider 的真实 flat 模型 ID，不改契约与运行时。
 */
import type { CodeAgentId, CodeAgentModelDto } from '@nbot/shared';

const LEVEL_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

const LEVEL_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
};

export interface AgyThinkingLevel {
  level: string;
  label: string;
  model: CodeAgentModelDto;
}

export interface AgyThinkingGroup {
  key: string;
  baseName: string;
  levels: AgyThinkingLevel[];
  /** 当前选中的 flat 模型属于该组时的档位；否则为 null */
  selectedLevel: string | null;
  /** 当前选中项；没有选中时用 medium/high/第一档 */
  representative: CodeAgentModelDto;
}

export type CodeModelDisplayRow =
  | { kind: 'single'; key: string; model: CodeAgentModelDto }
  | { kind: 'group'; key: string; group: AgyThinkingGroup };

function levelRank(level: string): number {
  const index = LEVEL_ORDER.indexOf(level as (typeof LEVEL_ORDER)[number]);
  return index < 0 ? LEVEL_ORDER.length : index;
}

/** 只认「名称 (明确思考档) + ID 对应后缀」；Orchestrator (Neon) 等不算思考档 */
export function parseAgyThinkingModel(
  model: CodeAgentModelDto
): { baseId: string; baseName: string; level: string; label: string } | null {
  const match = model.name.match(
    /^(.*?)\s*\((Low|Medium|High|XHigh|Extra High|Max|Ultra)\)\s*$/i
  );
  if (!match) return null;
  const rawLabel = match[2].toLowerCase();
  const level = rawLabel === 'extra high' ? 'xhigh' : rawLabel;
  const suffix = `-${level}`;
  if (!model.id.toLowerCase().endsWith(suffix)) return null;
  const baseId = model.id.slice(0, -suffix.length);
  if (!baseId) return null;
  return {
    baseId,
    baseName: match[1].trim(),
    level,
    label: LEVEL_LABELS[level] ?? match[2],
  };
}

function buildGroup(
  baseId: string,
  baseName: string,
  levels: Map<string, AgyThinkingLevel>,
  selectedModelId: string
): AgyThinkingGroup {
  const sorted = [...levels.values()].sort(
    (a, b) => levelRank(a.level) - levelRank(b.level)
  );
  const selected =
    sorted.find((level) => level.model.id === selectedModelId) ?? null;
  const representative =
    selected?.model ??
    sorted.find((level) => level.level === 'medium')?.model ??
    sorted.find((level) => level.level === 'high')?.model ??
    sorted[0].model;
  return {
    key: baseId,
    baseName,
    levels: sorted,
    selectedLevel: selected?.level ?? null,
    representative,
  };
}

/**
 * 把 agy 的思考档变体合并为一行；只有同一基础模型有 2 档以上时才合并，
 * 搜到单档或无法可靠归一的保持独立，不伪造 provider 没返回的档位。
 */
export function groupAgyThinkingModels(
  models: CodeAgentModelDto[],
  agentId: CodeAgentId,
  selectedModelId: string
): CodeModelDisplayRow[] {
  if (agentId !== 'agy') {
    return models.map((model) => ({
      kind: 'single' as const,
      key: model.id,
      model,
    }));
  }

  const groups = new Map<
    string,
    {
      baseName: string;
      levels: Map<string, AgyThinkingLevel>;
      firstIndex: number;
    }
  >();
  const rows: Array<{ index: number; row: CodeModelDisplayRow }> = [];

  models.forEach((model, index) => {
    const parsed = parseAgyThinkingModel(model);
    if (!parsed) {
      rows.push({
        index,
        row: { kind: 'single', key: model.id, model },
      });
      return;
    }
    let group = groups.get(parsed.baseId);
    if (!group) {
      group = {
        baseName: parsed.baseName,
        levels: new Map(),
        firstIndex: index,
      };
      groups.set(parsed.baseId, group);
    }
    if (!group.levels.has(parsed.level)) {
      group.levels.set(parsed.level, {
        level: parsed.level,
        label: parsed.label,
        model,
      });
    }
  });

  for (const [baseId, group] of groups) {
    if (group.levels.size < 2) {
      const only = [...group.levels.values()][0];
      if (only) {
        rows.push({
          index: group.firstIndex,
          row: { kind: 'single', key: only.model.id, model: only.model },
        });
      }
      continue;
    }
    rows.push({
      index: group.firstIndex,
      row: {
        kind: 'group',
        key: baseId,
        group: buildGroup(
          baseId,
          group.baseName,
          group.levels,
          selectedModelId
        ),
      },
    });
  }

  rows.sort((a, b) => a.index - b.index);
  return rows.map((row) => row.row);
}

/** 当前选中的 agy 模型所属的完整思考档组；不在组内或只有单档时返回 null */
export function findAgyThinkingGroup(
  models: CodeAgentModelDto[],
  agentId: CodeAgentId,
  selectedModelId: string
): AgyThinkingGroup | null {
  if (agentId !== 'agy') return null;
  const selected = models.find((model) => model.id === selectedModelId);
  if (!selected) return null;
  const parsed = parseAgyThinkingModel(selected);
  if (!parsed) return null;
  const levels = new Map<string, AgyThinkingLevel>();
  for (const model of models) {
    const item = parseAgyThinkingModel(model);
    if (!item || item.baseId !== parsed.baseId || levels.has(item.level)) {
      continue;
    }
    levels.set(item.level, {
      level: item.level,
      label: item.label,
      model,
    });
  }
  if (levels.size < 2) return null;
  return buildGroup(parsed.baseId, parsed.baseName, levels, selectedModelId);
}

/** 触发按钮上的展示名：agy 思考档变体显示基础名 + 档位标签 */
export function agyModelDisplay(
  model: CodeAgentModelDto,
  agentId: CodeAgentId
): { name: string; levelLabel: string | null } {
  if (agentId !== 'agy') return { name: model.name, levelLabel: null };
  const parsed = parseAgyThinkingModel(model);
  return parsed
    ? { name: parsed.baseName, levelLabel: parsed.label }
    : { name: model.name, levelLabel: null };
}
