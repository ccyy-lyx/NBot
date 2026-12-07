/**
 * 对话消息下方记忆写入轻提示与原地纠偏条（apps/web）
 * 职责：展示「已记住（家庭共享 / 个人私密）：… — 修改 / 删除」，支持原地修改内容与切换层级或一键删除并实时生效。
 */
import { Sparkles } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { MemoryDto, MemoryTier, MemoryUpdateReq } from '@nbot/shared';

const TIER_CN: Record<MemoryTier, string> = {
  private: '个人私密',
  shared: '家庭共享',
  bot: '助手专属',
};

export interface MemoryInlineToastProps {
  memory: MemoryDto;
  onEdit: (memoryId: string, patch: MemoryUpdateReq) => Promise<void>;
  onDelete: (memoryId: string) => Promise<void>;
}

export function MemoryInlineToast({
  memory,
  onEdit,
  onDelete,
}: MemoryInlineToastProps) {
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState(memory.content);
  const [tier, setTier] = useState<MemoryTier>(memory.tier);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = content.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await onEdit(memory.id, { content: trimmed, tier });
      setEditing(false);
    } catch {
      setErrorText('保存修改失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await onDelete(memory.id);
    } catch {
      setErrorText('删除失败，请重试');
      setBusy(false);
    }
  };

  return (
    <div
      className="self-start max-w-[85%] rounded-2xl border px-3 py-1.5 text-xs flex flex-col gap-2"
      style={{
        backgroundColor: 'var(--subtle-bg)',
        borderColor: 'var(--border)',
        color: 'var(--text-2)',
      }}
    >
      {!editing ? (
        <div className="flex flex-wrap items-center gap-2">
          <Sparkles size={12} style={{ color: 'var(--orange)' }} />
          <span>
            已记住（{TIER_CN[memory.tier]}）：{memory.content}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setContent(memory.content);
              setTier(memory.tier);
              setEditing(true);
            }}
            className="underline font-semibold cursor-pointer"
            style={{ color: 'var(--link-blue)' }}
          >
            修改
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleDelete()}
            className="underline font-semibold cursor-pointer"
            style={{ color: 'var(--red)' }}
          >
            删除
          </button>
        </div>
      ) : (
        <form onSubmit={handleSave} className="flex flex-col gap-2 py-1">
          <div className="flex items-center gap-2">
            <select
              aria-label="调整记忆层级"
              value={tier}
              onChange={(e) => setTier(e.target.value as MemoryTier)}
              className="px-2 py-1 rounded-lg border text-xs"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
              }}
            >
              <option value="private">个人私密</option>
              <option value="shared">家庭共享</option>
            </select>
            <input
              type="text"
              required
              maxLength={500}
              aria-label="记忆内容"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              className="flex-1 px-2.5 py-1 rounded-lg border text-xs"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
              }}
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="px-2.5 py-1 rounded-full border text-[11px] cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-3 py-1 rounded-full text-[11px] font-semibold cursor-pointer"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              保存
            </button>
          </div>
        </form>
      )}
      {errorText && (
        <span style={{ color: 'var(--red)' }}>{errorText}</span>
      )}
    </div>
  );
}
