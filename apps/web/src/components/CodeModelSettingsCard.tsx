/**
 * Code 模型可见性设置卡片（apps/web，仅主人挂载）
 * 职责：按助手列出真实探测到的模型，支持隐藏/显示、收藏置顶与上下排序；
 * 偏好按账号跨端同步，revision 冲突时提示刷新，不静默覆盖另一台设备。
 */
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  RefreshCw,
  Star,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CODE_AGENT_DISPLAY_NAMES,
  CODE_AGENT_IDS,
  type CodeAgentId,
  type CodeAgentModelDto,
  type CodeModelPreferencesDto,
} from '@nbot/shared';
import { ApiClientError } from '../lib/api';
import { useAuth } from '../context/AuthContext';

interface AgentModelState {
  agentId: CodeAgentId;
  models: CodeAgentModelDto[];
  preference: CodeModelPreferencesDto;
}

function emptyPreference(agentId: CodeAgentId): CodeModelPreferencesDto {
  return {
    agentId,
    hiddenModels: [],
    favoriteModels: [],
    modelOrder: [],
    revision: 0,
    updatedAt: '',
  };
}

function applyOrder(
  models: CodeAgentModelDto[],
  order: string[]
): CodeAgentModelDto[] {
  const index = new Map(order.map((id, position) => [id, position]));
  return [...models].sort((a, b) => {
    const left = index.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const right = index.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return left - right;
  });
}

export function CodeModelSettingsCard() {
  const { api } = useAuth();
  const [items, setItems] = useState<Record<string, AgentModelState>>({});
  const [agentId, setAgentId] = useState<CodeAgentId>('codex');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [manifestBusy, setManifestBusy] = useState(false);
  // 409 后只有读到比冲突版本更新的快照，才允许继续保存；避免用旧 revision 反复重试
  const staleAgentsRef = useRef<Partial<Record<CodeAgentId, number>>>({});
  const [staleAgents, setStaleAgents] = useState<
    Partial<Record<CodeAgentId, number>>
  >({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (
        !api ||
        typeof api.getCodeStatus !== 'function' ||
        typeof api.listCodeModelPreferences !== 'function'
      ) {
        setItems({});
        return false;
      }
      const [status, preferences] = await Promise.all([
        api.getCodeStatus(),
        api.listCodeModelPreferences(),
      ]);
      const prefByAgent = new Map(
        preferences.items.map((preference) => [preference.agentId, preference])
      );
      const next: Record<string, AgentModelState> = {};
      for (const id of CODE_AGENT_IDS) {
        const preference = prefByAgent.get(id) ?? emptyPreference(id);
        const agentStatus = status.agents[id];
        // 能力目录优先；旧 Worker 回退到 agents_status.models
        const models =
          agentStatus?.capabilities?.models ??
          agentStatus?.models ??
          [];
        next[id] = {
          agentId: id,
          models: applyOrder(models, preference.modelOrder),
          preference,
        };
      }
      // 只有读到比冲突版本更新的快照才解除只读，避免用旧 revision 继续提交
      const nextStale = { ...staleAgentsRef.current };
      let staleChanged = false;
      for (const id of CODE_AGENT_IDS) {
        const blockedRevision = nextStale[id];
        if (
          blockedRevision !== undefined &&
          next[id].preference.revision > blockedRevision
        ) {
          delete nextStale[id];
          staleChanged = true;
        }
      }
      if (staleChanged) {
        staleAgentsRef.current = nextStale;
        setStaleAgents(nextStale);
      }
      setItems((previous) => {
        const merged = { ...next };
        for (const id of CODE_AGENT_IDS) {
          const known = previous[id]?.preference;
          if (known && known.revision > next[id].preference.revision) {
            merged[id] = {
              ...next[id],
              preference: known,
              models: applyOrder(next[id].models, known.modelOrder),
            };
          }
        }
        return merged;
      });
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取模型设置失败');
      return false;
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(async () => {
    const loaded = await load();
    if (!loaded) return;
    if (staleAgentsRef.current[agentId] !== undefined) {
      setError('读取到的偏好仍是旧版本，暂不能保存；请稍后再次刷新');
    }
  }, [agentId, load]);

  const current = items[agentId];
  const actionsBlocked = saving || staleAgents[agentId] !== undefined;
  const visibleModels = useMemo(() => {
    if (!current) return [];
    const hidden = new Set(current.preference.hiddenModels);
    const keyword = filter.trim().toLowerCase();
    return current.models.filter((model) => {
      if (hidden.has(model.id)) return false;
      if (!keyword) return true;
      return (
        model.name.toLowerCase().includes(keyword) ||
        model.id.toLowerCase().includes(keyword)
      );
    });
  }, [current, filter]);
  const hiddenModels = useMemo(() => {
    if (!current) return [];
    const hidden = new Set(current.preference.hiddenModels);
    return current.models.filter((model) => hidden.has(model.id));
  }, [current]);

  const savePreference = useCallback(
    async (
      targetAgentId: CodeAgentId,
      patch: Partial<
        Pick<
          CodeModelPreferencesDto,
          'hiddenModels' | 'favoriteModels' | 'modelOrder'
        >
      >
    ) => {
      const state = items[targetAgentId];
      if (
        !state ||
        saving ||
        staleAgentsRef.current[targetAgentId] !== undefined
      ) {
        return;
      }
      const nextPreference: CodeModelPreferencesDto = {
        ...state.preference,
        ...patch,
      };
      setSaving(true);
      setError(null);
      setNotice(null);
      try {
        const saved = await api.saveCodeModelPreferences(targetAgentId, {
          hiddenModels: nextPreference.hiddenModels,
          favoriteModels: nextPreference.favoriteModels,
          modelOrder: nextPreference.modelOrder,
          expectedRevision: state.preference.revision,
        });
        setItems((prev) => {
          const current = prev[targetAgentId];
          if (!current || saved.agentId !== targetAgentId || current.preference.revision > saved.revision) return prev;
          return {
            ...prev,
            [targetAgentId]: {
              ...current,
              preference: saved,
              models: applyOrder(current.models, saved.modelOrder),
            },
          };
        });
        setNotice('模型设置已同步');
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 409) {
          // 记录冲突版本；重读失败时禁止继续用旧版本保存
          staleAgentsRef.current = {
            ...staleAgentsRef.current,
            [targetAgentId]: state.preference.revision,
          };
          setStaleAgents(staleAgentsRef.current);
          const refreshed = await load();
          const resolved = staleAgentsRef.current[targetAgentId] === undefined;
          setError(
            resolved
              ? '另一台设备刚改过模型设置，已刷新；请确认后再次操作'
              : refreshed
                ? '读取到的偏好仍是旧版本，未完成刷新；请稍后再次刷新'
                : '另一台设备刚改过模型设置，刷新失败；请检查网络后重试'
          );
        } else {
          setError(err instanceof Error ? err.message : '保存模型设置失败');
        }
      } finally {
        setSaving(false);
      }
    },
    [api, items, load, saving]
  );

  const toggleHidden = (modelId: string) => {
    if (!current) return;
    const hidden = new Set(current.preference.hiddenModels);
    if (hidden.has(modelId)) hidden.delete(modelId);
    else hidden.add(modelId);
    void savePreference(agentId, {
      hiddenModels: [...hidden],
      // 隐藏/显示不强制改变排序；保留收藏
    });
  };

  const toggleFavorite = (modelId: string) => {
    if (!current) return;
    const favorite = new Set(current.preference.favoriteModels);
    if (favorite.has(modelId)) favorite.delete(modelId);
    else favorite.add(modelId);
    void savePreference(agentId, { favoriteModels: [...favorite] });
  };

  const move = (modelId: string, delta: -1 | 1) => {
    if (!current || actionsBlocked) return;
    const order = current.models.map((model) => model.id);
    const index = order.indexOf(modelId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    const reordered = applyOrder(current.models, order);
    setItems((prev) => ({
      ...prev,
      [agentId]: { ...prev[agentId], models: reordered },
    }));
    void savePreference(agentId, { modelOrder: order });
  };

  const setAllHidden = (hide: boolean) => {
    if (!current) return;
    void savePreference(agentId, {
      hiddenModels: hide ? current.models.map((model) => model.id) : [],
    });
  };

  const refreshManifest = async () => {
    if (!api || typeof api.refreshClaudeManifest !== 'function') {
      setError('当前环境暂不支持 Claude 清单更新');
      return;
    }
    setManifestBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.refreshClaudeManifest();
      setNotice(
        `Claude 清单已更新：版本 ${String(result.version)}（${result.updatedAt}）`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Claude 清单更新失败');
    } finally {
      setManifestBusy(false);
    }
  };

  const displayName = CODE_AGENT_DISPLAY_NAMES[agentId] ?? agentId;
  const currentModels = current?.models ?? [];
  const filterNeeded = currentModels.length > 8;

  return (
    <section
      className="rounded-2xl border p-4 flex flex-col gap-3"
      style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-bold">Code 模型可见性</h2>
          <p className="text-[11px] mt-1" style={{ color: 'var(--muted)' }}>
            按账号跨端同步：隐藏只影响新会话选择器默认展示，不阻止已选中的旧会话继续使用。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer disabled:opacity-50"
          style={{ borderColor: 'var(--border)' }}
        >
          <RefreshCw size={12} /> 刷新
        </button>
      </div>

      <div className="flex flex-wrap gap-1">
        {CODE_AGENT_IDS.map((id) => {
          const active = id === agentId;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setAgentId(id)}
              aria-pressed={active}
              className="px-2 py-1 rounded-full border text-[10.5px] font-semibold cursor-pointer"
              style={{
                borderColor: active ? 'var(--ink-btn)' : 'var(--border)',
                backgroundColor: active ? 'var(--ink-btn)' : 'transparent',
                color: active ? 'var(--ink-btn-text)' : 'var(--text-2)',
              }}
            >
              {CODE_AGENT_DISPLAY_NAMES[id] ?? id}
            </button>
          );
        })}
      </div>

      {filterNeeded && (
        <input
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder={`过滤 ${displayName} 模型`}
          className="w-full px-2.5 py-1.5 rounded-lg border text-[11px] bg-transparent"
          style={{ borderColor: 'var(--border)' }}
        />
      )}

      {error && (
        <div className="text-[11px] rounded-lg px-2 py-1.5" style={{ color: 'var(--danger)', backgroundColor: 'var(--subtle-bg)' }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="text-[11px] rounded-lg px-2 py-1.5" style={{ color: 'var(--green)', backgroundColor: 'var(--subtle-bg)' }}>
          {notice}
        </div>
      )}

      {loading ? (
        <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
          正在读取本机模型目录…
        </div>
      ) : currentModels.length === 0 ? (
        <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
          该助手暂未上报模型目录；请先打开 Code 新会话页或选择器触发一次探测。
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-semibold" style={{ color: 'var(--muted)' }}>
              可见 {visibleModels.length} / 共 {currentModels.length}
            </span>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setAllHidden(false)}
                disabled={actionsBlocked}
                className="px-2 py-1 rounded-lg border text-[10.5px] cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--border)' }}
              >
                全部显示
              </button>
              <button
                type="button"
                onClick={() => setAllHidden(true)}
                disabled={actionsBlocked}
                className="px-2 py-1 rounded-lg border text-[10.5px] cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--border)' }}
              >
                全部隐藏
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            {visibleModels.map((model, index) => {
              const favorite = current.preference.favoriteModels.includes(
                model.id
              );
              return (
                <div
                  key={model.id}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-lg border"
                  style={{
                    borderColor: 'var(--border)',
                    backgroundColor: 'var(--subtle-bg)',
                  }}
                >
                  <button
                    type="button"
                    aria-label={`收藏 ${model.name}`}
                    onClick={() => toggleFavorite(model.id)}
                    disabled={actionsBlocked}
                    className="p-0.5 cursor-pointer disabled:opacity-50"
                    style={{ color: favorite ? 'var(--orange)' : 'var(--muted)' }}
                  >
                    <Star size={12} fill={favorite ? 'currentColor' : 'none'} />
                  </button>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[10.5px] font-semibold truncate">
                      {model.name}
                    </span>
                    <span
                      className="block text-[9px] truncate"
                      style={{ color: 'var(--muted)' }}
                    >
                      {model.tag ?? model.id}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`上移 ${model.name}`}
                    disabled={actionsBlocked || index === 0}
                    onClick={() => move(model.id, -1)}
                    className="p-0.5 cursor-pointer disabled:opacity-30"
                  >
                    <ArrowUp size={12} />
                  </button>
                  <button
                    type="button"
                    aria-label={`下移 ${model.name}`}
                    disabled={actionsBlocked || index === visibleModels.length - 1}
                    onClick={() => move(model.id, 1)}
                    className="p-0.5 cursor-pointer disabled:opacity-30"
                  >
                    <ArrowDown size={12} />
                  </button>
                  <button
                    type="button"
                    aria-label={`隐藏 ${model.name}`}
                    disabled={actionsBlocked}
                    onClick={() => toggleHidden(model.id)}
                    className="p-0.5 cursor-pointer disabled:opacity-50"
                    style={{ color: 'var(--muted)' }}
                  >
                    <EyeOff size={12} />
                  </button>
                </div>
              );
            })}
          </div>

          {hiddenModels.length > 0 && (
            <div className="mt-1">
              <div
                className="text-[10px] font-semibold mb-1"
                style={{ color: 'var(--muted)' }}
              >
                已隐藏（{hiddenModels.length}）
              </div>
              <div className="flex flex-col gap-1">
                {hiddenModels.map((model) => (
                  <div
                    key={model.id}
                    className="flex items-center gap-1.5 px-2 py-1 rounded-lg border opacity-70"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <button
                      type="button"
                      aria-label={`显示 ${model.name}`}
                      disabled={actionsBlocked}
                      onClick={() => toggleHidden(model.id)}
                      className="p-0.5 cursor-pointer disabled:opacity-50"
                      style={{ color: 'var(--muted)' }}
                    >
                      <Eye size={12} />
                    </button>
                    <span className="min-w-0 flex-1 text-[10.5px] truncate">
                      {model.name}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {agentId === 'claude' && (
        <div className="flex items-center justify-between gap-2 border-t pt-2" style={{ borderColor: 'var(--border)' }}>
          <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
            Claude 的 Reasoning/Context/Fast 来自 T3 MIT 清单；可手动检查更新。
          </span>
          <button
            type="button"
            onClick={() => void refreshManifest()}
            disabled={manifestBusy}
            className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[10.5px] cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)' }}
          >
            <RefreshCw size={11} className={manifestBusy ? 'animate-spin' : ''} />
            检查更新
          </button>
        </div>
      )}
    </section>
  );
}
