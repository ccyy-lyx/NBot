/**
 * Code 模型两栏面板（apps/web）
 * 职责：桌面左模型 / 右档位，手机先模型后档位；收藏/隐藏按账号保存，
 * 隐藏当前模型时保留选择并标注；不直接创建/重建会话。
 */
import {
  ChevronDown,
  EyeOff,
  RefreshCw,
  Search,
  Star,
} from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type {
  CodeAgentCatalogMetaDto,
  CodeAgentId,
  CodeAgentModelDto,
  CodeModelOptionDescriptorDto,
  CodeModelOptionSelection,
  CodeModelPreferencesDto,
} from '@nbot/shared';
import { ApiClientError } from '../lib/api';
import {
  emptyModelPreferences,
  matchesModelQuery,
  sortModelsForPicker,
  toggleIds,
  type CodeModelPreferencePatch,
} from '../lib/codeModelPreferences';
import {
  agyModelDisplay,
  findAgyThinkingGroup,
  groupAgyThinkingModels,
  parseAgyThinkingModel,
  type AgyThinkingGroup,
  type CodeModelDisplayRow,
} from '../lib/codeModelVariants';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import {
  defaultSelectionsForModel,
  displayValue,
  interactiveOptionsForModel,
  optionValueOf,
} from './CodeModelPicker';

export interface CodeModelPanelProps {
  agentId: CodeAgentId;
  agentName: string;
  models: CodeAgentModelDto[];
  preferences?: CodeModelPreferencesDto | null;
  catalog?: CodeAgentCatalogMetaDto | null;
  selectedModelId: string;
  selections: CodeModelOptionSelection[];
  legacyReasoningEfforts?: string[];
  emptyHint?: string;
  disabled?: boolean;
  loading?: boolean;
  error?: string | null;
  isCompact?: boolean;
  /** 隐藏弹层时复位搜索与手机步骤，不中断偏好请求 */
  active?: boolean;
  preferenceController?: CodeModelPreferenceController;
  onSelect: (modelId: string, selections: CodeModelOptionSelection[]) => void;
  onRefresh?: () => void;
  onSavePreferences?: (
    patch: CodeModelPreferencePatch,
    expectedRevision: number
  ) => Promise<CodeModelPreferencesDto>;
  /** 旧服务端能力接口没有偏好快照时，按需读取一次；失败则只读 */
  onLoadPreferences?: () => Promise<CodeModelPreferencesDto | null>;
  onPreferencesSaved?: (preferences: CodeModelPreferencesDto) => void;
  /** O3：跨 Agent 预览态，点选只更新草稿，由外层「切换并应用」统一提交 */
  deferApply?: boolean;
  /** 手机第二步「完成」：关闭外层弹层；不传时回到第一步，便于独立测试 */
  onFinish?: () => void;
  /** 跳转设置页「模型可见性」；不传时不显示入口 */
  onManageVisibility?: () => void;
}

function rowIds(
  row: CodeModelDisplayRow,
  allModels: readonly CodeAgentModelDto[]
): string[] {
  if (row.kind === 'single') return [row.model.id];
  // 设置页可能已单独隐藏组内某一档，整组操作必须从全量目录取 ID，不能用过滤后的 levels
  const ids = allModels
    .filter((model) => parseAgyThinkingModel(model)?.baseId === row.group.key)
    .map((model) => model.id);
  return ids.length > 0
    ? ids
    : row.group.levels.map((level) => level.model.id);
}

function rowFlag(
  row: CodeModelDisplayRow,
  allModels: readonly CodeAgentModelDto[],
  flag: 'favorite' | 'hidden'
): boolean {
  const ids = rowIds(row, allModels);
  return (
    ids.length > 0 &&
    ids.every((id) => Boolean(allModels.find((model) => model.id === id)?.[flag]))
  );
}

function rowLabel(row: CodeModelDisplayRow): string {
  return row.kind === 'group' ? row.group.baseName : row.model.name;
}

function rowMeta(row: CodeModelDisplayRow): string {
  if (row.kind === 'group') {
    return `思考档位 · ${row.group.levels.length} 档`;
  }
  return row.model.tag ?? row.model.id;
}

function groupSelected(group: AgyThinkingGroup | null, modelId: string): boolean {
  if (!group) return false;
  return group.levels.some((level) => level.model.id === modelId);
}

type PreferenceControllerOptions = Pick<
  CodeModelPanelProps,
  'agentId' | 'preferences' | 'disabled' | 'onSavePreferences' |
  'onLoadPreferences' | 'onPreferencesSaved' | 'onRefresh'
> & { enabled?: boolean };

export type CodeModelPreferenceController = ReturnType<typeof useCodeModelPreferenceController>;

/** 将偏好请求及版本状态保留在响应式布局切换之上。 */
export function useCodeModelPreferenceController({
  agentId,
  preferences = null,
  disabled = false,
  onSavePreferences,
  onLoadPreferences,
  onPreferencesSaved,
  onRefresh,
  enabled = true,
}: PreferenceControllerOptions) {
  const [savingAgents, setSavingAgents] = useState<Set<CodeAgentId>>(() => new Set());
  const saving = savingAgents.has(agentId);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [preferencesLoading, setPreferencesLoading] = useState(false);
  const [preferencesUnavailable, setPreferencesUnavailable] = useState(false);
  const preferenceRequestRef = useRef(0);
  const saveRequestRef = useRef(0);
  const saveTokensByAgentRef = useRef<Partial<Record<CodeAgentId, number>>>({});
  const conflictRevisionsRef = useRef<Partial<Record<CodeAgentId, number>>>({});
  const errorsByAgentRef = useRef<Partial<Record<CodeAgentId, string>>>({});
  const snapshotsByAgentRef = useRef<Partial<Record<CodeAgentId, CodeModelPreferencesDto>>>(
    preferences?.agentId === agentId ? { [agentId]: preferences } : {}
  );
  // 保存进行中的乐观值：同 revision 的迟到目录/刷新不能把它打回
  const optimisticByAgentRef = useRef<
    Partial<Record<CodeAgentId, CodeModelPreferencesDto>>
  >({});
  const conflictRef = useRef<{ agentId: CodeAgentId; revision: number } | null>(null);
  const attemptedAgentRef = useRef<string | null>(null);
  const previousAgentRef = useRef(agentId);
  const mountedRef = useRef(true);
  const loadPreferencesRef = useRef(onLoadPreferences);
  const onPreferencesSavedRef = useRef(onPreferencesSaved);
  const [localPreferences, setLocalPreferences] =
    useState<CodeModelPreferencesDto | null>(preferences);
  const latestPreferencesRef = useRef<CodeModelPreferencesDto | null>(preferences);

  useEffect(() => {
    loadPreferencesRef.current = onLoadPreferences;
  }, [onLoadPreferences]);

  useEffect(() => {
    onPreferencesSavedRef.current = onPreferencesSaved;
  }, [onPreferencesSaved]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 只接受比本地更新的能力快照，避免保存/刷新交错时旧 revision 把新值打回去
  useEffect(() => {
    if (!preferences || preferences.agentId !== agentId) return;
    const optimistic = optimisticByAgentRef.current[agentId];
    if (optimistic && preferences.revision <= optimistic.revision) return;
    const conflict = conflictRef.current;
    if (conflict?.agentId === agentId && preferences.revision <= conflict.revision) return;
    const latest = latestPreferencesRef.current;
    if (latest?.agentId === agentId && preferences.revision < latest.revision) return;
    latestPreferencesRef.current = preferences;
    snapshotsByAgentRef.current[agentId] = preferences;
    preferenceRequestRef.current += 1;
    setLocalPreferences((prev) =>
      !prev || prev.agentId !== agentId || preferences.revision >= prev.revision
        ? preferences
        : prev
    );
    setPreferencesUnavailable(false);
    setPreferencesLoading(false);
    if (conflict?.agentId === agentId) {
      conflictRef.current = null;
      delete conflictRevisionsRef.current[agentId];
      delete errorsByAgentRef.current[agentId];
      setSaveError('另一台设备刚改过模型设置，已刷新；请确认后再次操作');
    }
  }, [preferences, agentId]);

  // 旧服务端没有偏好快照时按需读取一次；loader 用 ref 保存，父级重渲染不会取消请求
  useEffect(() => {
    if (!enabled) return;
    if (preferences?.agentId === agentId && !conflictRef.current) {
      setPreferencesLoading(false);
      return;
    }
    const loader = loadPreferencesRef.current;
    if (!loader) {
      setPreferencesLoading(false);
      if (conflictRef.current?.agentId === agentId) setPreferencesUnavailable(true);
      return;
    }
    if (attemptedAgentRef.current === agentId) return;
    attemptedAgentRef.current = agentId;
    const token = ++preferenceRequestRef.current;
    setPreferencesLoading(true);
    loader()
      .then((loaded) => {
        if (!mountedRef.current || token !== preferenceRequestRef.current) return;
        if (loaded && loaded.agentId === agentId) {
          const optimistic = optimisticByAgentRef.current[agentId];
          if (optimistic && loaded.revision <= optimistic.revision) {
            // 保存中的乐观值优先；同/旧版本 loader 结果不能把它打回
            setPreferencesUnavailable(false);
            return;
          }
          const latest = latestPreferencesRef.current;
          const fresh = latest?.agentId === agentId && latest.revision >= loaded.revision
            ? latest
            : loaded;
          const conflict = conflictRef.current;
          if (conflict?.agentId === agentId && fresh.revision <= conflict.revision) {
            setPreferencesUnavailable(true);
            setSaveError('另一台设备刚改过模型设置，读取到旧数据；请刷新后重试');
            return;
          }
          latestPreferencesRef.current = fresh;
          snapshotsByAgentRef.current[agentId] = fresh;
          setLocalPreferences(fresh);
          setPreferencesUnavailable(false);
          onPreferencesSavedRef.current?.(fresh);
          if (conflict?.agentId === agentId) {
            conflictRef.current = null;
            delete conflictRevisionsRef.current[agentId];
            delete errorsByAgentRef.current[agentId];
            setSaveError('另一台设备刚改过模型设置，已刷新；请确认后再次操作');
          }
        } else {
          setPreferencesUnavailable(true);
        }
      })
      .catch(() => {
        if (mountedRef.current && token === preferenceRequestRef.current) {
          setPreferencesUnavailable(true);
        }
      })
      .finally(() => {
        if (mountedRef.current && token === preferenceRequestRef.current) {
          setPreferencesLoading(false);
        }
      });
  }, [preferences, agentId, enabled]);

  useLayoutEffect(() => {
    if (previousAgentRef.current === agentId) return;
    previousAgentRef.current = agentId;
    const incoming = preferences?.agentId === agentId ? preferences : null;
    const cached = snapshotsByAgentRef.current[agentId] ?? null;
    const optimistic = optimisticByAgentRef.current[agentId] ?? null;
    const nextPreferences =
      optimistic &&
      (!incoming || optimistic.revision >= incoming.revision) &&
      (!cached || optimistic.revision >= cached.revision)
        ? optimistic
        : cached && (!incoming || cached.revision > incoming.revision)
          ? cached
          : incoming;
    const conflictRevision = conflictRevisionsRef.current[agentId];
    const conflictResolved =
      conflictRevision !== undefined &&
      nextPreferences !== null &&
      nextPreferences.revision > conflictRevision;
    conflictRef.current = conflictRevision !== undefined && !conflictResolved
      ? { agentId, revision: conflictRevision }
      : null;
    if (conflictResolved) {
      delete conflictRevisionsRef.current[agentId];
      delete errorsByAgentRef.current[agentId];
    }
    if (nextPreferences !== optimistic) {
      latestPreferencesRef.current = nextPreferences;
      if (nextPreferences) {
        snapshotsByAgentRef.current[agentId] = nextPreferences;
      }
    }
    setSaveError(
      conflictResolved
        ? '另一台设备刚改过模型设置，已刷新；请确认后再次操作'
        : errorsByAgentRef.current[agentId] ?? null
    );
    setLocalPreferences(nextPreferences);
    setPreferencesUnavailable(conflictRef.current !== null);
    setPreferencesLoading(false);
    attemptedAgentRef.current = null;
    preferenceRequestRef.current += 1;
    if (
      !optimistic &&
      cached &&
      (!incoming || cached.revision > incoming.revision)
    ) {
      onPreferencesSaved?.(cached);
    }
    // 只在助手切换时重置；preferences 单独由上面的 revision 合并 effect 处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  /** 409 后旧服务端不会随能力目录返回新快照，需要主动再读一次偏好 */
  const reloadPreferences = async (
    expectedRevision: number
  ): Promise<'loaded' | 'failed' | 'old' | 'stale' | 'no-loader'> => {
    const loader = loadPreferencesRef.current;
    if (!loader) return 'no-loader';
    const token = ++preferenceRequestRef.current;
    setPreferencesLoading(true);
    try {
      const loaded = await loader();
      if (!mountedRef.current || token !== preferenceRequestRef.current) return 'stale';
      if (loaded && loaded.agentId === agentId) {
        const latest = latestPreferencesRef.current;
        const fresh = latest?.agentId === agentId && latest.revision > loaded.revision
          ? latest
          : loaded;
        if (fresh.revision <= expectedRevision) {
          setPreferencesUnavailable(true);
          return 'old';
        }
        latestPreferencesRef.current = fresh;
        snapshotsByAgentRef.current[agentId] = fresh;
        conflictRef.current = null;
        delete conflictRevisionsRef.current[agentId];
        delete errorsByAgentRef.current[agentId];
        setLocalPreferences(fresh);
        setPreferencesUnavailable(false);
        onPreferencesSaved?.(fresh);
        return 'loaded';
      } else {
        setPreferencesUnavailable(true);
        return 'failed';
      }
    } catch {
      if (mountedRef.current && token === preferenceRequestRef.current) {
        setPreferencesUnavailable(true);
        return 'failed';
      }
      return 'stale';
    } finally {
      if (mountedRef.current && token === preferenceRequestRef.current) {
        setPreferencesLoading(false);
      }
    }
  };

  const effectivePreferences = useMemo(
    () =>
      (localPreferences?.agentId === agentId ? localPreferences : null) ??
      (preferences?.agentId === agentId ? preferences : null) ??
      emptyModelPreferences(agentId),
    [localPreferences, preferences, agentId]
  );
  const preferencesReady =
    preferences?.agentId === agentId || localPreferences?.agentId === agentId;
  const preferencesReadOnly = !preferencesReady && !preferencesLoading;
  const canManagePreferences =
    Boolean(onSavePreferences) &&
    preferencesReady &&
    !preferencesUnavailable &&
    !preferencesLoading;

  const canRetryPreferences =
    Boolean(onLoadPreferences) &&
    preferencesUnavailable &&
    (conflictRef.current?.agentId === agentId || !preferencesReady);
  const retryPreferences = () => {
    if (!canRetryPreferences || preferencesLoading) return;
    const conflict = conflictRef.current?.agentId === agentId ? conflictRef.current : null;
    void reloadPreferences(conflict?.revision ?? -1).then((result) => {
      if (!mountedRef.current || previousAgentRef.current !== agentId || result === 'stale') return;
      if (result === 'loaded') {
        setSaveError(conflict ? '另一台设备刚改过模型设置，已刷新；请确认后再次操作' : null);
      } else if (result === 'failed') {
        setSaveError(conflict
          ? '另一台设备刚改过模型设置，刷新失败；请检查网络后重试'
          : '读取模型设置失败，请检查网络后重试');
      } else if (result === 'old') {
        setSaveError('另一台设备刚改过模型设置，读取到旧数据；请刷新后重试');
      }
    });
  };

  const applyPatch = async (patch: Partial<CodeModelPreferencePatch>) => {
    if (disabled || saving || !canManagePreferences) return;
    const previous = effectivePreferences;
    const fullPatch: CodeModelPreferencePatch = {
      hiddenModels: patch.hiddenModels ?? previous.hiddenModels,
      favoriteModels: patch.favoriteModels ?? previous.favoriteModels,
      modelOrder: patch.modelOrder ?? previous.modelOrder,
    };
    const next: CodeModelPreferencesDto = { ...previous, ...fullPatch };
    optimisticByAgentRef.current[agentId] = next;
    setLocalPreferences(next);
    setSaveError(null);
    if (!onSavePreferences) return;
    const saveToken = ++saveRequestRef.current;
    saveTokensByAgentRef.current[agentId] = saveToken;
    delete errorsByAgentRef.current[agentId];
    const isLiveRequest = () =>
      mountedRef.current && saveTokensByAgentRef.current[agentId] === saveToken;
    const isCurrentSave = () =>
      isLiveRequest() && previousAgentRef.current === agentId;
    setSavingAgents((current) => new Set(current).add(agentId));
    try {
      const saved = await onSavePreferences(fullPatch, previous.revision);
      if (!isLiveRequest() || saved.agentId !== agentId) return;
      const cached = snapshotsByAgentRef.current[agentId];
      if (cached && cached.revision > saved.revision) {
        return;
      }
      snapshotsByAgentRef.current[agentId] = saved;
      if (!isCurrentSave()) return;
      latestPreferencesRef.current = saved;
      setLocalPreferences(saved);
      setPreferencesUnavailable(false);
      onPreferencesSaved?.(saved);
    } catch (err) {
      if (!isLiveRequest()) return;
      const isConflict = err instanceof ApiClientError && err.status === 409;
      const errorMessage =
        err instanceof ApiClientError
          ? err.userMessage
          : err instanceof Error
            ? err.message
            : '保存模型设置失败，请重试';
      if (!isCurrentSave()) {
        const cached = snapshotsByAgentRef.current[agentId];
        if (isConflict && (!cached || cached.revision <= previous.revision)) {
          conflictRevisionsRef.current[agentId] = previous.revision;
          errorsByAgentRef.current[agentId] = '另一台设备刚改过模型设置，请确认最新状态后再次操作';
        } else if (!isConflict) {
          errorsByAgentRef.current[agentId] = errorMessage;
        }
        return;
      }
      // 若失败期间已到达更新的快照，不要用旧 previous 覆盖它
      setLocalPreferences((current) =>
        current && current.agentId === agentId && current.revision > previous.revision
          ? current
          : previous
      );
      if (isConflict) {
        const latest = latestPreferencesRef.current;
        if (latest?.agentId === agentId && latest.revision > previous.revision) {
          setLocalPreferences(latest);
          setPreferencesUnavailable(false);
          setSaveError('另一台设备刚改过模型设置，已刷新；请确认后再次操作');
          return;
        }
        conflictRef.current = { agentId, revision: previous.revision };
        conflictRevisionsRef.current[agentId] = previous.revision;
        errorsByAgentRef.current[agentId] = '另一台设备刚改过模型设置，请确认最新状态后再次操作';
        setPreferencesUnavailable(true);
        setSaveError('另一台设备刚改过模型设置，请确认最新状态后再次操作');
        void reloadPreferences(previous.revision)
          .then((result) => {
            if (!mountedRef.current || previousAgentRef.current !== agentId || result === 'stale') return;
            if (result === 'loaded') {
              setSaveError('另一台设备刚改过模型设置，已刷新；请确认后再次操作');
            } else if (result === 'failed') {
              setSaveError('另一台设备刚改过模型设置，刷新失败；请检查网络后重试');
            } else if (result === 'old') {
              setSaveError('另一台设备刚改过模型设置，读取到旧数据；请刷新后重试');
            }
            onRefresh?.();
          });
      } else {
        setSaveError(errorMessage);
      }
    } finally {
      if (isLiveRequest()) {
        const optimistic = optimisticByAgentRef.current[agentId];
        if (optimistic && latestPreferencesRef.current === optimistic) {
          latestPreferencesRef.current = snapshotsByAgentRef.current[agentId] ?? null;
        }
        if (optimistic && snapshotsByAgentRef.current[agentId] === optimistic) {
          delete snapshotsByAgentRef.current[agentId];
        }
        delete optimisticByAgentRef.current[agentId];
        delete saveTokensByAgentRef.current[agentId];
        setSavingAgents((current) => {
          const nextSaving = new Set(current);
          nextSaving.delete(agentId);
          return nextSaving;
        });
      }
    }
  };

  return {
    saving,
    saveError,
    preferencesLoading,
    preferencesUnavailable,
    effectivePreferences,
    preferencesReady,
    preferencesReadOnly,
    canManagePreferences,
    canRetryPreferences,
    retryPreferences,
    applyPatch,
  };
}

export function CodeModelPanel(props: CodeModelPanelProps) {
  if (props.preferenceController) {
    return <CodeModelPanelView {...props} preferenceController={props.preferenceController} />;
  }
  return <SelfManagedCodeModelPanel {...props} />;
}

function SelfManagedCodeModelPanel(props: CodeModelPanelProps) {
  const preferenceController = useCodeModelPreferenceController(props);
  return <CodeModelPanelView {...props} preferenceController={preferenceController} />;
}

function CodeModelPanelView({
  agentId,
  agentName,
  models,
  catalog = null,
  selectedModelId,
  selections,
  legacyReasoningEfforts,
  emptyHint,
  disabled = false,
  loading = false,
  error = null,
  deferApply = false,
  isCompact,
  active = true,
  onSelect,
  onRefresh,
  onFinish,
  onManageVisibility,
  preferenceController,
}: CodeModelPanelProps & { preferenceController: CodeModelPreferenceController }) {
  const detectedCompact = useIsCompactViewport();
  const compact = isCompact ?? detectedCompact;
  const [search, setSearch] = useState('');
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const {
    saving, saveError, preferencesLoading, preferencesUnavailable,
    effectivePreferences, preferencesReady, preferencesReadOnly,
    canManagePreferences, canRetryPreferences, retryPreferences, applyPatch,
  } = preferenceController;

  useLayoutEffect(() => {
    if (!active) {
      setSearch('');
      setHiddenOpen(false);
      setStep(1);
    }
  }, [active]);

  useLayoutEffect(() => {
    setSearch('');
    setHiddenOpen(false);
    setStep(1);
  }, [agentId]);

  const decoratedModels = useMemo(() => {
    // 旧服务端没有偏好快照时，保留 DTO 自带的 hidden/favorite/order，不能静默抹掉
    if (!preferencesReady) return models;
    const hidden = new Set(effectivePreferences.hiddenModels);
    const favorite = new Set(effectivePreferences.favoriteModels);
    const orderIndex = new Map(
      effectivePreferences.modelOrder.map((id, index) => [id, index])
    );
    return models.map((model) => ({
      ...model,
      hidden: hidden.has(model.id),
      favorite: favorite.has(model.id),
      ...(orderIndex.has(model.id)
        ? { order: orderIndex.get(model.id) ?? 0 }
        : { order: undefined }),
    }));
  }, [models, effectivePreferences, preferencesReady]);
  const selectedModel = useMemo(
    () => models.find((model) => model.id === selectedModelId) ?? null,
    [models, selectedModelId]
  );
  const selectedGroup = useMemo(
    () => findAgyThinkingGroup(decoratedModels, agentId, selectedModelId),
    [decoratedModels, agentId, selectedModelId]
  );
  const selectedIds = useMemo(
    () =>
      new Set(
        selectedGroup
          ? selectedGroup.levels.map((level) => level.model.id)
          : selectedModelId
            ? [selectedModelId]
            : []
      ),
    [selectedGroup, selectedModelId]
  );
  const visibleModels = useMemo(
    () =>
      sortModelsForPicker(
        decoratedModels.filter(
          (model) =>
            (!model.hidden || selectedIds.has(model.id)) &&
            matchesModelQuery(model, search)
        )
      ),
    [decoratedModels, selectedIds, search]
  );
  const displayRows = useMemo(
    () => groupAgyThinkingModels(visibleModels, agentId, selectedModelId),
    [visibleModels, agentId, selectedModelId]
  );
  const hiddenModels = useMemo(
    () =>
      decoratedModels.filter(
        (model) => model.hidden && matchesModelQuery(model, search)
      ),
    [decoratedModels, search]
  );
  const hiddenRows = useMemo(
    () => groupAgyThinkingModels(hiddenModels, agentId, selectedModelId),
    [hiddenModels, agentId, selectedModelId]
  );
  const hiddenExpanded = hiddenOpen || (search.trim().length > 0 && hiddenRows.length > 0);
  const selectedDisplay = selectedModel
    ? agyModelDisplay(selectedModel, agentId)
    : null;
  const modelCount = decoratedModels.length;
  const selectedHidden = Boolean(
    selectedModelId &&
      decoratedModels.find((model) => model.id === selectedModelId)?.hidden
  );

  const toggleFavorite = (row: CodeModelDisplayRow) => {
    const ids = rowIds(row, decoratedModels);
    void applyPatch({
      favoriteModels: toggleIds(effectivePreferences.favoriteModels, ids),
    });
  };

  const toggleHidden = (row: CodeModelDisplayRow) => {
    const ids = rowIds(row, decoratedModels);
    void applyPatch({
      hiddenModels: toggleIds(effectivePreferences.hiddenModels, ids),
    });
  };

  const restoreRow = (row: CodeModelDisplayRow) => {
    const ids = rowIds(row, decoratedModels);
    void applyPatch({
      hiddenModels: effectivePreferences.hiddenModels.filter(
        (id) => !ids.includes(id)
      ),
    });
  };

  const selectRow = (row: CodeModelDisplayRow) => {
    if (disabled) return;
    if (row.kind === 'group') {
      const representative = row.group.selectedLevel
        ? row.group.representative
        : row.group.representative;
      onSelect(
        representative.id,
        defaultSelectionsForModel(representative, legacyReasoningEfforts)
      );
    } else {
      onSelect(
        row.model.id,
        defaultSelectionsForModel(row.model, legacyReasoningEfforts)
      );
    }
    if (compact) setStep(2);
  };

  const selectGroupLevel = (group: AgyThinkingGroup, model: CodeAgentModelDto) => {
    if (disabled) return;
    onSelect(model.id, defaultSelectionsForModel(model, legacyReasoningEfforts));
    if (compact) setStep(2);
  };

  const updateOption = (
    descriptor: CodeModelOptionDescriptorDto,
    value: string | boolean
  ) => {
    if (!selectedModel || disabled) return;
    if (descriptor.role === 'context' && value === 'default') {
      onSelect(
        selectedModel.id,
        selections.filter((selection) => selection.id !== descriptor.id)
      );
      return;
    }
    const next = selections.filter((selection) => selection.id !== descriptor.id);
    next.push({ id: descriptor.id, value });
    onSelect(selectedModel.id, next);
  };

  const handleNavKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const target = event.target as HTMLElement;
    // 搜索框/输入控件里的方向键和 Home/End 必须保留给光标
    if (target.closest('input, textarea, select')) return;
    if (!target.closest('[data-nav-item]')) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[data-nav-item]')
    ).filter((item) => !item.hasAttribute('disabled'));
    if (items.length === 0) return;
    const active = document.activeElement as HTMLElement | null;
    const currentIndex = active ? items.indexOf(active) : -1;
    let nextIndex = currentIndex < 0 ? 0 : currentIndex;
    if (event.key === 'ArrowDown') {
      nextIndex = Math.min(items.length - 1, currentIndex + 1);
    } else if (event.key === 'ArrowUp') {
      nextIndex = Math.max(0, currentIndex - 1);
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = items.length - 1;
    }
    event.preventDefault();
    items[Math.max(0, nextIndex)]?.focus();
  };

  const renderRow = (row: CodeModelDisplayRow) => {
    const active =
      row.kind === 'group'
        ? groupSelected(selectedGroup, selectedModelId) &&
          selectedGroup?.key === row.group.key
        : row.model.id === selectedModelId;
    const favorite = rowFlag(row, decoratedModels, 'favorite');
    const hidden = rowFlag(row, decoratedModels, 'hidden');
    const label = rowLabel(row);
    return (
      <div
        key={row.key}
        className="rounded-xl border px-1.5 py-1.5 flex flex-col gap-1"
        style={{
          borderColor: active ? 'var(--ink-btn)' : 'transparent',
          backgroundColor: active ? 'var(--active-row)' : 'transparent',
        }}
      >
        <div className="flex items-center gap-1 min-w-0">
          <button
            type="button"
            aria-label={label}
            aria-pressed={active}
            disabled={disabled}
            data-nav-item
            onClick={() => selectRow(row)}
            className="min-w-0 flex-1 text-left cursor-pointer disabled:opacity-50"
          >
            <span className="block text-[11px] font-semibold truncate">
              {label}
              {hidden && (
                <span
                  className="ml-1 inline-block px-1 py-0.5 rounded-full text-[8.5px] font-bold align-middle"
                  style={{
                    color: 'var(--warn-text)',
                    backgroundColor: 'var(--warn-bg)',
                    border: '1px dashed var(--warn-border)',
                  }}
                >
                  已隐藏
                </span>
              )}
            </span>
            <span
              className="block text-[9px] truncate"
              style={{ color: 'var(--muted)' }}
            >
              {rowMeta(row)}
            </span>
          </button>
          <button
            type="button"
            aria-label={`${favorite ? '取消收藏' : '收藏'} ${label}`}
            disabled={disabled || saving || !canManagePreferences}
            onClick={() => toggleFavorite(row)}
            className="w-6 h-6 rounded-full border flex items-center justify-center cursor-pointer disabled:opacity-40 shrink-0"
            style={{
              borderColor: favorite ? 'var(--orange)' : 'var(--border)',
              backgroundColor: favorite ? 'var(--orange-soft)' : 'transparent',
              color: favorite ? 'var(--orange)' : 'var(--muted)',
            }}
          >
            <Star size={10} fill={favorite ? 'currentColor' : 'none'} />
          </button>
          <button
            type="button"
            aria-label={`隐藏 ${label}`}
            disabled={disabled || saving || !canManagePreferences}
            onClick={() => toggleHidden(row)}
            className="w-6 h-6 rounded-full border flex items-center justify-center cursor-pointer disabled:opacity-40 shrink-0"
            style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
          >
            <EyeOff size={10} />
          </button>
        </div>
        {row.kind === 'group' && (
          <div className="flex flex-wrap gap-1">
            {row.group.levels.map((level) => {
              const levelActive = level.model.id === selectedModelId;
              return (
                <button
                  key={level.level}
                  type="button"
                  aria-label={`${row.group.baseName} ${level.label}`}
                  aria-pressed={levelActive}
                  disabled={disabled}
                  data-nav-item
                  onClick={() => selectGroupLevel(row.group, level.model)}
                  className="min-h-6 px-2 py-1 rounded-full border text-[9px] font-semibold cursor-pointer disabled:opacity-50"
                  style={{
                    backgroundColor: levelActive ? 'var(--ink-btn)' : 'transparent',
                    borderColor: levelActive ? 'var(--ink-btn)' : 'var(--border)',
                    color: levelActive ? 'var(--ink-btn-text)' : 'var(--muted)',
                  }}
                >
                  {level.label}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderHiddenGroup = () => {
    if (hiddenRows.length === 0) return null;
    return (
      <div className="border-t pt-1.5" style={{ borderColor: 'var(--border)' }}>
        <button
          type="button"
          aria-expanded={hiddenExpanded}
          aria-controls="code-model-hidden-list"
          onClick={() => setHiddenOpen((value) => !value)}
          className="w-full min-h-6 flex items-center justify-between gap-1 px-1 py-1 text-[10px] cursor-pointer"
          style={{ color: 'var(--muted)' }}
        >
          <span>
            已隐藏 <b style={{ color: 'var(--text-2)' }}>({hiddenModels.length})</b>
          </span>
          <ChevronDown
            size={11}
            className={`transition-transform ${hiddenExpanded ? 'rotate-180' : ''}`}
          />
        </button>
        {hiddenExpanded && (
          <div
            id="code-model-hidden-list"
            className="flex flex-col gap-1 pt-1"
          >
            {hiddenRows.map((row) => {
              const label = rowLabel(row);
              const favorite = rowFlag(row, decoratedModels, 'favorite');
              return (
                <div
                  key={row.key}
                  className="flex items-center gap-1 rounded-lg px-1.5 py-1"
                  style={{ backgroundColor: 'var(--subtle-bg)' }}
                >
                  <span className="min-w-0 flex-1 text-[10px] truncate" style={{ color: 'var(--text-2)' }}>
                    {label}
                    {row.kind === 'group' ? '（整组）' : ''}
                  </span>
                  <button
                    type="button"
                    aria-label={`${favorite ? '取消收藏' : '收藏'} ${label}`}
                    disabled={disabled || saving || !canManagePreferences}
                    onClick={() => toggleFavorite(row)}
                    className="w-6 h-6 rounded-full border flex items-center justify-center cursor-pointer disabled:opacity-40"
                    style={{
                      borderColor: favorite ? 'var(--orange)' : 'var(--border)',
                      color: favorite ? 'var(--orange)' : 'var(--muted)',
                    }}
                  >
                    <Star size={9} fill={favorite ? 'currentColor' : 'none'} />
                  </button>
                  <button
                    type="button"
                    disabled={disabled || saving || !canManagePreferences}
                    onClick={() => restoreRow(row)}
                    className="min-h-6 px-2 py-1 rounded-full border text-[9.5px] cursor-pointer disabled:opacity-40"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
                  >
                    恢复
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderOptions = () => {
    if (!selectedModel) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center gap-1 text-center px-3 py-6" style={{ color: 'var(--muted)' }}>
          <span className="text-xl opacity-50">◇</span>
          <b className="text-[11px]" style={{ color: 'var(--text-2)' }}>
            {selectedModelId ? '正在读取模型' : '默认模型（由助手决定）'}
          </b>
          <span className="text-[10px] leading-relaxed">
            {selectedModelId
              ? '模型信息暂不可用，请刷新目录。'
              : '默认模型无需选择额外档位；点「完成」即可。'}
          </span>
        </div>
      );
    }
    if (selectedGroup) {
      return (
        <div className="flex flex-col gap-2">
          <div className="text-[10px] font-semibold" style={{ color: 'var(--muted)' }}>
            Thinking
          </div>
          <div className="flex flex-wrap gap-1">
            {selectedGroup.levels.map((level) => {
              const active = selectedGroup.selectedLevel === level.level;
              return (
                <button
                  key={level.level}
                  type="button"
                  aria-label={`Thinking ${level.label}`}
                  aria-pressed={active}
                  disabled={disabled}
                  onClick={() => selectGroupLevel(selectedGroup, level.model)}
                  className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                  style={{
                    backgroundColor: active ? 'var(--ink-btn)' : 'transparent',
                    borderColor: active ? 'var(--ink-btn)' : 'var(--border)',
                    color: active ? 'var(--ink-btn-text)' : 'var(--text-2)',
                  }}
                >
                  {level.label}
                </button>
              );
            })}
          </div>
          <div className="text-[9px] leading-relaxed" style={{ color: 'var(--muted)' }}>
            底层使用真实 flat 模型 ID；设置页仍按真实模型逐个管理。
          </div>
        </div>
      );
    }
    const options = interactiveOptionsForModel(selectedModel, legacyReasoningEfforts);
    if (options.length === 0) {
      return (
        <div
          className="rounded-xl border px-2.5 py-3 text-[10px] leading-relaxed text-center"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          该模型没有声明额外档位；选择后按助手默认执行。
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-2">
        {options.map((option) => {
          const current = optionValueOf(selections, option);
          const isContext = option.role === 'context';
          const values = option.values ?? [];
          return (
            <div key={option.id} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[10px] font-semibold" style={{ color: 'var(--text-2)' }}>
                  {option.label}
                </span>
                <span className="text-[9px]" style={{ color: 'var(--muted)' }}>
                  {option.role === 'reasoning'
                    ? '思考强度'
                    : option.role === 'context'
                      ? '上下文档位'
                      : '速度档位'}
                </span>
              </div>
              {option.kind === 'boolean' ? (
                <div className="flex flex-wrap gap-1">
                  {(option.role === 'speed' ? [false, true] : [true, false]).map(
                    (value) => {
                      const active = current === value;
                      return (
                        <button
                          key={String(value)}
                          type="button"
                          aria-pressed={active}
                          disabled={disabled}
                          data-nav-item
                          onClick={() => updateOption(option, value)}
                          className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                          style={{
                            backgroundColor: active ? 'var(--ink-btn)' : 'transparent',
                            borderColor: active ? 'var(--ink-btn)' : 'var(--border)',
                            color: active ? 'var(--ink-btn-text)' : 'var(--text-2)',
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
                    }
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {isContext && (
                    <button
                      type="button"
                      aria-pressed={current === 'default'}
                      disabled={disabled}
                      data-nav-item
                      onClick={() => updateOption(option, 'default')}
                      className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                      style={{
                        backgroundColor:
                          current === 'default' ? 'var(--ink-btn)' : 'transparent',
                        borderColor:
                          current === 'default' ? 'var(--ink-btn)' : 'var(--border)',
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
                        disabled={disabled}
                        data-nav-item
                        onClick={() => updateOption(option, value.value)}
                        className="px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                        style={{
                          backgroundColor: active ? 'var(--ink-btn)' : 'transparent',
                          borderColor: active ? 'var(--ink-btn)' : 'var(--border)',
                          color: active ? 'var(--ink-btn-text)' : 'var(--text-2)',
                        }}
                      >
                        {value.label}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="text-[9px]" style={{ color: 'var(--muted)' }}>
                当前：{displayValue(option, current)}
                {option.defaultValue !== undefined
                  ? ` · 默认：${displayValue(option, option.defaultValue)}`
                  : ''}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const listBody = (
    <>
      <div className="flex items-center gap-1.5">
        <div
          className="flex items-center gap-1.5 flex-1 min-w-0 px-2 py-1 rounded-lg border"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--subtle-bg)' }}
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
        {(onRefresh || canRetryPreferences) && (
          <button
            type="button"
            aria-label={onRefresh ? '刷新模型目录' : '重新读取模型偏好'}
            onClick={() => {
              onRefresh?.();
              retryPreferences();
            }}
            disabled={disabled || loading || saving || preferencesLoading}
            className="px-2 py-1 rounded-lg border text-[10px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
          </button>
        )}
      </div>

      {catalog?.stale && (
        <div
          className="rounded-lg px-2 py-1 text-[9.5px] leading-relaxed"
          style={{
            backgroundColor: 'var(--warn-bg)',
            color: 'var(--warn-text)',
            border: '1px dashed var(--warn-border)',
          }}
        >
          可能已过期：{catalog.note ?? '显示上次成功目录'}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-lg px-2 py-1 text-[9.5px] leading-relaxed"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {error}
        </div>
      )}
      {saveError && (
        <div
          role="alert"
          className="rounded-lg px-2 py-1 text-[9.5px] leading-relaxed"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {saveError}
        </div>
      )}
      {preferencesLoading && (
        <div className="px-1 text-[9.5px]" style={{ color: 'var(--muted)' }}>
          正在读取模型偏好…
        </div>
      )}
      {(preferencesUnavailable || preferencesReadOnly) && (
        <div
          className="rounded-lg px-2 py-1 text-[9.5px] leading-relaxed"
          style={{
            backgroundColor: 'var(--warn-bg)',
            color: 'var(--warn-text)',
            border: '1px dashed var(--warn-border)',
          }}
        >
          当前服务端未返回偏好快照；可先选模型/档位，收藏/隐藏请到设置页管理。
        </div>
      )}

      {loading && models.length === 0 ? (
        <div className="px-2 py-3 text-[10px]" style={{ color: 'var(--muted)' }}>
          正在读取模型目录…
        </div>
      ) : displayRows.length === 0 ? (
        <div className="rounded-xl px-2.5 py-3 text-[10px] leading-relaxed" style={{ color: 'var(--muted)', backgroundColor: 'var(--subtle-bg)' }}>
          {search.trim()
            ? '没有匹配的可见模型；被隐藏的模型可在下方恢复。'
            : emptyHint
              ? `${emptyHint}；将使用默认模型。`
              : '该助手暂未返回模型；不会显示猜测模型。'}
        </div>
      ) : (
        <div className="flex flex-col gap-1 overflow-y-auto max-h-[290px] pr-0.5">
          <button
            type="button"
            aria-pressed={!selectedModelId}
            disabled={disabled}
            data-nav-item
            onClick={() => {
              onSelect('', []);
              if (compact) setStep(2);
            }}
            className="w-full text-left px-2 py-1.5 rounded-xl border cursor-pointer disabled:opacity-50"
            style={{
              backgroundColor: !selectedModelId ? 'var(--active-row)' : 'transparent',
              borderColor: !selectedModelId ? 'var(--ink-btn)' : 'var(--border)',
            }}
          >
            <span className="block text-[11px] font-semibold">默认模型（由助手决定）</span>
            <span className="block text-[9px] mt-0.5" style={{ color: 'var(--muted)' }}>
              保留历史会话的“默认模型”，不强制迁移
            </span>
          </button>
          {displayRows.map(renderRow)}
        </div>
      )}
      {renderHiddenGroup()}
      {onManageVisibility && (
        <button
          type="button"
          onClick={onManageVisibility}
          className="self-start min-h-6 px-1.5 py-1 text-[9.5px] font-semibold cursor-pointer"
          style={{ color: 'var(--link-blue)' }}
        >
          管理模型可见性
        </button>
      )}
    </>
  );

  const title = (
    <div className="flex items-center justify-between gap-2">
      <span className="text-[10.5px] font-semibold" style={{ color: 'var(--muted)' }}>
        {compact ? (step === 1 ? '1/2 选择模型' : '2/2 选择档位') : '模型与档位'}
      </span>
      <span className="text-[9.5px]" style={{ color: 'var(--muted)' }}>
        {agentName} · {modelCount} 个模型
      </span>
    </div>
  );

  if (compact) {
    return (
      <div
        className="flex flex-col gap-2 text-xs min-w-0"
        onKeyDown={handleNavKeyDown}
      >
        {title}
        {step === 1 ? (
          <>
            {listBody}
            <div className="text-[9.5px] leading-relaxed" style={{ color: 'var(--muted)' }}>
              {deferApply
                ? '点模型只更新草稿；点下方「切换并应用」后生效，可继续比较其他 Agent。'
                : '点模型立即生效并进入档位页；新会话不再显示已隐藏模型，当前会话保留。'}
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <b className="text-[11px]">{selectedDisplay?.name ?? '默认模型'}</b>
              <button
                type="button"
                onClick={() => setStep(1)}
                className="px-2 py-1 rounded-full border text-[10px] cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
              >
                ← 返回模型
              </button>
            </div>
            {saveError && (
              <div
                role="alert"
                className="rounded-lg px-2 py-1 text-[9.5px] leading-relaxed"
                style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
              >
                {saveError}
              </div>
            )}
            {preferencesUnavailable && (
              <div
                className="rounded-lg px-2 py-1 text-[9.5px] leading-relaxed flex items-center justify-between gap-2"
                style={{
                  backgroundColor: 'var(--warn-bg)',
                  color: 'var(--warn-text)',
                  border: '1px dashed var(--warn-border)',
                }}
              >
                <span>未读到最新偏好；收藏/隐藏已暂停，避免覆盖另一台设备。</span>
                {canRetryPreferences && (
                  <button
                    type="button"
                    onClick={retryPreferences}
                    disabled={preferencesLoading || saving}
                    className="shrink-0 px-1.5 py-0.5 rounded border text-[9px] font-semibold cursor-pointer disabled:opacity-50"
                    style={{ borderColor: 'var(--warn-border)' }}
                  >
                    重新读取
                  </button>
                )}
              </div>
            )}
            {selectedHidden && (
              <div
                className="rounded-lg px-2 py-1 text-[9.5px]"
                style={{ backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)', border: '1px dashed var(--warn-border)' }}
              >
                当前模型已隐藏；仍可在本会话继续使用，新会话不再显示。
              </div>
            )}
            <div className="rounded-xl border p-2" style={{ borderColor: 'var(--border)' }}>
              {renderOptions()}
            </div>
            <button
              type="button"
              onClick={() => (onFinish ? onFinish() : setStep(1))}
              className="w-full py-2 rounded-xl text-[11px] font-bold cursor-pointer"
              style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
            >
              完成
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <div
      className="grid grid-cols-[minmax(0,0.96fr)_minmax(0,1.04fr)] gap-2 min-h-[330px] min-w-0"
      onKeyDown={handleNavKeyDown}
    >
      <div
        className="min-w-0 rounded-2xl border p-2 flex flex-col gap-2"
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--card-bg)' }}
      >
        {title}
        {listBody}
      </div>
      <div
        className="min-w-0 rounded-2xl border p-2 flex flex-col gap-2"
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--card-bg)' }}
      >
        <div
          className="rounded-xl border px-2 py-1.5"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--subtle-bg)' }}
        >
          <div className="flex items-center gap-1 min-w-0">
            <b className="text-[11px] truncate">{selectedDisplay?.name ?? '默认模型'}</b>
            {selectedHidden && (
              <span
                className="px-1 py-0.5 rounded-full text-[8.5px] font-bold"
                style={{ color: 'var(--warn-text)', backgroundColor: 'var(--warn-bg)', border: '1px dashed var(--warn-border)' }}
              >
                已隐藏
              </span>
            )}
          </div>
          <div className="text-[9px] mt-0.5 truncate" style={{ color: 'var(--muted)' }}>
            {selectedModel ? (selectedModel.tag ?? selectedModel.id) : '目录为空'}
            {selectedDisplay?.levelLabel ? ` · ${selectedDisplay.levelLabel}` : ''}
          </div>
        </div>
        <div className="overflow-y-auto max-h-[270px] pr-0.5">{renderOptions()}</div>
        <div className="mt-auto pt-1.5 border-t text-[9px]" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
          {saving
            ? '保存中…'
            : deferApply
              ? '点选只更新草稿 · 点「切换并应用」后生效'
              : '点选即生效 · 收藏 / 隐藏按账号保存'}
        </div>
      </div>
    </div>
  );
}
