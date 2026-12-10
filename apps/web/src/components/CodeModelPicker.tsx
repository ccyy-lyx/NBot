/**
 * Code 模型选择器（apps/web，仅主人挂载）
 * 职责：按助手展示真实模型目录与模型级档位（Reasoning / Context / Fast），
 * 只渲染 provider 声明过的选项；目录取不到时显示原因，不伪造模型。
 */
import { Check, ChevronUp, RefreshCw, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  CodeAgentCatalogMetaDto,
  CodeAgentId,
  CodeAgentModelDto,
  CodeModelOptionDescriptorDto,
  CodeModelOptionSelection,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import {
  agyModelDisplay,
  findAgyThinkingGroup,
  groupAgyThinkingModels,
} from '../lib/codeModelVariants';

export interface CodeModelPickerProps {
  agentId: CodeAgentId;
  agentName: string;
  models: CodeAgentModelDto[];
  catalog?: CodeAgentCatalogMetaDto | null;
  selectedModelId: string;
  selections: CodeModelOptionSelection[];
  /** 旧 Worker 只上报 Agent 级思考强度时的兜底；只在该模型没有声明 options 时使用 */
  legacyReasoningEfforts?: string[];
  /** 目录为空时显示的上游原因（如“未探测到模型列表”） */
  emptyHint?: string;
  disabled?: boolean;
  loading?: boolean;
  error?: string | null;
  onSelect: (modelId: string, selections: CodeModelOptionSelection[]) => void;
  onRefresh?: () => void;
}

/** 思考强度展示名与 Worker/T3 对齐；未知值原样返回 */
function prettyEffort(value: string): string {
  const lower = value.toLowerCase();
  if (lower === 'xhigh') return 'Extra High';
  if (lower === 'ultra') return 'Ultra';
  if (lower === 'none') return 'None';
  if (lower === 'minimal') return 'Minimal';
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** 模型自己声明的 options 优先；只有旧 Worker 完全缺失 options 时才用 Agent 级强度兜底 */
export function optionsForModel(
  model: CodeAgentModelDto,
  legacyReasoningEfforts?: string[]
): CodeModelOptionDescriptorDto[] {
  if (model.options != null) return model.options;
  if (!legacyReasoningEfforts || legacyReasoningEfforts.length === 0) return [];
  return [
    {
      id: 'reasoningEffort',
      label: 'Reasoning',
      kind: 'select',
      role: 'reasoning',
      values: legacyReasoningEfforts.map((value) => ({
        value,
        label: prettyEffort(value),
      })),
      source: 'default',
    },
  ];
}

/** 单档 Context 是只读事实，模型行 chip 已展示，不再渲染无意义的单选项控件 */
export function interactiveOptionsForModel(
  model: CodeAgentModelDto,
  legacyReasoningEfforts?: string[]
): CodeModelOptionDescriptorDto[] {
  return optionsForModel(model, legacyReasoningEfforts).filter(
    (option) =>
      !(option.role === 'context' && (option.values?.length ?? 0) <= 1)
  );
}

/** 按模型声明生成默认选择：上下文默认不显式发送，由助手决定 */
export function defaultSelectionsForModel(
  model: CodeAgentModelDto | null | undefined,
  legacyReasoningEfforts?: string[]
): CodeModelOptionSelection[] {
  if (!model) return [];
  const options = optionsForModel(model, legacyReasoningEfforts);
  const result: CodeModelOptionSelection[] = [];
  for (const option of options) {
    if (!option.values || option.values.length === 0) continue;
    if (option.role === 'context') continue;
    const value =
      option.defaultValue !== undefined &&
      option.defaultValue !== null &&
      option.defaultValue !== ''
        ? option.defaultValue
        : option.values[0].value;
    result.push({ id: option.id, value });
  }
  return result;
}

function valueLabel(value: string | boolean | null | undefined): string {
  if (typeof value === 'boolean') return value ? '开' : '关';
  if (!value) return '默认';
  return String(value);
}

export function optionValueOf(
  selections: CodeModelOptionSelection[],
  descriptor: CodeModelOptionDescriptorDto
): string | boolean | null {
  const match = selections.find((selection) => selection.id === descriptor.id);
  if (match) {
    if (descriptor.kind === 'boolean') return match.value;
    if (
      descriptor.values?.some(
        (value) => String(value.value) === String(match.value)
      )
    ) {
      return match.value;
    }
  }
  if (descriptor.role === 'context') {
    return descriptor.values?.length === 1
      ? descriptor.values[0].value
      : 'default';
  }
  if (descriptor.defaultValue !== undefined) return descriptor.defaultValue;
  return descriptor.values?.[0]?.value ?? null;
}

export function displayValue(
  option: CodeModelOptionDescriptorDto,
  value: string | boolean | null
): string {
  if (value === null) return '默认';
  if (value === 'default') return '默认';
  const match = option.values?.find((item) => item.value === String(value));
  if (match) return match.label;
  if (typeof value === 'boolean' && option.role === 'speed') {
    return value ? '快速' : '标准';
  }
  return valueLabel(value);
}

export function chipsForModel(
  model: CodeAgentModelDto,
  selections: CodeModelOptionSelection[],
  legacyReasoningEfforts?: string[]
): Array<{ key: string; label: string; color: string }> {
  const chips: Array<{ key: string; label: string; color: string }> = [];
  for (const option of optionsForModel(model, legacyReasoningEfforts)) {
    if (!option.values || option.values.length === 0) continue;
    const value = optionValueOf(selections, option);
    const label = displayValue(option, value);
    if (option.role === 'reasoning') {
      chips.push({ key: option.id, label, color: 'var(--link-blue)' });
    } else if (option.role === 'context') {
      chips.push({ key: option.id, label, color: 'var(--green)' });
    } else if (option.role === 'speed') {
      chips.push({ key: option.id, label, color: 'var(--orange)' });
    }
  }
  return chips;
}

export function CodeModelPicker({
  agentId,
  agentName,
  models,
  catalog,
  selectedModelId,
  selections,
  legacyReasoningEfforts,
  emptyHint,
  disabled = false,
  loading = false,
  error = null,
  onSelect,
  onRefresh,
}: CodeModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const isCompact = useIsCompactViewport();

  const selectedModel = useMemo(
    () => models.find((model) => model.id === selectedModelId) ?? null,
    [models, selectedModelId]
  );
  // 隐藏模型默认不展示；当前已选中的隐藏模型保留，避免会话中途被切走
  const orderedModels = useMemo(() => {
    const visible = models.filter(
      (model) => !model.hidden || model.id === selectedModelId
    );
    return [...visible].sort((a, b) => {
      if (Boolean(a.favorite) !== Boolean(b.favorite)) {
        return a.favorite ? -1 : 1;
      }
      const orderA = typeof a.order === 'number' ? a.order : Number.MAX_SAFE_INTEGER;
      const orderB = typeof b.order === 'number' ? b.order : Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return 0;
    });
  }, [models, selectedModelId]);
  const filteredModels = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return orderedModels;
    return orderedModels.filter(
      (model) =>
        model.name.toLowerCase().includes(keyword) ||
        model.id.toLowerCase().includes(keyword)
    );
  }, [orderedModels, search]);
  const displayRows = useMemo(
    () => groupAgyThinkingModels(filteredModels, agentId, selectedModelId),
    [filteredModels, agentId, selectedModelId]
  );
  const selectedGroup = useMemo(
    () => findAgyThinkingGroup(orderedModels, agentId, selectedModelId),
    [orderedModels, agentId, selectedModelId]
  );
  const selectedDisplay = useMemo(
    () => (selectedModel ? agyModelDisplay(selectedModel, agentId) : null),
    [selectedModel, agentId]
  );

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const triggerChips = selectedModel
    ? [
        ...(selectedGroup
          ? [
              {
                key: 'agy-thinking',
                label:
                  selectedGroup.levels.find(
                    (level) => level.level === selectedGroup.selectedLevel
                  )?.label ?? 'Thinking',
                color: 'var(--link-blue)',
              },
            ]
          : []),
        ...chipsForModel(selectedModel, selections, legacyReasoningEfforts),
      ]
    : [];

  const updateOption = (
    descriptor: CodeModelOptionDescriptorDto,
    value: string | boolean
  ) => {
    if (!selectedModel) return;
    // Context 的“默认”= 不显式发送该选项；不要存成 provider 不认识的 'default' 值
    if (descriptor.role === 'context' && value === 'default') {
      const next = selections.filter(
        (selection) => selection.id !== descriptor.id
      );
      onSelect(selectedModel.id, next);
      return;
    }
    const next = selections.filter((selection) => selection.id !== descriptor.id);
    next.push({ id: descriptor.id, value });
    onSelect(selectedModel.id, next);
  };

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        aria-label="选择模型与档位"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        className="w-full flex items-center gap-2 px-2 py-1 rounded-xl border text-left cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed min-w-0"
        style={{
          backgroundColor: 'var(--canvas-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text)',
        }}
      >
        <span className="min-w-0 flex-1">
          <span className="block text-[11px] font-semibold truncate">
            {selectedDisplay?.name ??
              (models.length === 0 ? '默认模型（由助手决定）' : '选择模型')}
          </span>
          <span
            className="block text-[9.5px] truncate"
            style={{ color: 'var(--muted)' }}
          >
            {agentName}
            {catalog?.source ? ` · ${catalog.source}` : ''}
          </span>
        </span>
        <span className="hidden min-[900px]:flex items-center gap-1 shrink-0">
          {triggerChips.map((chip) => (
            <span
              key={chip.key}
              className="px-1.5 py-0.5 rounded-full text-[9.5px] font-semibold"
              style={{
                color: chip.color,
                backgroundColor: 'var(--subtle-bg)',
                border: '1px solid var(--border)',
              }}
            >
              {chip.label}
            </span>
          ))}
        </span>
        <ChevronUp
          size={12}
          className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && isCompact && (
        <div
          className="fixed inset-0 z-[59]"
          style={{ backgroundColor: 'rgba(0, 0, 0, 0.36)' }}
          onMouseDown={() => setOpen(false)}
        />
      )}

      {open && (
        <div
          role="dialog"
          aria-label="模型与档位"
          data-testid={isCompact ? 'mobile-sheet' : undefined}
          className={`${
            isCompact
              ? 'fixed left-1/2 -translate-x-1/2 bottom-0 w-[372px] max-w-[100vw] max-h-[620px] z-[60] rounded-t-3xl border-b-0'
              : 'absolute left-0 top-full mt-1 w-[min(520px,92vw)] max-h-[68vh] z-50 rounded-2xl'
          } overflow-y-auto border p-2.5 flex flex-col gap-2 text-xs`}
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: '0 18px 48px rgba(0, 0, 0, 0.18)',
          }}
        >
          <div className="flex items-center gap-1.5">
            <div
              className="flex items-center gap-1.5 flex-1 min-w-0 px-2 py-1 rounded-lg border"
              style={{ borderColor: 'var(--border)' }}
            >
              <Search size={11} style={{ color: 'var(--muted)' }} />
              <input
                aria-label="搜索模型"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索模型…"
                className="flex-1 min-w-0 bg-transparent outline-none text-[11px]"
                style={{ color: 'var(--text)' }}
              />
            </div>
            {onRefresh && (
              <button
                type="button"
                aria-label="刷新模型目录"
                onClick={onRefresh}
                disabled={disabled || loading}
                className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
              </button>
            )}
          </div>

          {catalog?.stale && (
            <div
              className="rounded-lg px-2 py-1.5 text-[10px]"
              style={{
                backgroundColor: 'var(--warn-bg)',
                color: 'var(--warn-text)',
                border: '1px solid var(--warn-border)',
              }}
            >
              可能已过期：{catalog.note ?? '显示上次成功目录'}
            </div>
          )}
          {error && (
            <div
              className="rounded-lg px-2 py-1.5 text-[10px]"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
                border: '1px solid var(--red-border)',
              }}
            >
              {error}
            </div>
          )}
          {loading && models.length === 0 && (
            <div className="text-[10.5px] px-1" style={{ color: 'var(--muted)' }}>
              正在读取模型目录…
            </div>
          )}

          {models.length > 0 && displayRows.length === 0 && !loading ? (
            <div
              className="rounded-xl px-2 py-3 text-[10.5px] leading-relaxed"
              style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}
            >
              没有符合条件或全部已隐藏的模型；可到「设置 · 模型可见性」恢复显示。
            </div>
          ) : models.length === 0 && !loading ? (
            <div
              className="rounded-xl px-2 py-3 text-[10.5px] leading-relaxed"
              style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}
            >
              {emptyHint
                ? `${emptyHint}；将使用默认模型。`
                : '该助手暂未返回模型；不会显示猜测模型。'}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5 max-h-40 overflow-y-auto">
              <button
                type="button"
                aria-pressed={!selectedModelId}
                onClick={() => onSelect('', [])}
                className="w-full text-left px-2 py-1.5 rounded-xl border cursor-pointer"
                style={{
                  backgroundColor: !selectedModelId
                    ? 'var(--active-row)'
                    : 'transparent',
                  borderColor: !selectedModelId
                    ? 'var(--ink-btn)'
                    : 'transparent',
                }}
              >
                <span className="block text-[11px] font-semibold">
                  默认模型（由助手决定）
                </span>
                <span
                  className="block text-[9.5px]"
                  style={{ color: 'var(--muted)' }}
                >
                  保留历史会话的“默认模型”，不强制迁移
                </span>
              </button>
              {displayRows.map((row) => {
                if (row.kind === 'group') {
                  return (
                    <div
                      key={row.key}
                      className="w-full px-2 py-1.5 rounded-xl border flex items-center gap-2"
                      style={{ borderColor: 'transparent' }}
                    >
                      <button
                        type="button"
                        aria-label={`选择 ${row.group.baseName}`}
                        onClick={() => {
                          const next = defaultSelectionsForModel(
                            row.group.representative,
                            legacyReasoningEfforts
                          );
                          onSelect(row.group.representative.id, next);
                        }}
                        className="min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <span className="block text-[11px] font-semibold truncate">
                          {row.group.baseName}
                        </span>
                        <span
                          className="block text-[9.5px] truncate"
                          style={{ color: 'var(--muted)' }}
                        >
                          {row.group.representative.tag ??
                            row.group.representative.id}
                        </span>
                      </button>
                      <span className="flex items-center gap-0.5 shrink-0 flex-wrap justify-end">
                        {row.group.levels.map((level) => {
                          const active =
                            row.group.selectedLevel === level.level;
                          return (
                            <button
                              key={level.level}
                              type="button"
                              aria-label={`${row.group.baseName} ${level.label}`}
                              aria-pressed={active}
                              onClick={() => {
                                const next = defaultSelectionsForModel(
                                  level.model,
                                  legacyReasoningEfforts
                                );
                                onSelect(level.model.id, next);
                              }}
                              className="px-1.5 py-0.5 rounded-full border text-[9px] font-semibold cursor-pointer"
                              style={{
                                backgroundColor: active
                                  ? 'var(--ink-btn)'
                                  : 'transparent',
                                borderColor: active
                                  ? 'var(--ink-btn)'
                                  : 'var(--border)',
                                color: active
                                  ? 'var(--card-bg)'
                                  : 'var(--muted)',
                              }}
                            >
                              {level.label}
                            </button>
                          );
                        })}
                      </span>
                    </div>
                  );
                }
                const model = row.model;
                const active = model.id === selectedModel?.id;
                const rowSelections = active
                  ? selections
                  : defaultSelectionsForModel(
                      model,
                      legacyReasoningEfforts
                    );
                const chips = chipsForModel(
                  model,
                  rowSelections,
                  legacyReasoningEfforts
                );
                return (
                  <button
                    key={model.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      if (active) return;
                      const next = defaultSelectionsForModel(
                        model,
                        legacyReasoningEfforts
                      );
                      onSelect(model.id, next);
                    }}
                    className="w-full text-left px-2 py-1.5 rounded-xl border flex items-center gap-2 cursor-pointer"
                    style={{
                      backgroundColor: active ? 'var(--active-row)' : 'transparent',
                      borderColor: active ? 'var(--ink-btn)' : 'transparent',
                    }}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-[11px] font-semibold truncate">
                        {model.name}
                      </span>
                      <span
                        className="block text-[9.5px] truncate"
                        style={{ color: 'var(--muted)' }}
                      >
                        {model.tag ?? model.id}
                      </span>
                    </span>
                    <span className="flex items-center gap-0.5 shrink-0">
                      {chips.map((chip) => (
                        <span
                          key={chip.key}
                          className="px-1.5 py-0.5 rounded-full text-[9px] font-semibold"
                          style={{
                            color: chip.color,
                            backgroundColor: 'var(--subtle-bg)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          {chip.label}
                        </span>
                      ))}
                    </span>
                    {active && <Check size={11} className="shrink-0" />}
                  </button>
                );
              })}
              {displayRows.length === 0 && (
                <div
                  className="px-2 py-2 text-[10px]"
                  style={{ color: 'var(--muted)' }}
                >
                  没有匹配的可见模型；被隐藏的模型可在「设置 → 模型可见性」恢复。
                </div>
              )}
            </div>
          )}

          {selectedModel && (
            <div
              className="border-t pt-2 flex flex-col gap-1.5"
              style={{ borderColor: 'var(--border)' }}
            >
              {selectedGroup ? (
                <div className="flex flex-col gap-1">
                  <div
                    className="text-[10px] font-semibold px-1"
                    style={{ color: 'var(--muted)' }}
                  >
                    Thinking
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {selectedGroup.levels.map((level) => {
                      const active =
                        selectedGroup.selectedLevel === level.level;
                      return (
                        <button
                          key={level.level}
                          type="button"
                          aria-label={`Thinking ${level.label}`}
                          aria-pressed={active}
                          onClick={() => {
                            const next = defaultSelectionsForModel(
                              level.model,
                              legacyReasoningEfforts
                            );
                            onSelect(level.model.id, next);
                          }}
                          className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer"
                          style={{
                            backgroundColor: active
                              ? 'var(--ink-btn)'
                              : 'transparent',
                            borderColor: active
                              ? 'var(--ink-btn)'
                              : 'var(--border)',
                            color: active
                              ? 'var(--ink-btn-text)'
                              : 'var(--text-2)',
                          }}
                        >
                          {level.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : interactiveOptionsForModel(selectedModel, legacyReasoningEfforts)
                .length === 0 ? (
                <div className="text-[10px] px-1" style={{ color: 'var(--muted)' }}>
                  该模型没有声明额外档位；选择后按助手默认执行。
                </div>
              ) : (
                interactiveOptionsForModel(selectedModel, legacyReasoningEfforts).map((option) => {
                  const current = optionValueOf(selections, option);
                  const isContext = option.role === 'context';
                  const values = option.values ?? [];
                  return (
                    <div key={option.id} className="flex flex-col gap-1">
                      <div
                        className="text-[10px] font-semibold px-1"
                        style={{ color: 'var(--muted)' }}
                      >
                        {option.label}
                      </div>
                      {option.kind === 'boolean' ? (
                        <div className="flex flex-wrap gap-1">
                          {(option.role === 'speed'
                            ? [false, true]
                            : [true, false]
                          ).map((value) => {
                            const active = current === value;
                            return (
                              <button
                                key={String(value)}
                                type="button"
                                aria-pressed={active}
                                onClick={() => updateOption(option, value)}
                                className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer"
                                style={{
                                  backgroundColor: active
                                    ? 'var(--ink-btn)'
                                    : 'transparent',
                                  borderColor: active
                                    ? 'var(--ink-btn)'
                                    : 'var(--border)',
                                  color: active
                                    ? 'var(--ink-btn-text)'
                                    : 'var(--text-2)',
                                }}
                              >
                                {option.role === 'speed'
                                  ? value
                                    ? '快速'
                                    : '标准'
                                  : value
                                    ? '开'
                                    : '关'}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                      <div className="flex flex-wrap gap-1">
                        {isContext && (
                          <button
                            type="button"
                            aria-pressed={current === 'default'}
                            onClick={() => updateOption(option, 'default')}
                            className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer"
                            style={{
                              backgroundColor:
                                current === 'default'
                                  ? 'var(--ink-btn)'
                                  : 'transparent',
                              borderColor:
                                current === 'default'
                                  ? 'var(--ink-btn)'
                                  : 'var(--border)',
                              color:
                                current === 'default'
                                  ? 'var(--ink-btn-text)'
                                  : 'var(--text-2)',
                            }}
                          >
                            默认
                          </button>
                        )}
                        {values.map((value) => {
                          const active = String(current) === String(value.value);
                          return (
                            <button
                              key={value.value}
                              type="button"
                              aria-pressed={active}
                              title={value.description}
                              onClick={() => updateOption(option, value.value)}
                              className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer"
                              style={{
                                backgroundColor: active
                                  ? 'var(--ink-btn)'
                                  : 'transparent',
                                borderColor: active
                                  ? 'var(--ink-btn)'
                                  : 'var(--border)',
                                color: active
                                  ? 'var(--ink-btn-text)'
                                  : 'var(--text-2)',
                              }}
                            >
                              {value.label}
                            </button>
                          );
                        })}
                      </div>
                      )}
                    </div>
                  );
                })
              )}
              <div className="text-[9.5px] px-1" style={{ color: 'var(--muted)' }}>
                只显示该模型真实声明的档位；选择后下一条消息生效。
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
