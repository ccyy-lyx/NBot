/**
 * 模型服务商与分层路由脱敏配置白卡片（apps/web，仅主人挂载）
 * 职责：服务商卡片网格、搜索分组、新增/编辑（API Key 留空严格保持原密文不变）、
 * 模型管理弹窗入口、删除及按用途分层指派模型。
 */
import { Plus, RefreshCw, Search, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  effectiveModelCapability,
  type ModelCaps,
  type ModelPurpose,
  type ModelRouteDto,
  type ProviderKind,
  type ProviderSummary,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';
import { ProviderCard } from './providers/ProviderCard';
import { ModelManagerModal } from './providers/ModelManagerModal';
import { providerModelStats } from './providers/providerStats';

const PURPOSE_LABELS: Record<ModelPurpose, string> = {
  chat_default: '日常对话主力模型',
  memory_extract: '后台记忆提炼（推荐免费/低价）',
  asr_voice: '免费语音转文字（硅基流动）',
};

/** 地址和密钥停止输入后，再自动拉取模型列表 */
const AUTO_DISCOVER_DELAY_MS = 600;
/** 新建时密钥太短不自动请求，避免每敲一个字符就打到上游 */
const AUTO_DISCOVER_MIN_KEY_LEN = 8;

function splitModelsCsv(value: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of value.split(',')) {
    const name = part.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    models.push(name);
  }
  return models;
}

function uniqueModels(names: string[]): string[] {
  return splitModelsCsv(names.join(','));
}

type ProviderGroup = 'all' | 'chat' | 'voice';
type StatusFilter = 'all' | 'enabled' | 'disabled';

export function ProviderSettingsCard() {
  const { api } = useAuth();
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [routes, setRoutes] = useState<ModelRouteDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // 卡片搜索、分组与状态筛选
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState<ProviderGroup>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [managerId, setManagerId] = useState<string | null>(null);
  const [discoverBusyId, setDiscoverBusyId] = useState<string | null>(null);

  // 新增/编辑共用表单（严禁回填明文 API Key）
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ProviderKind>('openai_compat');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [modelsCsv, setModelsCsv] = useState('');
  /** 最近一次拉取到的完整模型名。取消勾选只是不保存，名字仍留在这里供重新勾选 */
  const [catalogModels, setCatalogModels] = useState<string[]>([]);
  const [modelCaps, setModelCaps] = useState<ModelCaps>({});
  const [discovering, setDiscovering] = useState(false);
  const [probingModel, setProbingModel] = useState<string | null>(null);
  const discoverSeq = useRef(0);
  const modelsCsvRef = useRef('');
  const autoSignatureRef = useRef('');
  modelsCsvRef.current = modelsCsv;

  // 分层路由指派表单
  const [routePurpose, setRoutePurpose] = useState<ModelPurpose>('chat_default');
  const [routeProviderId, setRouteProviderId] = useState('');
  const [routeModelName, setRouteModelName] = useState('');

  // 稳定加载回调：不依赖 routeProviderId，避免切换下拉框触发重刷闪烁
  const load = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [pRes, rRes] = await Promise.all([
        api.listProviders(),
        api.listModelRoutes(),
      ]);
      const items = Array.isArray(pRes?.items) ? pRes.items : [];
      const routeItems = Array.isArray(rRes?.items) ? rRes.items : [];
      setProviders(items);
      setRoutes(routeItems);
      setRouteProviderId((prev) =>
        prev && items.some((i) => i.id === prev) ? prev : items[0]?.id ?? ''
      );
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '读取模型配置失败'
      );
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const resetForm = useCallback(() => {
    discoverSeq.current += 1;
    autoSignatureRef.current = '';
    setDiscovering(false);
    setEditorOpen(false);
    setEditingId(null);
    setName('');
    setKind('openai_compat');
    setBaseUrl('');
    setApiKeyInput('');
    setModelsCsv('');
    setCatalogModels([]);
    setModelCaps({});
    setProbingModel(null);
  }, []);

  const startCreate = () => {
    resetForm();
    setEditorOpen(true);
    setErrorMsg(null);
    setSuccessMsg(null);
  };

  const startEdit = (p: ProviderSummary) => {
    discoverSeq.current += 1;
    autoSignatureRef.current = '';
    setDiscovering(false);
    setEditorOpen(true);
    setEditingId(p.id);
    setName(p.name);
    setKind(p.kind);
    setBaseUrl(p.baseUrl);
    // 密钥输入框永远留空，不回显任何明文
    setApiKeyInput('');
    setModelsCsv(p.models.join(', '));
    setCatalogModels(p.models);
    setModelCaps(p.modelCaps ?? {});
    setProbingModel(null);
    setErrorMsg(null);
    setSuccessMsg(null);
  };

  const applyProviderUpdate = useCallback((updated: ProviderSummary) => {
    setProviders((prev) =>
      prev.map((provider) => (provider.id === updated.id ? updated : provider))
    );
  }, []);

  const runDiscover = useCallback(
    async (source: 'auto' | 'manual') => {
      const trimmedUrl = baseUrl.trim();
      const trimmedKey = apiKeyInput.trim();
      const signature = `${kind}|${trimmedUrl}|${trimmedKey}|${editingId ?? ''}`;

      if (!/^https?:\/\//i.test(trimmedUrl)) {
        if (source === 'manual') {
          setErrorMsg('请先填写以 http:// 或 https:// 开头的接口地址');
        }
        return;
      }
      if (!trimmedKey && !editingId) {
        if (source === 'manual') {
          setErrorMsg('请先填写 API Key，再获取模型列表');
        }
        return;
      }
      if (
        source === 'auto' &&
        !editingId &&
        trimmedKey.length < AUTO_DISCOVER_MIN_KEY_LEN
      ) {
        return;
      }
      if (source === 'auto' && modelsCsvRef.current.trim()) {
        return;
      }
      if (source === 'auto' && autoSignatureRef.current === signature) {
        return;
      }

      autoSignatureRef.current = signature;
      const seq = ++discoverSeq.current;
      setDiscovering(true);
      setErrorMsg(null);
      setSuccessMsg(null);
      try {
        const result = await api.discoverProviderModels({
          kind,
          baseUrl: trimmedUrl,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          ...(editingId ? { providerId: editingId } : {}),
        });
        if (seq !== discoverSeq.current) return;
        if (source === 'auto' && modelsCsvRef.current.trim()) return;
        const models = Array.isArray(result?.models) ? result.models : [];
        if (models.length === 0) {
          setErrorMsg('接口没有返回模型名称');
          return;
        }
        setCatalogModels((prev) => uniqueModels([...prev, ...models]));
        setModelsCsv(models.join(', '));
        if (result.modelCaps) {
          setModelCaps((prev) =>
            editingId
              ? { ...prev, ...result.modelCaps }
              : prev
          );
        }
        setSuccessMsg(
          result.truncated
            ? `已获取前 ${models.length} 个模型（列表过长已截断）。取消勾选的不会保存`
            : `已获取 ${models.length} 个模型。取消勾选的不会保存`
        );
      } catch (err) {
        if (seq !== discoverSeq.current) return;
        setErrorMsg(
          err instanceof ApiClientError ? err.userMessage : '获取模型列表失败'
        );
      } finally {
        if (seq === discoverSeq.current) {
          setDiscovering(false);
        }
      }
    },
    [api, baseUrl, apiKeyInput, editingId, kind]
  );

  useEffect(() => {
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKeyInput.trim();
    if (!/^https?:\/\//i.test(trimmedUrl)) return;
    if (!trimmedKey && !editingId) return;
    if (!editingId && trimmedKey.length < AUTO_DISCOVER_MIN_KEY_LEN) return;
    if (modelsCsvRef.current.trim()) return;
    const signature = `${kind}|${trimmedUrl}|${trimmedKey}|${editingId ?? ''}`;
    if (autoSignatureRef.current === signature) return;
    const timer = window.setTimeout(() => {
      void runDiscover('auto');
    }, AUTO_DISCOVER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [baseUrl, apiKeyInput, editingId, kind, runDiscover]);

  const handleSaveProvider = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
    const parsedModels = splitModelsCsv(modelsCsv);

    try {
      if (editingId) {
        const payload = {
          name: name.trim(),
          kind,
          baseUrl: baseUrl.trim(),
          models: parsedModels,
          modelCaps,
          ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        };
        const updated = await api.updateProvider(editingId, payload);
        applyProviderUpdate(updated);
        resetForm();
        setSuccessMsg(`已更新模型源「${updated.name}」`);
      } else {
        const created = await api.createProvider({
          name: name.trim(),
          kind,
          baseUrl: baseUrl.trim(),
          apiKey: apiKeyInput.trim(),
          models: parsedModels,
          modelCaps,
          familyModels: [],
          enabled: true,
        });
        setProviders((prev) => [...prev, created]);
        setRouteProviderId((prev) => prev || created.id);
        resetForm();
        setSuccessMsg(`已安全加密保存模型源「${created.name}」`);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '保存模型源失败'
      );
    }
  };

  const handleDeleteProvider = async (id: string) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await api.deleteProvider(id);
      if (editingId === id) {
        resetForm();
      }
      if (managerId === id) setManagerId(null);
      setProviders((prev) => {
        const remaining = prev.filter((p) => p.id !== id);
        setRouteProviderId((cur) =>
          cur === id ? remaining[0]?.id ?? '' : cur
        );
        return remaining;
      });
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '删除模型源失败'
      );
    }
  };

  const toggleProviderEnabled = async (provider: ProviderSummary) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const updated = await api.updateProvider(provider.id, {
        enabled: !provider.enabled,
      });
      applyProviderUpdate(updated);
      setSuccessMsg(
        updated.enabled
          ? `已启用模型源「${updated.name}」`
          : `已停用模型源「${updated.name}」`
      );
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '切换服务商状态失败'
      );
    }
  };

  /** 卡片/弹窗里的「重新拉取模型」：保留原有勾选，只补新模型与元数据 */
  const discoverForProvider = async (provider: ProviderSummary) => {
    if (discoverBusyId) return;
    setDiscoverBusyId(provider.id);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const result = await api.discoverProviderModels({
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        providerId: provider.id,
      });
      const discovered = Array.isArray(result.models) ? result.models : [];
      if (discovered.length === 0) {
        setErrorMsg('接口没有返回模型名称');
        return;
      }
      const mergedModels = uniqueModels([...provider.models, ...discovered]);
      const mergedCaps = { ...provider.modelCaps, ...(result.modelCaps ?? {}) };
      const updated = await api.updateProvider(provider.id, {
        models: mergedModels,
        modelCaps: mergedCaps,
      });
      applyProviderUpdate(updated);
      setSuccessMsg(
        `已同步 ${discovered.length} 个模型，原有勾选保持不变`
      );
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '同步模型列表失败'
      );
    } finally {
      setDiscoverBusyId(null);
    }
  };

  const handleSaveRoute = async (e: FormEvent) => {
    e.preventDefault();
    if (!routeProviderId || !routeModelName.trim()) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const saved = await api.upsertModelRoute({
        purpose: routePurpose,
        providerId: routeProviderId,
        modelName: routeModelName.trim(),
        extraParams: {},
      });
      setRoutes((prev) => [
        ...prev.filter((r) => r.purpose !== saved.purpose),
        saved,
      ]);
      setSuccessMsg(`已更新「${PURPOSE_LABELS[saved.purpose]}」路由`);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '保存路由失败'
      );
    }
  };

  const selectedModels = splitModelsCsv(modelsCsv);
  const draftModels = uniqueModels([...catalogModels, ...selectedModels]);

  const toggleModel = (model: string) => {
    const selected = new Set(selectedModels);
    if (selected.has(model)) selected.delete(model);
    else selected.add(model);
    const next = draftModels.filter((name) => selected.has(name));
    setModelsCsv(next.join(', '));
  };

  const runProbe = async (
    model: string,
    probe: 'vision' | 'tool' = 'vision'
  ) => {
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKeyInput.trim();
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      setErrorMsg('请先填写以 http:// 或 https:// 开头的接口地址');
      return;
    }
    if (!trimmedKey && !editingId) {
      setErrorMsg('请先填写 API Key，再测试模型');
      return;
    }
    setProbingModel(model);
    setErrorMsg(null);
    try {
      const result = await api.probeProviderModel({
        kind,
        baseUrl: trimmedUrl,
        model,
        probe,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        ...(editingId ? { providerId: editingId } : {}),
      });
      setModelCaps((prev) => ({ ...prev, [result.model]: result.capability }));
      const failed = result.results.some((item) => item.status === 'error');
      if (failed) {
        setErrorMsg(
          result.results.find((item) => item.userMessage)?.userMessage ??
            '测试没有完成，已保留上次结果'
        );
      } else {
        setSuccessMsg(
          probe === 'tool'
            ? result.capability.toolCall === 'yes'
              ? `「${result.model}」支持工具调用。`
              : `「${result.model}」不支持工具调用或未返回合法 tool_calls。`
            : result.capability.imageGen
              ? `「${result.model}」是 GPT 生图模型。把它绑到助手上，助手会按文字画图，不能识别图片。`
              : result.capability.vision === 'yes'
                ? `「${result.model}」可以识别图片。`
                : `「${result.model}」不能识别图片。聊天时如果把图片发给它，会提醒你。`
        );
      }
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '测试模型失败'
      );
    } finally {
      setProbingModel(null);
    }
  };

  const editingDraftModels =
    editingId && editingId === routeProviderId ? splitModelsCsv(modelsCsv) : [];
  const savedRouteModels =
    providers.find((p) => p.id === routeProviderId)?.models ?? [];
  const routeModelSuggestions =
    editingDraftModels.length > 0 ? editingDraftModels : savedRouteModels;

  const normalizedSearch = search.trim().toLowerCase();
  const visibleProviders = providers
    .filter((provider) => {
      if (group === 'chat' && provider.kind === 'siliconflow_asr') return false;
      if (group === 'voice' && provider.kind !== 'siliconflow_asr') return false;
      if (statusFilter === 'enabled' && !provider.enabled) return false;
      if (statusFilter === 'disabled' && provider.enabled) return false;
      if (!normalizedSearch) return true;
      return (
        provider.name.toLowerCase().includes(normalizedSearch) ||
        provider.baseUrl.toLowerCase().includes(normalizedSearch) ||
        provider.models.some((model) =>
          model.toLowerCase().includes(normalizedSearch)
        )
      );
    })
    .sort((a, b) => Number(b.enabled) - Number(a.enabled));

  const managerProvider =
    providers.find((provider) => provider.id === managerId) ?? null;
  const totalUntested = providers.reduce(
    (sum, provider) =>
      sum + (provider.kind === 'siliconflow_asr' ? 0 : providerModelStats(provider).untested),
    0
  );

  return (
    <section
      className="rounded-3xl border p-5 flex flex-col gap-4"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div>
          <h3 className="text-sm font-bold">大模型服务商与免费语音路由</h3>
          <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
            所有 API Key 经 AES-256-GCM 加密存库，界面始终脱敏显示，编辑留空不覆盖原密钥
          </p>
        </div>
        <button
          type="button"
          onClick={startCreate}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-semibold cursor-pointer"
          style={{
            backgroundColor: 'var(--ink-btn)',
            color: 'var(--ink-btn-text)',
          }}
        >
          <Plus size={13} />
          <span>添加服务商</span>
        </button>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {errorMsg}
        </div>
      )}
      {successMsg && (
        <div
          role="status"
          className="rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--green-soft)', color: 'var(--green)' }}
        >
          {successMsg}
        </div>
      )}

      {providers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative flex-1 min-w-[160px]">
            <Search
              size={13}
              className="absolute left-2.5 top-1/2 -translate-y-1/2"
              style={{ color: 'var(--muted)' }}
            />
            <input
              type="search"
              aria-label="搜索服务商"
              placeholder="搜索服务商、地址或模型"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="w-full pl-7 pr-2.5 py-1.5 rounded-xl border text-xs"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            />
          </div>
          <select
            aria-label="服务商分组"
            value={group}
            onChange={(event) => setGroup(event.target.value as ProviderGroup)}
            className="px-2 py-1.5 rounded-xl border text-[11px]"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <option value="all">全部服务商</option>
            <option value="chat">对话模型</option>
            <option value="voice">语音转写</option>
          </select>
          <select
            aria-label="服务商状态"
            value={statusFilter}
            onChange={(event) =>
              setStatusFilter(event.target.value as StatusFilter)
            }
            className="px-2 py-1.5 rounded-xl border text-[11px]"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <option value="all">全部状态</option>
            <option value="enabled">已启用</option>
            <option value="disabled">已停用</option>
          </select>
        </div>
      )}

      {providers.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
          <span style={{ color: 'var(--muted)' }}>
            共 {providers.length} 个服务商 · 当前显示 {visibleProviders.length} 个
          </span>
          <span
            style={{
              color: totalUntested > 0 ? 'var(--orange, #c2761b)' : 'var(--green)',
            }}
          >
            {totalUntested > 0
              ? `还有 ${totalUntested} 个模型待测试`
              : '所有模型能力已测试'}
          </span>
        </div>
      )}

      {loading ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          正在读取模型配置...
        </p>
      ) : providers.length === 0 ? (
        <div
          className="rounded-2xl border border-dashed px-4 py-8 flex flex-col items-center gap-2 text-center"
          style={{ borderColor: 'var(--border)' }}
        >
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            还没有服务商。添加第一个服务商后，这里会显示模型数、家人可用范围和待测试数量。
          </p>
          <button
            type="button"
            onClick={startCreate}
            className="px-3 py-1.5 rounded-full text-[11px] font-semibold cursor-pointer"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            添加第一个服务商
          </button>
        </div>
      ) : visibleProviders.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          没有符合条件的服务商。换个关键词或把筛选切回「全部」再试。
        </p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {visibleProviders.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              busy={discoverBusyId === provider.id}
              onOpenModels={() => setManagerId(provider.id)}
              onEdit={() => startEdit(provider)}
              onToggleEnabled={() => void toggleProviderEnabled(provider)}
              onDiscover={() => void discoverForProvider(provider)}
              onDelete={() => void handleDeleteProvider(provider.id)}
            />
          ))}
        </div>
      )}

      <ModelManagerModal
        open={Boolean(managerProvider)}
        provider={managerProvider}
        discoverBusy={Boolean(
          managerProvider && discoverBusyId === managerProvider.id
        )}
        onClose={() => setManagerId(null)}
        onProviderUpdated={applyProviderUpdate}
        onDiscover={(provider) => void discoverForProvider(provider)}
        onNotify={(kind, message) => {
          if (kind === 'error') {
            setErrorMsg(message);
            setSuccessMsg(null);
          } else {
            setSuccessMsg(message);
            setErrorMsg(null);
          }
        }}
      />

      {/* 新增 / 编辑模型服务商表单 */}
      {editorOpen && (
        <form
          onSubmit={handleSaveProvider}
          className="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-3 border-t"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="md:col-span-2 flex items-center justify-between gap-2">
            <div className="text-xs font-semibold">
              {editingId ? '编辑模型服务商' : '添加模型服务商'}
            </div>
            <button
              type="button"
              onClick={resetForm}
              className="inline-flex items-center gap-1 text-[11px] cursor-pointer"
              style={{ color: 'var(--muted)' }}
            >
              <X size={12} />
              <span>收起</span>
            </button>
          </div>
          <input
            type="text"
            required
            placeholder="服务商名称（如：硅基流动）"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <select
            aria-label="服务商协议类型"
            value={kind}
            onChange={(e) => setKind(e.target.value as ProviderKind)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <option value="openai_compat">OpenAI 兼容接口</option>
            <option value="siliconflow_asr">硅基流动语音转文字</option>
            <option value="anthropic_compat">Anthropic 兼容接口</option>
          </select>
          <input
            type="url"
            required
            placeholder="接口地址（如 https://api.siliconflow.cn/v1）"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <input
            type="password"
            required={!editingId}
            placeholder={
              editingId
                ? '新 API Key（留空则保持原密钥不变）'
                : '输入 API Key（保存后加密隐藏）'
            }
            value={apiKeyInput}
            onChange={(e) => setApiKeyInput(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <div className="md:col-span-2 flex flex-col gap-1.5">
            <div className="flex items-stretch gap-2">
              <input
                type="text"
                placeholder="可用模型列表（逗号分隔，可选）"
                value={modelsCsv}
                onChange={(e) => setModelsCsv(e.target.value)}
                spellCheck={false}
                autoComplete="off"
                className="flex-1 min-w-0 px-3 py-2 rounded-xl border text-xs"
                style={{
                  backgroundColor: 'var(--canvas-bg)',
                  borderColor: 'var(--border)',
                }}
              />
              <button
                type="button"
                aria-label="获取模型列表"
                disabled={discovering}
                onClick={() => void runDiscover('manual')}
                className="shrink-0 inline-flex items-center gap-1 px-3 py-2 rounded-xl border text-xs font-semibold cursor-pointer disabled:cursor-wait disabled:opacity-60"
                style={{
                  backgroundColor: 'var(--subtle-bg)',
                  borderColor: 'var(--border)',
                }}
              >
                <RefreshCw
                  size={13}
                  className={discovering ? 'animate-spin' : undefined}
                />
                <span>{discovering ? '正在获取...' : '获取模型列表'}</span>
              </button>
            </div>
            <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
              获取后默认全选。取消勾选的模型不会保存。点「识图」或「工具」可先测试能力。
            </p>
            {draftModels.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div
                  className="flex items-center gap-2 text-[11px]"
                  style={{ color: 'var(--muted)' }}
                >
                  <span>
                    已选 {selectedModels.length} / {draftModels.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => setModelsCsv(draftModels.join(', '))}
                    className="cursor-pointer underline"
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    onClick={() => setModelsCsv('')}
                    className="cursor-pointer underline"
                  >
                    全不选
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {draftModels.map((model) => {
                    const cap = effectiveModelCapability(model, modelCaps);
                    const badge = cap.imageGen
                      ? '生图'
                      : cap.vision === 'yes'
                        ? '能看图'
                        : cap.vision === 'no'
                          ? '不能看图'
                          : '待测识图';
                    const checked = selectedModels.includes(model);
                    return (
                      <span
                        key={model}
                        className="inline-flex items-center gap-1 max-w-full px-2 py-1 rounded-full border text-[11px]"
                        title={`视觉：${cap.vision}；工具调用：${cap.toolCall}；上下文：${
                          cap.contextWindow
                            ? `${Math.round(cap.contextWindow / 1000)}K`
                            : '未知'
                        }；最大输出：${cap.maxOutputTokens ?? '未知'}`}
                        style={{
                          backgroundColor: checked
                            ? 'var(--subtle-bg)'
                            : 'transparent',
                          borderColor: 'var(--border)',
                          opacity: checked ? 1 : 0.55,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          aria-label={`使用模型 ${model}`}
                          onChange={() => toggleModel(model)}
                        />
                        <button
                          type="button"
                          disabled={probingModel === model}
                          onClick={() => void runProbe(model, 'vision')}
                          className="inline-flex items-center gap-1 min-w-0 cursor-pointer disabled:opacity-60"
                        >
                          <span className="truncate">{model}</span>
                          <span style={{ color: 'var(--muted)' }}>
                            {probingModel === model ? '测试中' : badge}
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-label={`测试工具调用 ${model}`}
                          disabled={probingModel === model}
                          onClick={() => void runProbe(model, 'tool')}
                          title="测试工具调用（function calling）"
                          className="px-1 rounded cursor-pointer disabled:opacity-60"
                          style={{ color: 'var(--muted)' }}
                        >
                          工具
                        </button>
                      </span>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 md:col-span-2">
            <button
              type="submit"
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold cursor-pointer"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              <Plus size={14} />
              <span>{editingId ? '保存修改' : '保存模型服务商'}</span>
            </button>
            <button
              type="button"
              onClick={resetForm}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-full text-xs border cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              <X size={13} />
              <span>取消</span>
            </button>
          </div>
        </form>
      )}

      {/* 按用途分层指派模型 */}
      {providers.length > 0 && (
        <form
          onSubmit={handleSaveRoute}
          className="pt-3 border-t flex flex-col gap-2"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="text-xs font-semibold">分层模型指派</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <select
              aria-label="路由用途"
              value={routePurpose}
              onChange={(e) => setRoutePurpose(e.target.value as ModelPurpose)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            >
              {(Object.keys(PURPOSE_LABELS) as ModelPurpose[]).map((p) => (
                <option key={p} value={p}>
                  {PURPOSE_LABELS[p]}
                </option>
              ))}
            </select>
            <select
              aria-label="指定服务商"
              value={routeProviderId}
              onChange={(e) => setRouteProviderId(e.target.value)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <input
              type="text"
              required
              list="route-model-suggestions"
              placeholder="模型名（如 FunAudioLLM/SenseVoiceSmall）"
              value={routeModelName}
              onChange={(e) => setRouteModelName(e.target.value)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            />
            <datalist id="route-model-suggestions">
              {routeModelSuggestions.map((modelName, index) => (
                <option key={`${modelName}-${index}`} value={modelName} />
              ))}
            </datalist>
          </div>
          <button
            type="submit"
            className="self-start px-4 py-1.5 rounded-full text-xs font-semibold border cursor-pointer"
            style={{
              backgroundColor: 'var(--subtle-bg)',
              borderColor: 'var(--border)',
            }}
          >
            更新分层指派
          </button>

          {routes.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {routes.map((r) => (
                <span
                  key={r.purpose}
                  className="text-[11px] px-2.5 py-1 rounded-full"
                  style={{
                    backgroundColor: 'var(--subtle-bg)',
                    color: 'var(--text-2)',
                  }}
                >
                  {PURPOSE_LABELS[r.purpose]}：{r.modelName}
                </span>
              ))}
            </div>
          )}
        </form>
      )}
    </section>
  );
}
