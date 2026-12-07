/**
 * 三层长期记忆分权管理白卡片（apps/web）
 * 职责：遵循 D-03 分权边界——主人可按「层级 / 成员 / 助手」筛选并纠偏全部三层记忆；
 * 家人界面严禁渲染「助手专属」标签页、成员筛选器或他人私密记忆条目；内置请求序号防筛选竞态与提交防双击锁。
 */
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  BotDto,
  MemoryDto,
  MemoryTier,
  UserSummary,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

const TIER_LABEL: Record<MemoryTier, string> = {
  private: '个人私密',
  shared: '家庭共享',
  bot: '助手专属',
};

export function MemoryManagerCard() {
  const { user, api, subscribeWs } = useAuth();
  const isOwner = user?.role === 'owner';

  const [items, setItems] = useState<MemoryDto[]>([]);
  const [members, setMembers] = useState<UserSummary[]>([]);
  const [bots, setBots] = useState<BotDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [tierFilter, setTierFilter] = useState<'all' | MemoryTier>('all');
  const [ownerFilter, setOwnerFilter] = useState<'all' | string>('all');
  const [botFilter, setBotFilter] = useState<'all' | string>('all');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [formTier, setFormTier] = useState<MemoryTier>('shared');
  const [formOwnerUserId, setFormOwnerUserId] = useState<string>(user?.id ?? '');
  const [formBotId, setFormBotId] = useState<string>('');
  const [formContent, setFormContent] = useState('');

  // 递增请求序号与卸载标记：丢弃晚到的旧筛选结果，防止快速切标签时列表错乱覆盖
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadMemories = useCallback(async () => {
    if (!user) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.listMemories({
        tier: tierFilter === 'all' ? undefined : tierFilter,
        ownerUserId:
          isOwner && ownerFilter !== 'all' ? ownerFilter : undefined,
        botId: isOwner && botFilter !== 'all' ? botFilter : undefined,
      });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setItems(Array.isArray(res?.items) ? res.items : []);
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '读取记忆失败'
      );
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [api, user, isOwner, tierFilter, ownerFilter, botFilter]);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories]);

  useEffect(() => {
    if (!isOwner) return;
    let active = true;
    Promise.all([api.listMembers(), api.listBots()])
      .then(([mRes, bRes]) => {
        if (!active) return;
        const mList = Array.isArray(mRes?.items) ? mRes.items : [];
        const bList = Array.isArray(bRes?.items) ? bRes.items : [];
        setMembers(mList);
        setBots(bList);
        if (bList[0]) {
          setFormBotId((prev) => prev || bList[0].id);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api, isOwner]);

  useEffect(() => {
    return subscribeWs((event) => {
      if (event.type === 'memory.updated' || event.type === 'memory.extracted') {
        void loadMemories();
      }
    });
  }, [subscribeWs, loadMemories]);

  const resetForm = () => {
    setEditingId(null);
    setFormTier('shared');
    setFormOwnerUserId(user?.id ?? '');
    setFormContent('');
  };

  const startEdit = (mem: MemoryDto) => {
    setEditingId(mem.id);
    setFormTier(mem.tier);
    setFormOwnerUserId(mem.ownerUserId ?? user?.id ?? '');
    setFormBotId(mem.botId ?? bots[0]?.id ?? '');
    setFormContent(mem.content);
    setErrorMsg(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = formContent.trim();
    if (!trimmed || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const payload = {
        tier: formTier,
        ownerUserId:
          formTier === 'private'
            ? isOwner
              ? formOwnerUserId || user?.id || null
              : user?.id || null
            : null,
        botId: formTier === 'bot' && isOwner ? formBotId || null : null,
        content: trimmed,
      };
      if (editingId) {
        await api.updateMemory(editingId, payload);
      } else {
        await api.createMemory(payload);
      }
      resetForm();
      // 按当前筛选条件刷新列表，避免跨层级条目混入当前筛选视图
      await loadMemories();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '保存记忆失败'
      );
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await api.deleteMemory(id);
      if (editingId === id) resetForm();
      setItems((prev) => prev.filter((m) => m.id !== id));
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '删除记忆失败'
      );
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const allowedFilterTiers: Array<'all' | MemoryTier> = isOwner
    ? ['all', 'private', 'shared', 'bot']
    : ['all', 'private', 'shared'];

  return (
    <section
      className="rounded-3xl border p-5 flex flex-col gap-4"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
      }}
    >
      <div>
        <h3 className="text-sm font-bold">
          {isOwner ? '三层长期记忆全局管理' : '我的个人私密与家庭共享记忆'}
        </h3>
        <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
          {isOwner
            ? 'AI 对话层严格隐私隔离；主人可在后台查看并纠偏全部三层记忆，修改实时生效'
            : '你的个人私密记忆绝不会在家庭群或他人对话中泄露，可随时新增、修改或删除'}
        </p>
      </div>

      {/* 分权筛选栏 */}
      <div className="flex flex-wrap items-center gap-2">
        {allowedFilterTiers.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTierFilter(t)}
            className="px-3 py-1 rounded-full text-xs font-semibold border cursor-pointer"
            style={{
              backgroundColor:
                tierFilter === t ? 'var(--ink-btn)' : 'var(--subtle-bg)',
              color: tierFilter === t ? 'var(--ink-btn-text)' : 'var(--text)',
              borderColor:
                tierFilter === t ? 'var(--ink-btn)' : 'var(--border)',
            }}
          >
            {t === 'all' ? '全部' : TIER_LABEL[t]}
          </button>
        ))}

        {isOwner && members.length > 0 && (
          <select
            aria-label="按成员筛选记忆"
            value={ownerFilter}
            onChange={(e) => setOwnerFilter(e.target.value)}
            className="px-2.5 py-1 rounded-full border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <option value="all">全部成员</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
              </option>
            ))}
          </select>
        )}

        {isOwner && bots.length > 0 && (
          <select
            aria-label="按助手筛选记忆"
            value={botFilter}
            onChange={(e) => setBotFilter(e.target.value)}
            className="px-2.5 py-1 rounded-full border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <option value="all">全部助手</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        )}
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
          正在读取长期记忆...
        </p>
      ) : items.length === 0 ? (
        <p
          className="text-xs px-3.5 py-4 rounded-2xl"
          style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}
        >
          暂无长期记忆。与助手对话后会自动静默提炼并显示轻提示，你也可以在下方手动添加。
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {items.map((mem) => (
            <div
              key={mem.id}
              className="flex items-start justify-between gap-3 px-3.5 py-2.5 rounded-2xl text-xs"
              style={{ backgroundColor: 'var(--subtle-bg)' }}
            >
              <div className="min-w-0 flex flex-col gap-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span
                    className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      color: 'var(--text-2)',
                    }}
                  >
                    {TIER_LABEL[mem.tier]}
                  </span>
                  {mem.tier === 'private' && mem.ownerName && (
                    <span style={{ color: 'var(--muted)' }}>
                      归属：{mem.ownerName}
                    </span>
                  )}
                  {mem.tier === 'bot' && mem.botName && (
                    <span style={{ color: 'var(--muted)' }}>
                      助手：{mem.botName}
                    </span>
                  )}
                </div>
                <p className="text-xs leading-relaxed break-words">
                  {mem.content}
                </p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={submitting}
                  aria-label="编辑记忆"
                  onClick={() => startEdit(mem)}
                  className="p-1.5 rounded-lg cursor-pointer disabled:opacity-40"
                  style={{ backgroundColor: 'var(--card-bg)' }}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  aria-label="删除记忆"
                  onClick={() => void handleDelete(mem.id)}
                  className="p-1.5 rounded-lg cursor-pointer disabled:opacity-40"
                  style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 手动新增 / 编辑记忆表单 */}
      <form
        onSubmit={handleSubmit}
        className="flex flex-col gap-2 pt-2 border-t"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="选择记忆层级"
            value={formTier}
            onChange={(e) => setFormTier(e.target.value as MemoryTier)}
            className="px-3 py-1.5 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <option value="shared">家庭共享</option>
            <option value="private">个人私密</option>
            {isOwner && <option value="bot">助手专属</option>}
          </select>

          {isOwner && formTier === 'private' && members.length > 0 && (
            <select
              aria-label="选择归属成员"
              value={formOwnerUserId}
              onChange={(e) => setFormOwnerUserId(e.target.value)}
              className="px-3 py-1.5 rounded-xl border text-xs"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            >
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </select>
          )}

          {isOwner && formTier === 'bot' && bots.length > 0 && (
            <select
              aria-label="选择归属助手"
              value={formBotId}
              onChange={(e) => setFormBotId(e.target.value)}
              className="px-3 py-1.5 rounded-xl border text-xs"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            >
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex gap-2">
          <input
            type="text"
            required
            maxLength={500}
            placeholder="输入想让 AI 记住的长期信息（如：妈妈对海鲜过敏）"
            value={formContent}
            onChange={(e) => setFormContent(e.target.value)}
            className="flex-1 px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1 px-4 py-2 rounded-full text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-50"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            <Plus size={14} />
            <span>{editingId ? '保存修改' : '添加记忆'}</span>
          </button>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="p-2 rounded-full border cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
              aria-label="取消编辑记忆"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
