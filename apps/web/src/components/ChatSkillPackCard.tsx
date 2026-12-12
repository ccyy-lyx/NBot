/**
 * B1-4：Chat 技能包管理（apps/web）
 * 主人可新增/编辑/启停/删除文本技能包；家人只读启用且非 owner_only 的包。
 */
import { Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { ChatSkillPackDto, ChatSkillPackUpsert } from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

const EMPTY: ChatSkillPackUpsert = {
  name: '',
  description: '',
  content: '',
  enabled: true,
  ownerOnly: true,
};

export function ChatSkillPackCard() {
  const { api, user } = useAuth();
  const isOwner = user?.role === 'owner';
  const [items, setItems] = useState<ChatSkillPackDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | 'new' | null>(null);
  const [form, setForm] = useState<ChatSkillPackUpsert>(EMPTY);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems((await api.listChatSkillPacks()).items ?? []);
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.userMessage : '读取技能包失败'
      );
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const startNew = () => {
    setEditingId('new');
    setForm(EMPTY);
  };

  const startEdit = (pack: ChatSkillPackDto) => {
    setEditingId(pack.id);
    setForm({
      name: pack.name,
      description: pack.description,
      content: pack.content,
      enabled: pack.enabled,
      ownerOnly: pack.ownerOnly,
    });
  };

  const save = async () => {
    if (!form.name.trim() || !form.content.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (editingId === 'new') {
        await api.createChatSkillPack(form);
      } else if (editingId) {
        await api.updateChatSkillPack(editingId, form);
      }
      setEditingId(null);
      setForm(EMPTY);
      await load();
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.userMessage : '保存技能包失败'
      );
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (pack: ChatSkillPackDto) => {
    try {
      await api.updateChatSkillPack(pack.id, {
        name: pack.name,
        description: pack.description,
        content: pack.content,
        enabled: !pack.enabled,
        ownerOnly: pack.ownerOnly,
      });
      await load();
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.userMessage : '切换状态失败'
      );
    }
  };

  const remove = async (pack: ChatSkillPackDto) => {
    if (!window.confirm(`删除技能包「${pack.name}」？`)) return;
    try {
      await api.deleteChatSkillPack(pack.id);
      await load();
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.userMessage : '删除技能包失败'
      );
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          技能包是可审阅的文本指令包，启用后会注入 Chat 系统提示；不是可执行插件。
        </p>
        {isOwner && (
          <button
            type="button"
            onClick={startNew}
            className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold cursor-pointer"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            <Plus size={12} /> 新建
          </button>
        )}
      </div>

      {error && (
        <p className="text-xs" style={{ color: 'var(--red)' }}>
          {error}
        </p>
      )}
      {loading ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          正在读取…
        </p>
      ) : items.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          还没有技能包。{isOwner ? '点「新建」添加，例如「家庭菜谱规范」。' : ''}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {items.map((pack) => (
            <div
              key={pack.id}
              className="rounded-2xl border px-3 py-2.5"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold truncate">
                  {pack.name}
                </span>
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded-full"
                  style={{
                    backgroundColor: pack.enabled
                      ? 'var(--green-soft, #dcfce7)'
                      : 'var(--subtle-bg)',
                    color: pack.enabled ? 'var(--green)' : 'var(--muted)',
                  }}
                >
                  {pack.enabled ? '已启用' : '已停用'}
                </span>
                {pack.ownerOnly && (
                  <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
                    仅主人
                  </span>
                )}
                {isOwner && (
                  <span className="ml-auto flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void toggle(pack)}
                      className="text-[10px] font-semibold cursor-pointer"
                      style={{ color: 'var(--link-blue)' }}
                    >
                      {pack.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => startEdit(pack)}
                      className="text-[10px] font-semibold cursor-pointer"
                      style={{ color: 'var(--link-blue)' }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      aria-label={`删除技能包 ${pack.name}`}
                      onClick={() => void remove(pack)}
                      className="cursor-pointer"
                      style={{ color: 'var(--red)' }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </span>
                )}
              </div>
              {pack.description && (
                <p className="text-[11px] mt-1" style={{ color: 'var(--muted)' }}>
                  {pack.description}
                </p>
              )}
              <p
                className="text-[11px] mt-1 line-clamp-2 whitespace-pre-wrap"
                style={{ color: 'var(--text-2)' }}
              >
                {pack.content}
              </p>
            </div>
          ))}
        </div>
      )}

      {isOwner && editingId && (
        <div
          className="rounded-2xl border p-3 flex flex-col gap-2"
          style={{ borderColor: 'var(--border)' }}
        >
          <input
            value={form.name}
            maxLength={80}
            placeholder="技能包名称"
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
            value={form.description}
            maxLength={240}
            placeholder="一句话说明（可选）"
            onChange={(event) =>
              setForm((prev) => ({
                ...prev,
                description: event.target.value,
              }))
            }
            className="px-2.5 py-1.5 rounded-lg border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          />
          <textarea
            value={form.content}
            rows={6}
            maxLength={20000}
            placeholder="技能内容：指令、领域知识、输出格式等"
            onChange={(event) =>
              setForm((prev) => ({ ...prev, content: event.target.value }))
            }
            className="px-2.5 py-1.5 rounded-lg border text-xs leading-relaxed resize-y"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          />
          <div className="flex items-center gap-4 text-[11px]">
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
            <span className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setEditingId(null);
                  setForm(EMPTY);
                }}
                className="px-2.5 py-1 rounded-lg border text-[11px] font-semibold cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={saving || !form.name.trim() || !form.content.trim()}
                onClick={() => void save()}
                className="px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
