/**
 * 聚合联网搜索配置（apps/web，仅主人）
 * 职责：开关免费搜索、填写可轮询的搜索 API Key，以及中转站 Grok 的地址、Key 和模型。
 */
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  FREE_SEARCH_ENGINE_LABEL,
  SEARCH_API_KIND_LABEL,
  type FreeSearchEngine,
  type SearchApiKind,
  type SearchHit,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

interface ApiDraft {
  id?: string;
  kind: SearchApiKind;
  enabled: boolean;
  keyMasks: string[];
  cx: string;
  keysText: string;
}

const API_KINDS = Object.keys(SEARCH_API_KIND_LABEL) as SearchApiKind[];
const FREE_ENGINES = Object.keys(FREE_SEARCH_ENGINE_LABEL) as FreeSearchEngine[];

function splitKeys(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function splitModels(text: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of text.split(',')) {
    const name = part.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    models.push(name);
  }
  return models;
}

export function SearchSettingsCard() {
  const { api } = useAuth();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [trying, setTrying] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(true);
  const [freeEngines, setFreeEngines] = useState<FreeSearchEngine[]>([
    'duckduckgo',
    'sogou',
  ]);
  const [apis, setApis] = useState<ApiDraft[]>([]);
  const [newKind, setNewKind] = useState<SearchApiKind>('tavily');
  const [newKeys, setNewKeys] = useState('');
  const [newCx, setNewCx] = useState('');

  const [grokEnabled, setGrokEnabled] = useState(false);
  const [grokBaseUrl, setGrokBaseUrl] = useState('');
  const [grokKeysText, setGrokKeysText] = useState('');
  const [grokKeyMasks, setGrokKeyMasks] = useState<string[]>([]);
  const [grokModelsCsv, setGrokModelsCsv] = useState('');
  const [grokModel, setGrokModel] = useState('');

  const [tryQuery, setTryQuery] = useState('今天有什么重要新闻');
  const [tryHits, setTryHits] = useState<SearchHit[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await api.getSearchSettings();
      setEnabled(data.enabled);
      setFreeEngines(data.freeEngines ?? []);
      setApis(
        (data.apis ?? []).map((item) => ({
          id: item.id,
          kind: item.kind,
          enabled: item.enabled,
          keyMasks: item.keyMasks ?? [],
          cx: item.cx ?? '',
          keysText: '',
        }))
      );
      setGrokEnabled(Boolean(data.grok?.enabled));
      setGrokBaseUrl(data.grok?.baseUrl ?? '');
      setGrokKeyMasks(data.grok?.keyMasks ?? []);
      setGrokKeysText('');
      setGrokModelsCsv((data.grok?.models ?? []).join(', '));
      setGrokModel(data.grok?.model ?? '');
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.userMessage : '读取搜索配置失败');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleEngine = (engine: FreeSearchEngine) => {
    setFreeEngines((prev) =>
      prev.includes(engine) ? prev.filter((item) => item !== engine) : [...prev, engine]
    );
  };

  const addApi = () => {
    const keys = splitKeys(newKeys);
    if (keys.length === 0) {
      setErrorMsg('请至少填写一个 API Key，一行一个');
      return;
    }
    if (newKind === 'google_cse' && !newCx.trim()) {
      setErrorMsg('谷歌可编程搜索还要填写搜索引擎 ID（cx）');
      return;
    }
    setApis((prev) => [
      ...prev,
      {
        kind: newKind,
        enabled: true,
        keyMasks: [],
        cx: newCx.trim(),
        keysText: newKeys.trim(),
      },
    ]);
    setNewKeys('');
    setNewCx('');
    setErrorMsg(null);
  };

  const discoverGrok = async () => {
    if (!/^https?:\/\//i.test(grokBaseUrl.trim())) {
      setErrorMsg('请先填写以 http:// 或 https:// 开头的 Grok 中转地址');
      return;
    }
    const typedKey = splitKeys(grokKeysText)[0];
    setDiscovering(true);
    setErrorMsg(null);
    try {
      const result = await api.discoverSearchGrokModels({
        baseUrl: grokBaseUrl.trim(),
        ...(typedKey ? { apiKey: typedKey } : {}),
      });
      const models = result.models ?? [];
      if (models.length === 0) {
        setErrorMsg('接口没有返回模型名称');
        return;
      }
      setGrokModelsCsv(models.join(', '));
      setGrokModel((current) => current || models[0] || '');
      setSuccessMsg(`已获取 ${models.length} 个模型，可再手动增删，然后保存`);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.userMessage : '获取模型列表失败');
    } finally {
      setDiscovering(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    const models = splitModels(grokModelsCsv);
    try {
      const saved = await api.updateSearchSettings({
        enabled,
        freeEngines,
        apis: apis.map((item) => {
          const keys = splitKeys(item.keysText);
          return {
            ...(item.id ? { id: item.id } : {}),
            kind: item.kind,
            enabled: item.enabled,
            cx: item.cx,
            ...(keys.length > 0 ? { keys } : {}),
          };
        }),
        grok: {
          enabled: grokEnabled,
          baseUrl: grokBaseUrl.trim(),
          models,
          model: grokModel.trim() || models[0] || '',
          ...(splitKeys(grokKeysText).length > 0 ? { keys: splitKeys(grokKeysText) } : {}),
        },
      });
      setGrokKeyMasks(saved.grok.keyMasks ?? []);
      setGrokKeysText('');
      setApis(
        (saved.apis ?? []).map((item) => ({
          id: item.id,
          kind: item.kind,
          enabled: item.enabled,
          keyMasks: item.keyMasks ?? [],
          cx: item.cx ?? '',
          keysText: '',
        }))
      );
      setSuccessMsg('搜索配置已保存。提问类消息会先聚合搜索，再交给没有自带联网的模型。');
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.userMessage : '保存搜索配置失败');
    } finally {
      setSaving(false);
    }
  };

  const trySearch = async () => {
    if (!tryQuery.trim()) return;
    setTrying(true);
    setErrorMsg(null);
    try {
      const result = await api.trySearch(tryQuery.trim());
      setTryHits(result.items ?? []);
      if ((result.items ?? []).length === 0) {
        setErrorMsg('这次没有搜到结果。请确认免费引擎或已保存的 Key 可用');
      }
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.userMessage : '试搜失败');
    } finally {
      setTrying(false);
    }
  };

  const modelOptions = splitModels(grokModelsCsv);

  return (
    <section
      className="rounded-3xl border p-5 flex flex-col gap-4"
      style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
    >
      <div>
        <h3 className="text-sm font-bold">聚合联网搜索</h3>
        <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
          没有自带联网的模型，会先用这里的结果再回答。DuckDuckGo 和搜狗默认可用。Tavily、Brave、谷歌可编程搜索以及中转站 Grok 按需配置，多个 Key 会轮流使用。
        </p>
      </div>

      {errorMsg && (
        <div role="alert" className="rounded-xl px-3 py-2 text-xs" style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}>
          {errorMsg}
        </div>
      )}
      {successMsg && (
        <div role="status" className="rounded-xl px-3 py-2 text-xs" style={{ backgroundColor: 'var(--green-soft)', color: 'var(--green)' }}>
          {successMsg}
        </div>
      )}

      {loading ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>正在读取搜索配置...</p>
      ) : (
        <>
          <label className="inline-flex items-center gap-2 text-xs font-semibold">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            启用聚合搜索
          </label>

          <div className="flex flex-col gap-2">
            <div className="text-xs font-semibold">默认免费搜索</div>
            <div className="flex flex-wrap gap-3">
              {FREE_ENGINES.map((engine) => (
                <label key={engine} className="inline-flex items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    checked={freeEngines.includes(engine)}
                    onChange={() => toggleEngine(engine)}
                  />
                  {FREE_SEARCH_ENGINE_LABEL[engine]}
                </label>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2 pt-2 border-t" style={{ borderColor: 'var(--border-soft)' }}>
            <div className="text-xs font-semibold">可选搜索 API（有免费额度）</div>
            {apis.length === 0 && (
              <p className="text-xs" style={{ color: 'var(--muted)' }}>还没有添加。Key 留在你自己的账号里，这里只显示掩码。</p>
            )}
            {apis.map((item, index) => (
              <div key={item.id ?? `new-${index}`} className="rounded-2xl p-3 flex flex-col gap-2 text-xs" style={{ backgroundColor: 'var(--subtle-bg)' }}>
                <div className="flex items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-1.5 font-semibold">
                    <input
                      type="checkbox"
                      checked={item.enabled}
                      onChange={(e) =>
                        setApis((prev) => prev.map((row, i) => (i === index ? { ...row, enabled: e.target.checked } : row)))
                      }
                    />
                    {SEARCH_API_KIND_LABEL[item.kind]}
                  </label>
                  <button
                    type="button"
                    aria-label={`删除 ${SEARCH_API_KIND_LABEL[item.kind]}`}
                    onClick={() => setApis((prev) => prev.filter((_, i) => i !== index))}
                    className="p-1.5 rounded-lg cursor-pointer"
                    style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
                {item.keyMasks.length > 0 && (
                  <div style={{ color: 'var(--muted)' }}>已保存 {item.keyMasks.length} 个 Key：{item.keyMasks.join('、')}</div>
                )}
                {item.kind === 'google_cse' && (
                  <input
                    type="text"
                    value={item.cx}
                    placeholder="搜索引擎 ID（cx）"
                    onChange={(e) =>
                      setApis((prev) => prev.map((row, i) => (i === index ? { ...row, cx: e.target.value } : row)))
                    }
                    className="px-3 py-2 rounded-xl border text-xs"
                    style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
                  />
                )}
                <textarea
                  rows={2}
                  value={item.keysText}
                  placeholder="替换 Key 时一行一个。留空则继续用已保存的 Key"
                  onChange={(e) =>
                    setApis((prev) => prev.map((row, i) => (i === index ? { ...row, keysText: e.target.value } : row)))
                  }
                  className="px-3 py-2 rounded-xl border text-xs"
                  style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
                />
              </div>
            ))}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <select
                aria-label="搜索 API 类型"
                value={newKind}
                onChange={(e) => setNewKind(e.target.value as SearchApiKind)}
                className="px-3 py-2 rounded-xl border text-xs"
                style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
              >
                {API_KINDS.map((kind) => (
                  <option key={kind} value={kind}>{SEARCH_API_KIND_LABEL[kind]}</option>
                ))}
              </select>
              {newKind === 'google_cse' && (
                <input
                  type="text"
                  value={newCx}
                  placeholder="谷歌搜索引擎 ID（cx）"
                  onChange={(e) => setNewCx(e.target.value)}
                  className="px-3 py-2 rounded-xl border text-xs"
                  style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
                />
              )}
              <textarea
                rows={2}
                value={newKeys}
                placeholder="API Key，一行一个，保存后轮流使用"
                onChange={(e) => setNewKeys(e.target.value)}
                className="px-3 py-2 rounded-xl border text-xs md:col-span-2"
                style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
              />
              <button
                type="button"
                onClick={addApi}
                className="inline-flex items-center justify-center gap-1 px-3 py-2 rounded-full text-xs font-semibold border cursor-pointer md:col-span-2"
                style={{ borderColor: 'var(--border)', backgroundColor: 'var(--subtle-bg)' }}
              >
                <Plus size={13} />
                加入这个 API
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-2 pt-2 border-t" style={{ borderColor: 'var(--border-soft)' }}>
            <div className="text-xs font-semibold">中转站 Grok 联网搜索</div>
            <label className="inline-flex items-center gap-2 text-xs">
              <input type="checkbox" checked={grokEnabled} onChange={(e) => setGrokEnabled(e.target.checked)} />
              使用 Grok 自带的联网搜索
            </label>
            <input
              type="url"
              value={grokBaseUrl}
              placeholder="中转地址，例如 https://api.example.com/v1"
              onChange={(e) => setGrokBaseUrl(e.target.value)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
            />
            {grokKeyMasks.length > 0 && (
              <p className="text-xs" style={{ color: 'var(--muted)' }}>已保存 {grokKeyMasks.length} 个 Key：{grokKeyMasks.join('、')}</p>
            )}
            <textarea
              rows={2}
              value={grokKeysText}
              placeholder="中转站 API Key，一行一个。留空则继续用已保存的 Key"
              onChange={(e) => setGrokKeysText(e.target.value)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
            />
            <div className="flex items-stretch gap-2">
              <input
                type="text"
                value={grokModelsCsv}
                placeholder="模型列表，逗号分隔，可手动增删"
                onChange={(e) => setGrokModelsCsv(e.target.value)}
                className="flex-1 min-w-0 px-3 py-2 rounded-xl border text-xs"
                style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
              />
              <button
                type="button"
                aria-label="获取 Grok 模型列表"
                disabled={discovering}
                onClick={() => void discoverGrok()}
                className="shrink-0 inline-flex items-center gap-1 px-3 py-2 rounded-xl border text-xs font-semibold cursor-pointer disabled:opacity-60"
                style={{ backgroundColor: 'var(--subtle-bg)', borderColor: 'var(--border)' }}
              >
                <RefreshCw size={13} className={discovering ? 'animate-spin' : undefined} />
                {discovering ? '获取中' : '获取模型'}
              </button>
            </div>
            <select
              aria-label="用来搜索的 Grok 模型"
              value={grokModel}
              onChange={(e) => setGrokModel(e.target.value)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
            >
              <option value="">选择用来搜索的模型</option>
              {modelOptions.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
              {grokModel && !modelOptions.includes(grokModel) && (
                <option value={grokModel}>{grokModel}</option>
              )}
            </select>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={() => void save()}
            className="px-4 py-2 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-60"
            style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
          >
            {saving ? '保存中...' : '保存搜索配置'}
          </button>

          <div className="flex flex-col gap-2 pt-2 border-t" style={{ borderColor: 'var(--border-soft)' }}>
            <div className="text-xs font-semibold">试搜（使用已保存的配置）</div>
            <div className="flex gap-2">
              <input
                type="text"
                value={tryQuery}
                onChange={(e) => setTryQuery(e.target.value)}
                className="flex-1 min-w-0 px-3 py-2 rounded-xl border text-xs"
                style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
              />
              <button
                type="button"
                disabled={trying}
                onClick={() => void trySearch()}
                className="shrink-0 px-3 py-2 rounded-full text-xs font-semibold border cursor-pointer disabled:opacity-60"
                style={{ borderColor: 'var(--border)' }}
              >
                {trying ? '搜索中' : '试搜'}
              </button>
            </div>
            {tryHits.length > 0 && (
              <ol className="flex flex-col gap-1.5 text-xs">
                {tryHits.map((hit) => (
                  <li key={hit.url}>
                    <span style={{ color: 'var(--muted)' }}>[{hit.source}] </span>
                    {hit.title}
                  </li>
                ))}
              </ol>
            )}
          </div>
        </>
      )}
    </section>
  );
}
