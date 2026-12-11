/**
 * 多助手人设、模型绑定与可见性隔离管理白卡片（apps/web，仅主人挂载）
 * 职责：支持创建、编辑、删除自定义 AI 助手，可选绑定专属模型服务商/模型名，并一键切换「对家人开放 / 仅主人可见」。
 */
import { Eye, EyeOff, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  BOT_AVATAR_IDS,
  isGptImageModel,
  type BotAvatarId,
  type BotDto,
  type BotVisibility,
  type ProviderSummary,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';
import { BotAvatar, resolveBotAvatarId } from './BotAvatar';

export interface BotManageCardProps {
  onBotsChanged?: () => void;
}

export function BotManageCard({ onBotsChanged }: BotManageCardProps) {
  const { api } = useAuth();
  const [bots, setBots] = useState<BotDto[]>([]);
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [roleDesc, setRoleDesc] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [avatarId, setAvatarId] = useState<BotAvatarId>('bot_01');
  const [visibility, setVisibility] = useState<BotVisibility>('family_shared');
  const [boundProviderId, setBoundProviderId] = useState('');
  const [boundModelName, setBoundModelName] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [bRes, pRes] = await Promise.all([
        api.listBots(),
        api.listProviders(),
      ]);
      setBots(Array.isArray(bRes?.items) ? bRes.items : []);
      setProviders(Array.isArray(pRes?.items) ? pRes.items : []);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '读取助手列表失败'
      );
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setRoleDesc('');
    setSystemPrompt('');
    setAvatarId('bot_01');
    setVisibility('family_shared');
    setBoundProviderId('');
    setBoundModelName('');
  };

  const startEdit = (bot: BotDto) => {
    setEditingId(bot.id);
    setName(bot.name);
    setRoleDesc(bot.roleDesc);
    setSystemPrompt(bot.systemPrompt);
    setAvatarId(bot.avatarId ?? resolveBotAvatarId(bot.name));
    setVisibility(bot.visibility);
    setBoundProviderId(bot.providerId ?? '');
    setBoundModelName(bot.modelName ?? '');
    setErrorMsg(null);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const payload = {
      name: name.trim(),
      roleDesc: roleDesc.trim(),
      avatarColor: 'teal' as const,
      avatarId,
      systemPrompt: systemPrompt.trim(),
      visibility,
      providerId: boundProviderId || null,
      modelName: boundModelName.trim() || null,
      capabilities: {},
    };

    try {
      if (editingId) {
        const updated = await api.updateBot(editingId, payload);
        setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
      } else {
        const created = await api.createBot(payload);
        setBots((prev) => [...prev, created]);
      }
      resetForm();
      onBotsChanged?.();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '保存助手失败'
      );
    }
  };

  const handleToggleVisibility = async (bot: BotDto) => {
    const next: BotVisibility =
      bot.visibility === 'family_shared' ? 'owner_only' : 'family_shared';
    try {
      const updated = await api.updateBot(bot.id, { visibility: next });
      setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
      onBotsChanged?.();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '更新可见范围失败'
      );
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteBot(id);
      if (editingId === id) resetForm();
      setBots((prev) => prev.filter((b) => b.id !== id));
      onBotsChanged?.();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '删除助手失败'
      );
    }
  };

  return (
    <section
      className="rounded-3xl border p-5 flex flex-col gap-4"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
      }}
    >
      <div>
        <h3 className="text-sm font-bold">自定义 AI 助手与可见范围</h3>
        <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
          设为「仅主人可见」的助手将立即从家人端隐藏且禁止加入含家人的群聊
        </p>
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

      {loading ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          正在读取助手...
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {bots.map((bot) => (
            <div
              key={bot.id}
              className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-2xl"
              style={{ backgroundColor: 'var(--subtle-bg)' }}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <BotAvatar
                  avatarId={bot.avatarId}
                  color={bot.avatarColor}
                  size={30}
                  label={bot.name}
                />
                <div className="min-w-0">
                  <div className="text-xs font-semibold truncate">{bot.name}</div>
                  <div
                    className="text-[11px] truncate"
                    style={{ color: 'var(--muted)' }}
                  >
                    {bot.visibility === 'family_shared'
                      ? '对家人开放'
                      : '仅主人可见'}
                    {bot.modelName ? ` · 模型 ${bot.modelName}` : ''}
                    {bot.roleDesc ? ` · ${bot.roleDesc}` : ''}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  aria-label={`编辑助手 ${bot.name}`}
                  onClick={() => startEdit(bot)}
                  className="p-1.5 rounded-lg cursor-pointer"
                  style={{ backgroundColor: 'var(--card-bg)' }}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleVisibility(bot)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] border cursor-pointer"
                  style={{
                    backgroundColor: 'var(--card-bg)',
                    borderColor: 'var(--border)',
                  }}
                >
                  {bot.visibility === 'family_shared' ? (
                    <>
                      <EyeOff size={12} />
                      <span>改为仅主人可见</span>
                    </>
                  ) : (
                    <>
                      <Eye size={12} />
                      <span>改为对家人开放</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`删除助手 ${bot.name}`}
                  onClick={() => void handleDelete(bot.id)}
                  className="p-1.5 rounded-lg cursor-pointer"
                  style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <form
        onSubmit={handleSave}
        className="flex flex-col gap-2.5 pt-2 border-t"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          <input
            type="text"
            required
            placeholder="助手名称（如：家庭生活助理）"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <input
            type="text"
            placeholder="一句话分工描述（可选）"
            value={roleDesc}
            onChange={(e) => setRoleDesc(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
        </div>
        <textarea
          rows={2}
          required
          placeholder="填写助手人设与回复要求（System Prompt）"
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          className="px-3 py-2 rounded-xl border text-xs"
          style={{
            backgroundColor: 'var(--canvas-bg)',
            borderColor: 'var(--border)',
          }}
        />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          <select
            aria-label="绑定模型服务商"
            value={boundProviderId}
            onChange={(e) => setBoundProviderId(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <option value="">跟随默认对话主力模型</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            list="bot-model-suggestions"
            placeholder="专属模型名（留空跟随默认）"
            value={boundModelName}
            onChange={(e) => setBoundModelName(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <datalist id="bot-model-suggestions">
            {(providers.find((p) => p.id === boundProviderId)?.models ?? []).map(
              (modelName) => (
                <option key={modelName} value={modelName} />
              )
            )}
          </datalist>
        </div>
        {isGptImageModel(boundModelName) && (
          <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
            这个助手会专门用来生图：你发的文字会画成图片。它不能识别图片，发图时会提醒你。
          </p>
        )}
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className="text-[11px] font-semibold"
              style={{ color: 'var(--muted)' }}
            >
              助手头像（30 款内置 3D 机器人）
            </span>
            <select
              aria-label="助手可见范围"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as BotVisibility)}
              className="px-3 py-1.5 rounded-xl border text-xs"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            >
              <option value="family_shared">对家人开放</option>
              <option value="owner_only">仅主人可见</option>
            </select>
          </div>

          <div
            role="radiogroup"
            aria-label="选择助手头像"
            className="grid grid-cols-6 sm:grid-cols-10 gap-1.5"
          >
            {BOT_AVATAR_IDS.map((id) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={avatarId === id}
                aria-label={`助手头像 ${id}`}
                onClick={() => setAvatarId(id)}
                className="p-0.5 rounded-2xl border-2 cursor-pointer"
                style={{
                  borderColor:
                    avatarId === id ? 'var(--text)' : 'transparent',
                }}
              >
                <BotAvatar avatarId={id} size={36} label={`助手头像 ${id}`} />
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="submit"
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold cursor-pointer"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            <Plus size={14} />
            <span>{editingId ? '保存助手修改' : '创建 AI 助手'}</span>
          </button>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-full text-xs border cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              <X size={13} />
              <span>取消</span>
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
