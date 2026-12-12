/**
 * B1-4：Chat MCP 服务器管理卡片（apps/web）
 * 主人可新增/编辑/探测/启停/删除；令牌只显示掩码；默认只使用只读工具。
 */
import { Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ChatMcpServerDto,
  ChatMcpServerUpsert,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

const EMPTY: ChatMcpServerUpsert = {
  name: '',
  url: '',
  token: '',
  clearToken: false,
  enabled: true,
  ownerOnly: true,
  allowedTools: [],
  allowPrivateNetwork: false,
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiClientError ? error.userMessage : fallback;
}

export function ChatMcpServerCard() {
  const { api } = useAuth();
  const [items, setItems] = useState<ChatMcpServerDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | 'new' | null>(null);
  const [form, setForm] = useState<ChatMcpServerUpsert>(EMPTY);
  const [allowedToolsText, setAllowedToolsText] = useState('');
  const [saving, setSaving] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems((await api.listChatMcpServers()).items ?? []);
    } catch (err) {
      setError(errorMessage(err, '读取 MCP 服务器失败'));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const readOnlyCount = useMemo(
    () =>
      items
        .filter((item) => item.enabled)
        .reduce(
          (total, item) =>
            total + item.tools.filter((tool) => tool.readOnly).length,
          0
        ),
    [items]
  );

  const startNew = () => {
    setEditingId('new');
    setForm(EMPTY);
    setAllowedToolsText('');
    setMessage(null);
  };

  const startEdit = (server: ChatMcpServerDto) => {
    setEditingId(server.id);
    setForm({
      name: server.name,
      url: server.url,
      token: '',
      clearToken: false,
      enabled: server.enabled,
      ownerOnly: server.ownerOnly,
      allowedTools: server.allowedTools,
      allowPrivateNetwork: server.allowPrivateNetwork,
    });
    setAllowedToolsText(server.allowedTools.join(', '));
    setMessage(null);
  };

  const save = async () => {
    const name = form.name.trim();
    const url = form.url.trim();
    if (!name || !url || saving) return;
    const allowedTools = Array.from(
      new Set(
        allowedToolsText
          .split(/[,，\n]/)
          .map((item) => item.trim())
          .filter(Boolean)
      )
    ).slice(0, 100);
    const body: ChatMcpServerUpsert = {
      ...form,
      name,
      url,
      token: form.token?.trim() ? form.token.trim() : undefined,
      allowedTools,
    };
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      if (editingId === 'new') {
        await api.createChatMcpServer(body);
      } else if (editingId) {
        await api.updateChatMcpServer(editingId, body);
      }
      setEditingId(null);
      setForm(EMPTY);
      setAllowedToolsText('');
      await load();
    } catch (err) {
      setError(errorMessage(err, '保存 MCP 服务器失败'));
    } finally {
      setSaving(false);
    }
  };

  const probe = async (server: ChatMcpServerDto) => {
    if (probingId) return;
    setProbingId(server.id);
    setError(null);
    setMessage(null);
    try {
      const updated = await api.probeChatMcpServer(server.id);
      setItems((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
      if (updated.lastProbeStatus === 'ok') {
        const readOnly = updated.tools.filter((tool) => tool.readOnly).length;
        setMessage(
          `探测成功：${updated.tools.length} 个工具，其中 ${readOnly} 个只读`
        );
      } else {
        setError(
          `探测失败：${updated.lastProbeError ?? '请检查地址、令牌与网络'}`
        );
      }
    } catch (err) {
      setError(errorMessage(err, '探测 MCP 服务器失败'));
    } finally {
      setProbingId(null);
    }
  };

  const toggle = async (server: ChatMcpServerDto) => {
    try {
      const updated = await api.updateChatMcpServer(server.id, {
        enabled: !server.enabled,
      });
      setItems((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
    } catch (err) {
      setError(errorMessage(err, '切换 MCP 服务器状态失败'));
    }
  };

  const remove = async (server: ChatMcpServerDto) => {
    if (!window.confirm(`删除 MCP 服务器「${server.name}」？`)) return;
    try {
      await api.deleteChatMcpServer(server.id);
      await load();
    } catch (err) {
      setError(errorMessage(err, '删除 MCP 服务器失败'));
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          仅主人可用。令牌加密保存、只显示掩码；默认只把声明为只读的工具交给
          Chat，关闭后下一轮立即失效。
          {readOnlyCount > 0 ? ` 当前共 ${readOnlyCount} 个只读工具。` : ''}
        </p>
        <button
          type="button"
          onClick={startNew}
          className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold cursor-pointer"
          style={{
            backgroundColor: 'var(--ink-btn)',
            color: 'var(--ink-btn-text)',
          }}
        >
          <Plus size={12} /> 添加服务器
        </button>
      </div>

      {error && (
        <p role="alert" className="text-xs" style={{ color: 'var(--red)' }}>
          {error}
        </p>
      )}
      {message && (
        <p className="text-xs" style={{ color: 'var(--green)' }}>
          {message}
        </p>
      )}

      {loading ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          正在读取…
        </p>
      ) : items.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          还没有 Chat MCP 服务器。点「添加服务器」登记一个远程
          Streamable HTTP 服务。
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {items.map((server) => {
            const readOnly = server.tools.filter(
              (tool) => tool.readOnly
            ).length;
            return (
              <div
                key={server.id}
                className="rounded-2xl border px-3 py-2.5"
                style={{ borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <ShieldCheck size={13} style={{ color: 'var(--link-blue)' }} />
                  <span className="text-xs font-semibold truncate">
                    {server.name}
                  </span>
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded-full"
                    style={{
                      backgroundColor: server.enabled
                        ? 'var(--green-soft, #dcfce7)'
                        : 'var(--subtle-bg)',
                      color: server.enabled
                        ? 'var(--green)'
                        : 'var(--muted)',
                    }}
                  >
                    {server.enabled ? '已启用' : '已停用'}
                  </span>
                  <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
                    {server.ownerOnly ? '仅主人' : '家人可见'}
                  </span>
                  {server.allowPrivateNetwork && (
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded-full"
                      style={{
                        backgroundColor: 'var(--amber-soft, #fef3c7)',
                        color: 'var(--amber, #b45309)',
                      }}
                    >
                      允许内网
                    </span>
                  )}
                  <span className="ml-auto flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={`探测 MCP 服务器 ${server.name}`}
                      disabled={probingId !== null}
                      onClick={() => void probe(server)}
                      className="inline-flex items-center gap-1 text-[10px] font-semibold cursor-pointer disabled:opacity-40"
                      style={{ color: 'var(--link-blue)' }}
                    >
                      <RefreshCw
                        size={11}
                        className={probingId === server.id ? 'animate-spin' : ''}
                      />
                      探测
                    </button>
                    <button
                      type="button"
                      onClick={() => void toggle(server)}
                      className="text-[10px] font-semibold cursor-pointer"
                      style={{ color: 'var(--link-blue)' }}
                    >
                      {server.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => startEdit(server)}
                      className="text-[10px] font-semibold cursor-pointer"
                      style={{ color: 'var(--link-blue)' }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      aria-label={`删除 MCP 服务器 ${server.name}`}
                      onClick={() => void remove(server)}
                      className="cursor-pointer"
                      style={{ color: 'var(--red)' }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </span>
                </div>

                <p
                  className="text-[11px] mt-1 truncate"
                  title={server.url}
                  style={{ color: 'var(--text-2)' }}
                >
                  {server.url}
                </p>
                <div
                  className="flex items-center gap-3 flex-wrap text-[10.5px] mt-1"
                  style={{ color: 'var(--muted)' }}
                >
                  <span>
                    令牌：{server.tokenMask ? server.tokenMask : '未设置'}
                  </span>
                  <span>
                    探测：
                    {server.lastProbeStatus === 'ok'
                      ? '成功'
                      : server.lastProbeStatus === 'error'
                        ? '失败'
                        : '未探测'}
                  </span>
                  <span>
                    工具：{server.tools.length} 个（只读 {readOnly}）
                  </span>
                  {server.allowedTools.length > 0 && (
                    <span>白名单 {server.allowedTools.length} 个</span>
                  )}
                </div>
                {server.lastProbeError && (
                  <p
                    className="text-[10.5px] mt-1"
                    style={{ color: 'var(--red)' }}
                  >
                    {server.lastProbeError}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {editingId && (
        <div
          className="rounded-2xl border p-3 flex flex-col gap-2"
          style={{ borderColor: 'var(--border)' }}
        >
          <input
            value={form.name}
            maxLength={80}
            placeholder="服务器名称，例如「笔记检索」"
            aria-label="MCP 服务器名称"
            onChange={(event) =>
              setForm((prev) => ({ ...prev, name: event.target.value }))
            }
            className="px-2.5 py-1.5 rounded-lg border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          />
          <input
            value={form.url}
            maxLength={2048}
            placeholder="https://mcp.example.com/mcp"
            aria-label="MCP 服务器地址"
            onChange={(event) =>
              setForm((prev) => ({ ...prev, url: event.target.value }))
            }
            className="px-2.5 py-1.5 rounded-lg border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          />
          <input
            value={form.token ?? ''}
            maxLength={4096}
            type="password"
            placeholder={
              editingId === 'new'
                ? '令牌（可选）'
                : '留空保持原令牌；如需更换请输入新令牌'
            }
            aria-label="MCP 服务器令牌"
            onChange={(event) =>
              setForm((prev) => ({ ...prev, token: event.target.value }))
            }
            className="px-2.5 py-1.5 rounded-lg border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          />
          <input
            value={allowedToolsText}
            placeholder="工具白名单（逗号分隔；留空=全部只读工具）"
            aria-label="MCP 工具白名单"
            onChange={(event) => setAllowedToolsText(event.target.value)}
            className="px-2.5 py-1.5 rounded-lg border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          />
          <div className="flex items-center gap-4 flex-wrap text-[11px]">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={form.enabled ?? true}
                onChange={(event) =>
                  setForm((prev) => ({
                    ...prev,
                    enabled: event.target.checked,
                  }))
                }
              />
              启用
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={form.ownerOnly ?? true}
                onChange={(event) =>
                  setForm((prev) => ({
                    ...prev,
                    ownerOnly: event.target.checked,
                  }))
                }
              />
              仅主人可用
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={form.allowPrivateNetwork ?? false}
                onChange={(event) =>
                  setForm((prev) => ({
                    ...prev,
                    allowPrivateNetwork: event.target.checked,
                  }))
                }
              />
              允许内网地址
            </label>
            {editingId !== 'new' && (
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.clearToken ?? false}
                  onChange={(event) =>
                    setForm((prev) => ({
                      ...prev,
                      clearToken: event.target.checked,
                    }))
                  }
                />
                清除已保存令牌
              </label>
            )}
          </div>
          {form.allowPrivateNetwork && (
            <p className="text-[10.5px]" style={{ color: 'var(--amber, #b45309)' }}>
              允许内网会让云端 Hub 访问其所在网络的地址；只在你确认该地址可信时打开。
            </p>
          )}
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => {
                setEditingId(null);
                setForm(EMPTY);
                setAllowedToolsText('');
              }}
              className="px-2.5 py-1 rounded-lg border text-[11px] font-semibold cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={saving || !form.name.trim() || !form.url.trim()}
              onClick={() => void save()}
              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-40"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
