/**
 * 新建群聊极简弹窗（apps/web）
 * 职责：支持勾选家庭成员与多 AI 助手创建群聊；当当前用户为普通家人或勾选了普通家人时，
 * 自动隐藏并剔除全部「仅主人可见（owner_only）」助手，前端+后端双重守住可见性隔离红线。
 */
import { Users, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  BotDto,
  ConversationDto,
  MemberProfileDto,
  UserSummary,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';
import { BotAvatar } from './BotAvatar';

interface SelectableHuman {
  id: string;
  name: string;
  role: 'owner' | 'family';
}

export interface CreateGroupModalProps {
  open: boolean;
  bots: BotDto[];
  onClose: () => void;
  onCreated: (conv: ConversationDto) => void;
}

export function CreateGroupModal({
  open,
  bots,
  onClose,
  onCreated,
}: CreateGroupModalProps) {
  const { user, api } = useAuth();
  const isOwner = user?.role === 'owner';

  const [title, setTitle] = useState('');
  const [humans, setHumans] = useState<SelectableHuman[]>([]);
  const [selectedHumanIds, setSelectedHumanIds] = useState<string[]>([]);
  const [selectedBotIds, setSelectedBotIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!open || !user) return;
    setTitle('');
    setSelectedHumanIds([]);
    setSelectedBotIds([]);
    setErrorMsg(null);

    let active = true;
    const loadHumans = async () => {
      try {
        if (isOwner) {
          const res = await api.listMembers();
          if (!active) return;
          const others = (res.items ?? [])
            .filter((m: UserSummary) => m.id !== user.id && m.status === 'active')
            .map((m: UserSummary) => ({
              id: m.id,
              name: m.displayName,
              role: m.role,
            }));
          setHumans(others);
        } else {
          const res = await api.listProfiles();
          if (!active) return;
          const others = (res.items ?? [])
            .filter((p: MemberProfileDto) => p.userId !== user.id)
            .map((p: MemberProfileDto) => ({
              id: p.userId,
              name: p.nickname || p.displayName,
              role: 'family' as const,
            }));
          setHumans(others);
        }
      } catch {
        if (active) setHumans([]);
      }
    };
    void loadHumans();
    return () => {
      active = false;
    };
  }, [open, user, isOwner, api]);

  const hasFamilyInGroup = useMemo(() => {
    if (!isOwner) return true;
    return selectedHumanIds.some((id) => {
      const h = humans.find((x) => x.id === id);
      return h?.role === 'family';
    });
  }, [isOwner, selectedHumanIds, humans]);

  // 含普通家人时彻底隐藏并禁用 owner_only 助手
  const visibleBots = useMemo(
    () =>
      bots.filter((b) => !(hasFamilyInGroup && b.visibility === 'owner_only')),
    [bots, hasFamilyInGroup]
  );

  // 若勾选了普通家人，自动将已选中的私密助手踢出勾选项
  useEffect(() => {
    if (!hasFamilyInGroup) return;
    const allowed = new Set(visibleBots.map((b) => b.id));
    setSelectedBotIds((prev) => prev.filter((id) => allowed.has(id)));
  }, [hasFamilyInGroup, visibleBots]);

  if (!open || !user) return null;

  const toggleHuman = (id: string) => {
    setSelectedHumanIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const toggleBot = (id: string) => {
    setSelectedBotIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || selectedBotIds.length === 0 || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const created = await api.createConversation({
        kind: 'group',
        title: trimmed,
        memberUserIds: selectedHumanIds,
        botIds: selectedBotIds,
      });
      onCreated(created);
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '创建群聊失败，请重试'
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="新建群聊"
    >
      <div
        className="w-full max-w-md rounded-3xl border p-5 flex flex-col gap-4 max-h-[85vh] overflow-y-auto"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
        }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 font-bold text-sm">
            <Users size={16} />
            <span>新建多助手群聊</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭新建群聊弹窗"
            className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)' }}
          >
            <X size={14} />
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

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <label className="flex flex-col gap-1.5 text-xs">
            <span className="font-semibold">群聊名称</span>
            <input
              type="text"
              required
              maxLength={80}
              placeholder="例如：一家人家庭群 / 国庆旅行参谋群"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="px-3.5 py-2 rounded-xl border text-sm outline-none"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            />
          </label>

          {humans.length > 0 && (
            <div className="flex flex-col gap-1.5 text-xs">
              <span className="font-semibold">
                邀请其他家庭成员（不勾选则创建个人专属参谋群）
              </span>
              <div className="flex flex-wrap gap-2">
                {humans.map((h) => {
                  const checked = selectedHumanIds.includes(h.id);
                  return (
                    <label
                      key={h.id}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border cursor-pointer"
                      style={{
                        backgroundColor: checked
                          ? 'var(--ink-btn)'
                          : 'var(--subtle-bg)',
                        color: checked ? 'var(--ink-btn-text)' : 'var(--text)',
                        borderColor: checked
                          ? 'var(--ink-btn)'
                          : 'var(--border)',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleHuman(h.id)}
                        className="sr-only"
                      />
                      <span>{h.name}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold">选择入群 AI 助手（至少 1 位）</span>
              {hasFamilyInGroup && isOwner && (
                <span style={{ color: 'var(--muted)' }}>
                  含家人时已自动隐藏仅主人可见助手
                </span>
              )}
            </div>
            {visibleBots.length === 0 ? (
              <p className="text-xs py-2" style={{ color: 'var(--muted)' }}>
                暂无可加入的 AI 助手，请先在设置页创建助手。
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {visibleBots.map((bot) => {
                  const checked = selectedBotIds.includes(bot.id);
                  return (
                    <label
                      key={bot.id}
                      className="flex items-center gap-2.5 px-3 py-2 rounded-2xl border cursor-pointer"
                      style={{
                        backgroundColor: checked
                          ? 'var(--active-row)'
                          : 'var(--subtle-bg)',
                        borderColor: checked
                          ? 'var(--ink-btn)'
                          : 'var(--border-soft)',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleBot(bot.id)}
                      />
                      <BotAvatar
                        avatarId={bot.avatarId}
                        color={bot.avatarColor}
                        size={24}
                        label={bot.name}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold truncate">{bot.name}</div>
                        {bot.roleDesc && (
                          <div
                            className="text-[11px] truncate"
                            style={{ color: 'var(--muted)' }}
                          >
                            {bot.roleDesc}
                          </div>
                        )}
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-full border text-xs font-semibold cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              取消
            </button>
            <button
              type="submit"
              disabled={
                submitting ||
                title.trim().length === 0 ||
                selectedBotIds.length === 0
              }
              className="px-4 py-2 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-40"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              {submitting ? '创建中...' : '创建群聊'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
