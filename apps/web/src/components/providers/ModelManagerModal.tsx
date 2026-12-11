/**
 * 模型管理弹窗（apps/web）
 * 职责：按服务商查看模型清单，支持搜索/筛选/排序/分页、识图与工具调用测试、家人可用开关。
 * 手机端自动变成底部弹层；深色模式沿用全局 CSS 变量。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { RefreshCw, Search, X } from 'lucide-react';
import {
  effectiveModelCapability,
  isGptImageModel,
  type ModelCapability,
  type ModelProbeResultDto,
  type ProviderSummary,
} from '@nbot/shared';
import { useAuth } from '../../context/AuthContext';
import { ApiClientError } from '../../lib/api';
import {
  formatTokenCount,
  providerKindLabel,
  providerModelStats,
} from './providerStats';

const PAGE_SIZE = 8;
const BATCH_SIZE = 20;

type ModelFilter =
  | 'all'
  | 'untested'
  | 'vision-yes'
  | 'vision-no'
  | 'tool-yes';
type ModelSort = 'default' | 'name' | 'context' | 'untested-first';

const FILTER_LABELS: Record<ModelFilter, string> = {
  all: '全部模型',
  untested: '只看待测试',
  'vision-yes': '能看图',
  'vision-no': '不能看图',
  'tool-yes': '支持工具调用',
};

const SORT_LABELS: Record<ModelSort, string> = {
  default: '默认顺序',
  name: '按名称',
  context: '上下文从大到小',
  'untested-first': '待测试优先',
};

export interface ModelManagerModalProps {
  open: boolean;
  provider: ProviderSummary | null;
  discoverBusy?: boolean;
  onClose: () => void;
  onProviderUpdated: (provider: ProviderSummary) => void;
  onDiscover: (provider: ProviderSummary) => void;
  onNotify: (kind: 'success' | 'error', message: string) => void;
}

export function ModelManagerModal({
  open,
  provider,
  discoverBusy = false,
  onClose,
  onProviderUpdated,
  onDiscover,
  onNotify,
}: ModelManagerModalProps) {
  const { api } = useAuth();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ModelFilter>('all');
  const [sort, setSort] = useState<ModelSort>('default');
  const [onlyFamily, setOnlyFamily] = useState(false);
  const [page, setPage] = useState(1);
  const [probing, setProbing] = useState<string | null>(null);
  const [batch, setBatch] = useState<{
    done: number;
    total: number;
    current: string;
  } | null>(null);
  const [results, setResults] = useState<Record<string, ModelProbeResultDto[]>>(
    {}
  );
  const [familyBusy, setFamilyBusy] = useState<string | null>(null);
  const [savingMeta, setSavingMeta] = useState<string | null>(null);
  const [editingMeta, setEditingMeta] = useState<string | null>(null);
  const [metaContext, setMetaContext] = useState('');
  const [metaOutput, setMetaOutput] = useState('');

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setFilter('all');
    setSort('default');
    setOnlyFamily(false);
    setPage(1);
    setProbing(null);
    setBatch(null);
    setEditingMeta(null);
  }, [open, provider?.id]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const capOf = (model: string): ModelCapability =>
    effectiveModelCapability(model, provider?.modelCaps);

  const filtered = useMemo(() => {
    if (!provider) return [];
    const normalized = query.trim().toLowerCase();
    const family = new Set(provider.familyModels ?? []);
    const list = provider.models.filter((model) => {
      if (normalized && !model.toLowerCase().includes(normalized)) return false;
      if (onlyFamily && !family.has(model)) return false;
      const cap = effectiveModelCapability(model, provider.modelCaps);
      if (filter === 'untested') {
        if (provider.kind === 'siliconflow_asr') return false;
        return cap.vision === 'untested' || cap.toolCall === 'untested';
      }
      if (filter === 'vision-yes') return cap.vision === 'yes';
      if (filter === 'vision-no') return cap.vision === 'no';
      if (filter === 'tool-yes') return cap.toolCall === 'yes';
      return true;
    });
    const sorted = [...list];
    if (sort === 'name') sorted.sort((a, b) => a.localeCompare(b));
    if (sort === 'context') {
      sorted.sort(
        (a, b) =>
          (effectiveModelCapability(b, provider.modelCaps).contextWindow ?? -1) -
          (effectiveModelCapability(a, provider.modelCaps).contextWindow ?? -1)
      );
    }
    if (sort === 'untested-first') {
      sorted.sort((a, b) => {
        const aUntested =
          effectiveModelCapability(a, provider.modelCaps).vision === 'untested'
            ? 0
            : 1;
        const bUntested =
          effectiveModelCapability(b, provider.modelCaps).vision === 'untested'
            ? 0
            : 1;
        return aUntested - bUntested;
      });
    }
    return sorted;
    // provider.modelCaps 变化时重算统计
  }, [provider, query, filter, sort, onlyFamily]);

  const stats = useMemo(
    () => (provider ? providerModelStats(provider) : null),
    [provider]
  );
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageModels = filtered.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE
  );
  const isVoice = provider?.kind === 'siliconflow_asr';

  if (!open || !provider) return null;

  const applyProviderUpdate = (next: ProviderSummary) => {
    onProviderUpdated({
      ...next,
      modelCaps: next.modelCaps ?? provider.modelCaps,
    });
  };

  const toggleFamily = async (model: string) => {
    if (familyBusy) return;
    setFamilyBusy(model);
    const current = new Set(provider.familyModels ?? []);
    if (current.has(model)) current.delete(model);
    else current.add(model);
    const next = Array.from(current);
    applyProviderUpdate({ ...provider, familyModels: next });
    try {
      const updated = await api.updateProvider(provider.id, {
        familyModels: next,
      });
      applyProviderUpdate(updated);
      onNotify(
        'success',
        current.has(model)
          ? `家人现在可以使用「${model}」`
          : `已收回家人对「${model}」的使用权限`
      );
    } catch (err) {
      applyProviderUpdate(provider);
      onNotify(
        'error',
        err instanceof ApiClientError
          ? err.userMessage
          : '保存家人可用范围失败，已恢复原状态'
      );
    } finally {
      setFamilyBusy(null);
    }
  };

  const toggleAllFamily = async () => {
    if (familyBusy) return;
    setFamilyBusy('*');
    const eligible = provider.models.filter((model) => !isGptImageModel(model));
    const current = new Set(provider.familyModels ?? []);
    const allSelected =
      eligible.length > 0 && eligible.every((model) => current.has(model));
    const next = allSelected ? [] : eligible;
    applyProviderUpdate({ ...provider, familyModels: next });
    try {
      const updated = await api.updateProvider(provider.id, {
        familyModels: next,
      });
      applyProviderUpdate(updated);
      onNotify(
        'success',
        allSelected
          ? '已全部收回家人可用的裸模型'
          : `已把 ${next.length} 个模型开放给家人`
      );
    } catch (err) {
      applyProviderUpdate(provider);
      onNotify(
        'error',
        err instanceof ApiClientError
          ? err.userMessage
          : '保存家人可用范围失败，已恢复原状态'
      );
    } finally {
      setFamilyBusy(null);
    }
  };

  const disableModel = async (model: string) => {
    if (familyBusy || probing || batch) return;
    setFamilyBusy(model);
    try {
      const updated = await api.updateProvider(provider.id, {
        models: provider.models.filter((item) => item !== model),
        familyModels: (provider.familyModels ?? []).filter(
          (item) => item !== model
        ),
      });
      applyProviderUpdate(updated);
      onNotify(
        'success',
        `已停用「${model}」。重新拉取模型列表可以恢复`
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof ApiClientError ? err.userMessage : '停用模型失败'
      );
    } finally {
      setFamilyBusy(null);
    }
  };

  const saveMeta = async (model: string) => {
    const context = Number(metaContext.trim());
    const output = Number(metaOutput.trim());
    if (
      (metaContext.trim() && (!Number.isFinite(context) || context <= 0)) ||
      (metaOutput.trim() && (!Number.isFinite(output) || output <= 0))
    ) {
      onNotify('error', '上下文和最大输出请填写正整数');
      return;
    }
    setSavingMeta(model);
    try {
      const cap = {
        ...capOf(model),
        ...(metaContext.trim() ? { contextWindow: Math.floor(context) } : {}),
        ...(metaOutput.trim() ? { maxOutputTokens: Math.floor(output) } : {}),
        contextSource: 'manual' as const,
      };
      const updated = await api.updateProvider(provider.id, {
        modelCaps: { ...provider.modelCaps, [model]: cap },
      });
      applyProviderUpdate(updated);
      setEditingMeta(null);
      onNotify('success', `已手动保存「${model}」的上下文信息`);
    } catch (err) {
      onNotify(
        'error',
        err instanceof ApiClientError ? err.userMessage : '保存模型信息失败'
      );
    } finally {
      setSavingMeta(null);
    }
  };

  const probeOne = async (model: string, probe: 'vision' | 'tool') => {
    if (probing || batch) return;
    setProbing(`${model}:${probe}`);
    try {
      const result = await api.probeProviderModel({
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        providerId: provider.id,
        model,
        probe,
      });
      setResults((prev) => ({ ...prev, [model]: result.results }));
      applyProviderUpdate({
        ...provider,
        modelCaps: { ...provider.modelCaps, [model]: result.capability },
      });
      const failed = result.results.some((item) => item.status === 'error');
      if (failed) {
        onNotify(
          'error',
          result.results.find((item) => item.userMessage)?.userMessage ??
            '测试没有完成，已保留上次结果'
        );
      } else {
        onNotify(
          'success',
          probe === 'vision'
            ? result.capability.vision === 'yes'
              ? `「${model}」可以识别图片`
              : `「${model}」不能识别图片`
            : result.capability.toolCall === 'yes'
              ? `「${model}」支持工具调用`
              : `「${model}」不支持工具调用`
        );
      }
    } catch (err) {
      onNotify(
        'error',
        err instanceof ApiClientError ? err.userMessage : '测试模型失败'
      );
    } finally {
      setProbing(null);
    }
  };

  const runAll = async () => {
    if (batch || probing) return;
    const targets = filtered.map((model) => model);
    if (targets.length === 0) {
      onNotify('error', '当前筛选结果里没有可测试的模型');
      return;
    }
    let caps = provider.modelCaps;
    let failedModels = 0;
    setBatch({ done: 0, total: targets.length, current: targets[0] });
    try {
      for (let index = 0; index < targets.length; index += BATCH_SIZE) {
        const chunk = targets.slice(index, index + BATCH_SIZE);
        setBatch({ done: index, total: targets.length, current: chunk[0] });
        const response = await api.probeProviderModels({
          providerId: provider.id,
          modelIds: chunk,
          probe: 'all',
        });
        for (const item of response.items) {
          caps = { ...caps, [item.model]: item.capability };
          setResults((prev) => ({ ...prev, [item.model]: item.results }));
          if (item.results.some((result) => result.status === 'error')) {
            failedModels += 1;
          }
        }
        applyProviderUpdate({ ...provider, modelCaps: caps });
        setBatch({
          done: Math.min(index + chunk.length, targets.length),
          total: targets.length,
          current: chunk[chunk.length - 1],
        });
      }
      onNotify(
        failedModels > 0 ? 'error' : 'success',
        failedModels > 0
          ? `测试完成，${targets.length - failedModels} 个成功、${failedModels} 个失败。失败项已保留上次结果`
          : `已完成 ${targets.length} 个模型的识图与工具调用测试`
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof ApiClientError ? err.userMessage : '批量测试失败'
      );
    } finally {
      setBatch(null);
    }
  };

  const familyAllSelected =
    provider.models.filter((model) => !isGptImageModel(model)).length > 0 &&
    provider.models
      .filter((model) => !isGptImageModel(model))
      .every((model) => (provider.familyModels ?? []).includes(model));

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end md:items-center justify-center"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.38)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`模型管理 ${provider.name}`}
        data-testid="model-manager-modal"
        className="w-full md:w-[760px] max-w-[100vw] md:max-w-[calc(100vw-32px)] max-h-[92vh] md:max-h-[82vh] flex flex-col rounded-t-3xl md:rounded-3xl border"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '0 -18px 54px rgba(0, 0, 0, 0.22)',
        }}
      >
        <div
          className="shrink-0 px-4 pt-3.5 pb-3 border-b flex flex-col gap-2"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-bold truncate">{provider.name}</div>
              <div className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--muted)' }}>
                {providerKindLabel(provider.kind)} · {provider.baseUrl}
              </div>
              {stats && (
                <div className="text-[11px] mt-1 flex flex-wrap gap-x-3 gap-y-1">
                  <span>模型 {stats.models}</span>
                  <span>家人 {stats.family}</span>
                  <span
                    style={{
                      color:
                        stats.untested > 0
                          ? 'var(--orange, #c2761b)'
                          : 'var(--muted)',
                    }}
                  >
                    {isVoice ? '语音源不参与测试' : `待测试 ${stats.untested}`}
                  </span>
                </div>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => onDiscover(provider)}
                disabled={discoverBusy}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full border text-[11px] cursor-pointer disabled:opacity-60"
                style={{ borderColor: 'var(--border)' }}
              >
                <RefreshCw
                  size={12}
                  className={discoverBusy ? 'animate-spin' : undefined}
                />
                <span>{discoverBusy ? '同步中' : '重新拉取'}</span>
              </button>
              <button
                type="button"
                aria-label="关闭模型管理"
                onClick={onClose}
                className="w-8 h-8 rounded-full flex items-center justify-center cursor-pointer"
                style={{
                  backgroundColor: 'var(--subtle-bg)',
                  color: 'var(--text-2)',
                }}
              >
                <X size={15} />
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative flex-1 min-w-[140px]">
              <Search
                size={13}
                className="absolute left-2.5 top-1/2 -translate-y-1/2"
                style={{ color: 'var(--muted)' }}
              />
              <input
                type="search"
                aria-label="搜索模型"
                placeholder="搜索模型名"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setPage(1);
                }}
                className="w-full pl-7 pr-2.5 py-1.5 rounded-xl border text-xs"
                style={{
                  backgroundColor: 'var(--canvas-bg)',
                  borderColor: 'var(--border)',
                }}
              />
            </div>
            <select
              aria-label="筛选模型"
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value as ModelFilter);
                setPage(1);
              }}
              className="px-2 py-1.5 rounded-xl border text-[11px]"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            >
              {Object.entries(FILTER_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <select
              aria-label="模型排序"
              value={sort}
              onChange={(event) => setSort(event.target.value as ModelSort)}
              className="px-2 py-1.5 rounded-xl border text-[11px]"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            >
              {Object.entries(SORT_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            {!isVoice && (
              <label className="inline-flex items-center gap-1 text-[11px] cursor-pointer">
                <input
                  type="checkbox"
                  checked={onlyFamily}
                  onChange={(event) => {
                    setOnlyFamily(event.target.checked);
                    setPage(1);
                  }}
                />
                <span>只看家人可用</span>
              </label>
            )}
          </div>

          {!isVoice && (
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <button
                type="button"
                onClick={() => void runAll()}
                disabled={Boolean(batch || probing) || filtered.length === 0}
                className="px-3 py-1.5 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-60"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                {batch ? '批量测试中...' : `全部测试（${filtered.length}）`}
              </button>
              <button
                type="button"
                onClick={() => void toggleAllFamily()}
                disabled={Boolean(familyBusy)}
                className="px-3 py-1.5 rounded-full border text-[11px] cursor-pointer disabled:opacity-60"
                style={{ borderColor: 'var(--border)' }}
              >
                {familyAllSelected ? '全部收回家人可用' : '一键全选家人可用'}
              </button>
              {batch && (
                <span style={{ color: 'var(--muted)' }}>
                  正在测试 {batch.done}/{batch.total} · {batch.current}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-2">
          {provider.models.length === 0 ? (
            <div className="py-8 text-center text-xs flex flex-col items-center gap-2">
              <span style={{ color: 'var(--muted)' }}>
                还没有模型。先重新拉取模型列表，再勾选要保留的模型。
              </span>
              <button
                type="button"
                onClick={() => onDiscover(provider)}
                disabled={discoverBusy}
                className="px-3 py-1.5 rounded-full border text-[11px] cursor-pointer disabled:opacity-60"
                style={{ borderColor: 'var(--border)' }}
              >
                重新拉取模型列表
              </button>
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-8 text-center text-xs flex flex-col items-center gap-2">
              <span style={{ color: 'var(--muted)' }}>没有符合条件的模型</span>
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  setFilter('all');
                  setOnlyFamily(false);
                  setPage(1);
                }}
                className="px-3 py-1.5 rounded-full border text-[11px] cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                清空筛选
              </button>
            </div>
          ) : (
            pageModels.map((model) => {
              const cap = capOf(model);
              const modelResults = results[model];
              const probeKey = `${model}:`;
              const busyHere =
                Boolean(probing?.startsWith(probeKey)) || familyBusy === model;
              return (
                <div
                  key={model}
                  data-testid={`model-row-${model}`}
                  className="rounded-xl border px-2.5 py-2 flex flex-col gap-1.5"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <input
                      type="checkbox"
                      aria-label={`启用模型 ${model}`}
                      checked
                      disabled={busyHere}
                      onChange={() => void disableModel(model)}
                      title="取消勾选会从服务商移除这个模型"
                    />
                    <span className="text-xs font-semibold truncate max-w-[45%]">
                      {model}
                    </span>
                    {!isVoice && (
                      <CapabilityBadge
                        label="识图"
                        value={cap.vision}
                        imageGen={cap.imageGen}
                      />
                    )}
                    {!isVoice && (
                      <CapabilityBadge label="工具" value={cap.toolCall} />
                    )}
                    {cap.multimodal === 'yes' && (
                      <MiniBadge tone="green">多模态</MiniBadge>
                    )}
                    {cap.stale && <MiniBadge tone="orange">上次成功待复测</MiniBadge>}
                    <span className="ml-auto flex items-center gap-1">
                      {!isVoice && (
                        <>
                          <button
                            type="button"
                            aria-label={`测试识图 ${model}`}
                            onClick={() => void probeOne(model, 'vision')}
                            disabled={Boolean(probing || batch || familyBusy)}
                            className="px-2 py-0.5 rounded-full border text-[10px] cursor-pointer disabled:opacity-50"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            {probing === `${model}:vision` ? '测试中' : '识图'}
                          </button>
                          <button
                            type="button"
                            aria-label={`测试工具调用 ${model}`}
                            onClick={() => void probeOne(model, 'tool')}
                            disabled={Boolean(probing || batch || familyBusy)}
                            className="px-2 py-0.5 rounded-full border text-[10px] cursor-pointer disabled:opacity-50"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            {probing === `${model}:tool` ? '测试中' : '工具'}
                          </button>
                        </>
                      )}
                    </span>
                  </div>

                  <div
                    className="text-[11px] flex flex-wrap items-center gap-x-3 gap-y-1"
                    style={{ color: 'var(--muted)' }}
                  >
                    <span>
                      上下文 {formatTokenCount(cap.contextWindow)}
                      {cap.contextSource === 'manual' ? '（手动）' : ''}
                    </span>
                    <span>最大输出 {formatTokenCount(cap.maxOutputTokens)}</span>
                    {!isVoice && !isGptImageModel(model) && (
                      <label className="inline-flex items-center gap-1 cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label={`家人可用模型 ${model}`}
                          checked={(provider.familyModels ?? []).includes(model)}
                          disabled={Boolean(familyBusy)}
                          onChange={() => void toggleFamily(model)}
                        />
                        <span>家人可用</span>
                      </label>
                    )}
                    {isGptImageModel(model) && (
                      <span>生图模型不可给家人</span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (editingMeta === model) {
                          setEditingMeta(null);
                          return;
                        }
                        setEditingMeta(model);
                        setMetaContext(cap.contextWindow ? String(cap.contextWindow) : '');
                        setMetaOutput(
                          cap.maxOutputTokens ? String(cap.maxOutputTokens) : ''
                        );
                      }}
                      className="underline decoration-dotted cursor-pointer"
                    >
                      {editingMeta === model ? '收起手动填写' : '手动填上下文'}
                    </button>
                  </div>

                  {editingMeta === model && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        type="number"
                        min={1}
                        aria-label={`上下文窗口 ${model}`}
                        placeholder="上下文，如 128000"
                        value={metaContext}
                        onChange={(event) => setMetaContext(event.target.value)}
                        className="w-[140px] px-2 py-1 rounded-lg border text-[11px]"
                        style={{
                          backgroundColor: 'var(--canvas-bg)',
                          borderColor: 'var(--border)',
                        }}
                      />
                      <input
                        type="number"
                        min={1}
                        aria-label={`最大输出 ${model}`}
                        placeholder="最大输出，如 8192"
                        value={metaOutput}
                        onChange={(event) => setMetaOutput(event.target.value)}
                        className="w-[140px] px-2 py-1 rounded-lg border text-[11px]"
                        style={{
                          backgroundColor: 'var(--canvas-bg)',
                          borderColor: 'var(--border)',
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => void saveMeta(model)}
                        disabled={savingMeta === model}
                        className="px-2.5 py-1 rounded-full text-[10px] font-semibold cursor-pointer disabled:opacity-60"
                        style={{
                          backgroundColor: 'var(--ink-btn)',
                          color: 'var(--ink-btn-text)',
                        }}
                      >
                        {savingMeta === model ? '保存中' : '保存'}
                      </button>
                    </div>
                  )}

                  {modelResults && modelResults.length > 0 && (
                    <div
                      className="rounded-lg px-2 py-1 text-[10.5px] flex flex-col gap-0.5"
                      style={{ backgroundColor: 'var(--subtle-bg)' }}
                    >
                      {modelResults.map((result) => (
                        <span
                          key={`${model}-${result.probe}`}
                          style={{
                            color:
                              result.status === 'error'
                                ? 'var(--red)'
                                : result.status === 'yes'
                                  ? 'var(--green)'
                                  : 'var(--muted)',
                          }}
                        >
                          {result.probe === 'vision' ? '识图' : '工具'} ·{' '}
                          {result.status === 'error'
                            ? `失败：${result.userMessage ?? '未知原因'}`
                            : `${result.status === 'yes' ? '通过' : '不支持'} · ${(result.latencyMs / 1000).toFixed(1)}s${
                                result.evidence ? ` · ${result.evidence}` : ''
                              }`}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {filtered.length > PAGE_SIZE && (
          <div
            className="shrink-0 px-4 py-2.5 border-t flex items-center justify-between text-[11px]"
            style={{ borderColor: 'var(--border-soft)' }}
          >
            <span style={{ color: 'var(--muted)' }}>
              共 {filtered.length} 个 · 第 {safePage}/{totalPages} 页
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPage(Math.max(1, safePage - 1))}
                disabled={safePage <= 1}
                className="px-2.5 py-1 rounded-full border cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--border)' }}
              >
                上一页
              </button>
              <button
                type="button"
                onClick={() => setPage(Math.min(totalPages, safePage + 1))}
                disabled={safePage >= totalPages}
                className="px-2.5 py-1 rounded-full border cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--border)' }}
              >
                下一页
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function CapabilityBadge({
  label,
  value,
  imageGen = false,
}: {
  label: string;
  value: ModelCapability['vision'] | undefined;
  imageGen?: boolean;
}) {
  if (imageGen) return <MiniBadge tone="orange">生图</MiniBadge>;
  if (value === 'yes') return <MiniBadge tone="green">{label}✓</MiniBadge>;
  if (value === 'no') return <MiniBadge tone="red">{label}✕</MiniBadge>;
  return <MiniBadge tone="orange">待测{label}</MiniBadge>;
}

function MiniBadge({
  tone,
  children,
}: {
  tone: 'green' | 'red' | 'orange';
  children: ReactNode;
}) {
  const color =
    tone === 'green'
      ? 'var(--green)'
      : tone === 'red'
        ? 'var(--red)'
        : 'var(--orange, #c2761b)';
  return (
    <span
      className="px-1.5 py-0.5 rounded-full border text-[10px] leading-none"
      style={{ color, borderColor: color }}
    >
      {children}
    </span>
  );
}
