/**
 * O9 / S12：MCP 白名单与审计设置卡片（仅主人）。
 * 左/上为工作区策略，切换「全部 / 仅白名单」并勾选服务；下方为脱敏审计列表与筛选。
 */
import { RefreshCw, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AuthorizedProjectDto,
  CodeMcpAuditDto,
  CodeMcpPolicyMode,
  CodeMcpServerDto,
} from '@nbot/shared';
import { ApiClientError } from '../lib/api';
import { useAuth } from '../context/AuthContext';

type Tab = 'policy' | 'audit';

export function McpSettingsCard() {
  const { api } = useAuth();
  const [tab, setTab] = useState<Tab>('policy');
  const [projects, setProjects] = useState<AuthorizedProjectDto[]>([]);
  const [projectId, setProjectId] = useState('');
  const [mode, setMode] = useState<CodeMcpPolicyMode>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [servers, setServers] = useState<CodeMcpServerDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [auditItems, setAuditItems] = useState<CodeMcpAuditDto[]>([]);
  const [auditStatus, setAuditStatus] = useState('');
  const [auditServer, setAuditServer] = useState('');
  const [auditCursor, setAuditCursor] = useState<string | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  const loadServers = useCallback(async () => {
    const result = await api.listCodeMcpServers();
    setServers(result?.items ?? []);
    return result?.items ?? [];
  }, [api]);

  const loadPolicy = useCallback(
    async (id: string) => {
      const policy = await api.getCodeMcpPolicy(id);
      setMode(policy.mode);
      setSelected(new Set(policy.servers));
    },
    [api]
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setError(null);
      try {
        const status = await api.getCodeStatus();
        if (cancelled) return;
        setProjects(status.projects ?? []);
        const first = status.projects?.[0]?.id ?? '';
        setProjectId((current) => current || first);
        await loadServers();
        if (first) await loadPolicy(first);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof ApiClientError
              ? err.userMessage
              : '读取 MCP 设置失败，请稍后重试'
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, loadPolicy, loadServers]);

  const onProjectChange = async (id: string) => {
    setProjectId(id);
    setError(null);
    setMessage(null);
    try {
      await loadPolicy(id);
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.userMessage : '读取工作区策略失败'
      );
    }
  };

  const save = async () => {
    if (!projectId) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const policy = await api.updateCodeMcpPolicy(projectId, {
        mode,
        servers: mode === 'allowlist' ? Array.from(selected) : [],
      });
      setMode(policy.mode);
      setSelected(new Set(policy.servers));
      setMessage('已保存；对新建会话生效，运行中的会话不静默切换。');
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.userMessage : '保存 MCP 策略失败'
      );
    } finally {
      setSaving(false);
    }
  };

  const loadAudit = async (cursor: string | null = null, append = false) => {
    setAuditLoading(true);
    setAuditError(null);
    try {
      const result = await api.listCodeMcpAudit({
        server: auditServer || undefined,
        status: auditStatus || undefined,
        cursor,
        limit: 50,
      });
      setAuditItems((prev) =>
        append ? [...prev, ...(result.items ?? [])] : result.items ?? []
      );
      setAuditCursor(result.nextCursor ?? null);
    } catch (err) {
      setAuditError(
        err instanceof ApiClientError ? err.userMessage : '读取 MCP 审计失败'
      );
    } finally {
      setAuditLoading(false);
    }
  };

  useEffect(() => {
    if (tab === 'audit' && auditItems.length === 0 && !auditLoading) {
      void loadAudit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const serverOptions = useMemo(
    () => Array.from(new Set(servers.map((server) => server.name))),
    [servers]
  );

  return (
    <section
      className="rounded-3xl border p-5 flex flex-col gap-4"
      style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-sm font-bold flex items-center gap-1.5">
            <ShieldCheck size={15} />
            MCP 安全
          </h3>
          <p className="text-xs mt-1" style={{ color: 'var(--muted)' }}>
            按工作区限制 Codex 可加载的 MCP 服务；所有 MCP 调用留脱敏审计。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setTab('policy')}
            className="px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
            style={{
              backgroundColor: tab === 'policy' ? 'var(--ink-btn)' : 'transparent',
              color: tab === 'policy' ? 'var(--ink-btn-text)' : 'var(--text-2)',
              borderColor: 'var(--border)',
            }}
          >
            白名单
          </button>
          <button
            type="button"
            onClick={() => setTab('audit')}
            className="px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
            style={{
              backgroundColor: tab === 'audit' ? 'var(--ink-btn)' : 'transparent',
              color: tab === 'audit' ? 'var(--ink-btn-text)' : 'var(--text-2)',
              borderColor: 'var(--border)',
            }}
          >
            MCP 审计
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl px-3 py-2 text-xs" style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}>
          {error}
        </div>
      )}
      {message && (
        <div className="rounded-xl px-3 py-2 text-xs" style={{ backgroundColor: 'var(--green-soft)', color: 'var(--green)' }}>
          {message}
        </div>
      )}

      {tab === 'policy' ? (
        <>
          <div className="flex items-center gap-2 flex-wrap">
            <label className="text-xs font-semibold" htmlFor="mcp-project">工作区</label>
            <select
              id="mcp-project"
              aria-label="选择 MCP 工作区"
              value={projectId}
              onChange={(event) => void onProjectChange(event.target.value)}
              className="px-2.5 py-1.5 rounded-full border text-xs"
              style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>{project.name}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void loadServers().catch(() => undefined)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
            >
              <RefreshCw size={11} />
              刷新服务
            </button>
          </div>

          <div className="flex items-center gap-4 text-xs">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="radio"
                name="mcp-mode"
                checked={mode === 'all'}
                onChange={() => setMode('all')}
              />
              全部 MCP 服务
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="radio"
                name="mcp-mode"
                checked={mode === 'allowlist'}
                onChange={() => setMode('allowlist')}
              />
              仅白名单
            </label>
          </div>

          {loading ? (
            <div className="text-xs" style={{ color: 'var(--muted)' }}>正在读取…</div>
          ) : servers.length === 0 ? (
            <div className="rounded-xl px-3 py-2 text-xs" style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}>
              当前电脑尚未探测到 MCP 服务；请先在 Worker 侧确认 Codex 已配置 MCP。
            </div>
          ) : (
            <div className="grid grid-cols-1 min-[700px]:grid-cols-2 gap-1.5">
              {servers.map((server) => (
                <label
                  key={server.name}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl border text-xs cursor-pointer"
                  style={{ borderColor: 'var(--border-soft)' }}
                >
                  <input
                    type="checkbox"
                    aria-label={`允许 MCP ${server.name}`}
                    checked={mode === 'all' || selected.has(server.name)}
                    disabled={mode === 'all'}
                    onChange={(event) => {
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (event.target.checked) next.add(server.name);
                        else next.delete(server.name);
                        return next;
                      });
                    }}
                  />
                  <span className="truncate">{server.name}</span>
                  <span className="ml-auto shrink-0 text-[10px]" style={{ color: 'var(--muted)' }}>
                    {server.toolCount} 工具
                  </span>
                </label>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
              保存后只影响新建 Codex 会话；不会自动中断运行中的会话。
            </span>
            <button
              type="button"
              onClick={() => void save()}
              disabled={saving || !projectId}
              className="px-3 py-1.5 rounded-full text-xs font-bold cursor-pointer disabled:opacity-40"
              style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
            >
              {saving ? '保存中…' : '保存策略'}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2 flex-wrap">
            <select
              aria-label="筛选 MCP 服务"
              value={auditServer}
              onChange={(event) => setAuditServer(event.target.value)}
              className="px-2.5 py-1.5 rounded-full border text-xs"
              style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
            >
              <option value="">全部服务</option>
              {serverOptions.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
            <select
              aria-label="筛选 MCP 状态"
              value={auditStatus}
              onChange={(event) => setAuditStatus(event.target.value)}
              className="px-2.5 py-1.5 rounded-full border text-xs"
              style={{ backgroundColor: 'var(--canvas-bg)', borderColor: 'var(--border)' }}
            >
              <option value="">全部状态</option>
              <option value="completed">完成</option>
              <option value="failed">失败</option>
              <option value="cancelled">取消</option>
            </select>
            <button
              type="button"
              onClick={() => void loadAudit()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
            >
              <RefreshCw size={11} />
              查询
            </button>
          </div>

          {auditError && (
            <div role="alert" className="rounded-xl px-3 py-2 text-xs" style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}>
              {auditError}
            </div>
          )}
          {auditItems.length === 0 ? (
            <div className="rounded-xl px-3 py-2 text-xs" style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}>
              {auditLoading ? '正在读取…' : '还没有 MCP 调用审计。'}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5 max-h-[420px] overflow-y-auto">
              {auditItems.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border px-2.5 py-2 text-[11px] flex flex-col gap-1"
                  style={{ borderColor: 'var(--border-soft)' }}
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <b className="truncate">{item.serverName}</b>
                    <span className="truncate">{item.toolName}</span>
                    <span
                      className="px-1.5 py-0.5 rounded-full text-[9.5px] font-bold"
                      style={{
                        backgroundColor: item.status === 'failed' ? 'var(--red-soft)' : 'var(--subtle-bg)',
                        color: item.status === 'failed' ? 'var(--red)' : 'var(--text-2)',
                      }}
                    >
                      {item.status}
                    </span>
                    <span className="ml-auto shrink-0" style={{ color: 'var(--muted)' }}>
                      {new Date(item.createdAt).toLocaleString('zh-CN')}
                    </span>
                  </div>
                  <div className="truncate" style={{ color: 'var(--muted)' }}>
                    会话：{item.sessionTitle} · 风险：{item.risk}
                    {item.durationMs !== null ? ` · ${item.durationMs}ms` : ''}
                  </div>
                  {item.argumentsPreview && (
                    <div className="truncate" title={item.argumentsPreview}>
                      参数：{item.argumentsPreview}
                    </div>
                  )}
                  {item.resultPreview && (
                    <div className="truncate" title={item.resultPreview}>
                      结果：{item.resultPreview}
                    </div>
                  )}
                </div>
              ))}
              {auditCursor && (
                <button
                  type="button"
                  onClick={() => void loadAudit(auditCursor, true)}
                  disabled={auditLoading}
                  className="self-center px-3 py-1 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
                >
                  {auditLoading ? '加载中…' : '加载更多'}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
