/**
 * 已归档会话抽屉（apps/web）
 * 职责：展示当前用户可见的软归档会话，支持恢复；群聊永久删除仅主人可见。
 */
import { useEffect } from 'react';
import { Archive, RotateCcw, Trash2, X } from 'lucide-react';
import type { ConversationDto } from '@nbot/shared';
import { BotAvatar } from './BotAvatar';
import { GroupAvatar, type GroupAvatarItem } from './GroupAvatar';

export interface ArchivedConversationsSheetProps {
  open: boolean;
  items: ConversationDto[];
  isOwner: boolean;
  busyId?: string | null;
  /** 删除确认弹窗叠在抽屉上时，由最上层处理 Esc，避免一次关两层 */
  closeOnEscape?: boolean;
  onClose: () => void;
  onRestore: (conversationId: string) => void;
  onPurge: (conversationId: string) => void;
}

/** 从会话成员里取群/单聊的助手头像数据 */
function botItems(conversation: ConversationDto): GroupAvatarItem[] {
  return conversation.members
    .filter((member) => member.memberType === 'bot')
    .map((member) => ({
      id: member.id,
      name: member.name,
      avatarColor: member.avatarColor,
      avatarId: member.avatarId,
    }));
}

function formatArchivedAt(value?: string | null): string {
  if (!value) return '未知时间';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ArchivedConversationsSheet({
  open,
  items,
  isOwner,
  busyId = null,
  closeOnEscape = true,
  onClose,
  onRestore,
  onPurge,
}: ArchivedConversationsSheetProps) {
  useEffect(() => {
    if (!open || !closeOnEscape) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, closeOnEscape, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.28)', backdropFilter: 'blur(2px)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-conversations-title"
        className="absolute right-0 top-0 bottom-0 w-full max-w-[430px] flex flex-col border-l"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '-22px 0 60px rgba(0, 0, 0, 0.18)',
        }}
      >
        <div
          className="flex items-start justify-between gap-3 border-b px-5 py-4"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="min-w-0">
            <h2
              id="archived-conversations-title"
              className="text-sm font-extrabold"
            >
              已归档
            </h2>
            <p
              className="mt-1 text-[10.5px] leading-relaxed"
              style={{ color: 'var(--muted)' }}
            >
              归档只从列表收起，聊天记录和定时任务都保留。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭已归档"
            autoFocus
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3.5 flex flex-col gap-2.5">
          {items.length === 0 ? (
            <div
              className="flex flex-col items-center gap-2.5 px-5 py-12 text-center text-[11.5px] leading-relaxed"
              style={{ color: 'var(--muted)' }}
            >
              <div
                className="w-12 h-12 rounded-2xl flex items-center justify-center"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <Archive size={22} />
              </div>
              <div>
                还没有归档会话。
                <br />
                在会话右键菜单里点「归档」就会出现在这里。
              </div>
            </div>
          ) : (
            items.map((conversation) => {
              const bots = botItems(conversation);
              const busy = busyId === conversation.id;
              const canPurge = conversation.kind === 'dm' || isOwner;
              return (
                <div
                  key={conversation.id}
                  className="rounded-2xl border p-3"
                  style={{
                    borderColor: 'var(--border)',
                    backgroundColor: 'var(--canvas-bg)',
                  }}
                >
                  <div className="flex items-start gap-2.5">
                    {conversation.kind === 'group' ? (
                      <GroupAvatar bots={bots} size={26} />
                    ) : (
                      <BotAvatar
                        avatarId={bots[0]?.avatarId}
                        color={bots[0]?.avatarColor ?? 'slate'}
                        size={26}
                        label={conversation.title}
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate">
                        {conversation.title}
                      </div>
                      <div
                        className="mt-0.5 text-[10px] leading-relaxed"
                        style={{ color: 'var(--muted)' }}
                      >
                        归档于 {formatArchivedAt(conversation.archivedAt)} ·{' '}
                        {conversation.kind === 'group'
                          ? `模式 ${conversation.groupMode} · ${conversation.members.length} 成员`
                          : bots[0]?.name ?? conversation.modelName ?? '单聊'}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onRestore(conversation.id)}
                          disabled={busy}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--ink-btn)',
                            color: 'var(--ink-btn-text)',
                          }}
                        >
                          <RotateCcw size={11} />
                          恢复
                        </button>
                        {canPurge && (
                          <button
                            type="button"
                            onClick={() => onPurge(conversation.id)}
                            disabled={busy}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                            style={{
                              borderColor: 'var(--red-border)',
                              backgroundColor: 'var(--red-soft)',
                              color: 'var(--red)',
                            }}
                          >
                            <Trash2 size={11} />
                            永久删除
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div
          className="shrink-0 border-t px-5 py-3 text-[10px] leading-relaxed"
          style={{
            borderColor: 'var(--border-soft)',
            color: 'var(--muted)',
          }}
        >
          恢复后会回到原来的位置；归档前置顶过的，恢复后置顶状态也会保留。
        </div>
      </aside>
    </div>
  );
}
