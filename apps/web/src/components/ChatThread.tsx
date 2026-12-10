/**
 * 单聊与群聊灵偶消息画布（apps/web）
 * 职责：呈现顶部悬浮胶囊、炭黑用户气泡与柔灰 AI 气泡、彩色机甲灵偶头像、流式逐字生成与「停止生成」按钮，
 * 以及按角色隔离的报错展示（家人仅见通俗中文 userMessage，主人可展开排查明细与重试）。
 */
import {
  Archive,
  Check,
  Copy,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Square,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  AvatarColor,
  ChatImageAttachment,
  ChatMessageDto,
  ConversationDto,
  UserRole,
} from '@nbot/shared';
import { IMAGE_ONLY_PLACEHOLDER, readMessageImages } from '@nbot/shared';
import type { CustomVoiceCapture } from '../hooks/useVoiceRecorder';
import { ApiClientError, type NBotApiClient } from '../lib/api';
import { BotAvatar } from './BotAvatar';
import { BotSchedulePanel } from './BotSchedulePanel';
import { ComposerBar } from './ComposerBar';
import { GroupAvatar } from './GroupAvatar';
import { renderContentWithMentions } from './MentionPicker';

export interface ChatDisplayError {
  userMessage: string;
  detailMessage?: string;
}

export interface ChatThreadProps {
  api: NBotApiClient;
  userRole: UserRole;
  conversation: ConversationDto;
  messages: ChatMessageDto[];
  /** 是否正处于流式生成等待期（首包尚未返回前同样展示「停止生成」按钮） */
  isStreaming?: boolean;
  streamingText?: string;
  streamingBotName?: string;
  streamingBotColor?: AvatarColor;
  draft: string;
  onDraftChange: (next: string) => void;
  onSend: (
    content: string,
    clientMsgId: string,
    images?: ChatImageAttachment[]
  ) => Promise<void>;
  onStop: () => Promise<void>;
  chatError?: ChatDisplayError | null;
  onRetry?: () => void;
  /** 顶部右侧扩展槽（供 S8 群聊模式与协作进度悬浮胶囊） */
  headerRightSlot?: ReactNode;
  /** 输入框上方扩展槽（供 S8 @ 助手提及浮层） */
  aboveComposerSlot?: ReactNode;
  /** 输入框左侧扩展槽（供 S8 发起讨论按钮等） */
  composerLeftSlot?: ReactNode;
  /** 单条消息底部渲染槽（供 S6 记忆写入轻提示条） */
  renderMessageFooter?: (msg: ChatMessageDto) => ReactNode;
  /** 可选自定义语音捕获器 */
  customVoiceCapture?: CustomVoiceCapture;
  /** 裸模型未确认能看图时由上层关闭附图入口；服务端仍会二次拦截 */
  allowImages?: boolean;
  /** 会话右上角 ⋯ 菜单：重命名与软归档；不传则隐藏对应菜单 */
  onRenameConversation?: (title: string) => Promise<void>;
  onArchiveConversation?: () => Promise<void>;
}

function MessageImages({ meta }: { meta: ChatMessageDto['meta'] }) {
  const images = readMessageImages(meta);
  if (images.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 mb-1.5">
      {images.map((img, index) => (
        <img
          key={`${img.mime}-${index}`}
          alt="聊天图片"
          src={`data:${img.mime};base64,${img.dataBase64}`}
          className="max-w-full max-h-64 rounded-2xl object-contain"
        />
      ))}
    </div>
  );
}

/** 复制文本：优先 Clipboard API，桌面/安卓 WebView 不支持时回退到隐藏文本域 */
async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 继续走下面的回退方案
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok =
      typeof document.execCommand === 'function' &&
      document.execCommand('copy');
  } finally {
    document.body.removeChild(area);
  }
  if (!ok) throw new Error('copy failed');
}

export function ChatThread({
  api,
  userRole,
  conversation,
  messages,
  isStreaming = false,
  streamingText = '',
  streamingBotName,
  streamingBotColor = 'teal',
  draft,
  onDraftChange,
  onSend,
  onStop,
  chatError,
  onRetry,
  headerRightSlot,
  aboveComposerSlot,
  composerLeftSlot,
  renderMessageFooter,
  customVoiceCapture,
  allowImages = true,
  onRenameConversation,
  onArchiveConversation,
}: ChatThreadProps) {
  const [showTechDetail, setShowTechDetail] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [copied, setCopied] = useState(false);
  const [menuError, setMenuError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const groupBots = conversation.members.filter((m) => m.memberType === 'bot');
  const primaryBot = groupBots[0];
  const isOwner = userRole === 'owner';
  const isBareModel =
    conversation.kind === 'dm' &&
    !primaryBot &&
    Boolean(conversation.modelName ?? conversation.providerId);
  const isMissingBot =
    conversation.kind === 'dm' && !primaryBot && !isBareModel;
  const displayAvatarColor: AvatarColor = isBareModel
    ? 'slate'
    : ((primaryBot?.avatarColor as AvatarColor) ?? 'teal');

  useEffect(() => {
    if (!menuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
        setRenaming(false);
        setConfirmArchive(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        setRenaming(false);
        setConfirmArchive(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const startRename = () => {
    setRenameDraft(conversation.title);
    setRenaming(true);
    setConfirmArchive(false);
    setMenuError(null);
  };

  const saveRename = async () => {
    const next = renameDraft.trim();
    if (!next || !onRenameConversation || savingRename) return;
    setSavingRename(true);
    setMenuError(null);
    try {
      await onRenameConversation(next);
      setRenaming(false);
      setMenuOpen(false);
    } catch (err) {
      setMenuError(
        err instanceof ApiClientError ? err.userMessage : '改名失败，请稍后重试'
      );
    } finally {
      setSavingRename(false);
    }
  };

  const copyConversationId = async () => {
    setMenuError(null);
    try {
      await copyTextToClipboard(conversation.id);
      setCopied(true);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setMenuError('复制失败，请手动选中会话 ID');
    }
  };

  const archiveConversation = async () => {
    if (!onArchiveConversation) return;
    setMenuError(null);
    try {
      await onArchiveConversation();
      setMenuOpen(false);
      setConfirmArchive(false);
    } catch (err) {
      setMenuError(
        err instanceof ApiClientError ? err.userMessage : '归档失败，请稍后重试'
      );
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 relative">
      {/* 顶部居中悬浮胶囊。主人点助手名字可配置定时推送；右侧是群协作与会话菜单。 */}
      <header className="px-4 md:px-12 py-3 flex items-center justify-center gap-2 relative">
        {isOwner && groupBots.length > 0 ? (
        <button
          type="button"
          aria-label={`配置 ${conversation.title}`}
          onClick={() => setScheduleOpen(true)}
          className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border text-xs font-bold cursor-pointer"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pill)',
          }}
        >
          {conversation.kind === 'group' ? (
            <GroupAvatar bots={groupBots} size={22} />
          ) : (
            <BotAvatar
              color={displayAvatarColor}
              size={22}
              label={conversation.title}
            />
          )}
          <span className="truncate max-w-[40vw]">{conversation.title}</span>
          {!isBareModel &&
            primaryBot &&
            conversation.title !== primaryBot.name && (
              <span className="text-[10px] font-medium truncate max-w-[120px] opacity-60">
                {primaryBot.name}
              </span>
            )}
          {isBareModel && conversation.modelName && (
            <span
              className="text-[10px] font-medium truncate max-w-[120px] opacity-60"
            >
              {conversation.modelName}
            </span>
          )}
        </button>
        ) : (
        <div
          className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border text-xs font-bold"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pill)',
          }}
        >
          {conversation.kind === 'group' ? (
            <GroupAvatar bots={groupBots} size={22} />
          ) : (
            <BotAvatar
              color={displayAvatarColor}
              size={22}
              label={conversation.title}
            />
          )}
          <span className="truncate max-w-[40vw]">{conversation.title}</span>
          {!isBareModel &&
            primaryBot &&
            conversation.title !== primaryBot.name && (
              <span className="text-[10px] font-medium truncate max-w-[120px] opacity-60">
                {primaryBot.name}
              </span>
            )}
          {isBareModel && conversation.modelName && (
            <span
              className="text-[10px] font-medium truncate max-w-[120px] opacity-60"
            >
              {conversation.modelName}
            </span>
          )}
        </div>
        )}
        <div className="absolute right-3 md:right-4 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
          {headerRightSlot}
          <div ref={menuRef} className="relative">
              <button
                type="button"
                aria-label="会话菜单"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => {
                  setMenuOpen((open) => !open);
                  setRenaming(false);
                  setConfirmArchive(false);
                  setMenuError(null);
                }}
                className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer"
                style={{
                  backgroundColor: 'var(--card-bg)',
                  borderColor: 'var(--border)',
                  color: 'var(--text)',
                }}
              >
                <MoreHorizontal size={15} />
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  aria-label="会话菜单"
                  className="absolute right-0 top-full mt-1.5 w-52 rounded-2xl border p-1 z-30"
                  style={{
                    backgroundColor: 'var(--card-bg)',
                    borderColor: 'var(--border)',
                    boxShadow: '0 12px 36px rgba(0, 0, 0, 0.12)',
                  }}
                >
                  {renaming ? (
                    <div className="p-1.5 flex flex-col gap-1.5">
                      <input
                        type="text"
                        aria-label="会话名称"
                        value={renameDraft}
                        maxLength={80}
                        autoFocus
                        onChange={(event) => setRenameDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') void saveRename();
                        }}
                        className="px-2.5 py-1.5 rounded-lg border text-xs"
                        style={{
                          backgroundColor: 'var(--canvas-bg)',
                          borderColor: 'var(--border)',
                          color: 'var(--text)',
                        }}
                      />
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void saveRename()}
                          disabled={savingRename || !renameDraft.trim()}
                          className="flex-1 px-2 py-1 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--ink-btn)',
                            color: 'var(--ink-btn-text)',
                          }}
                        >
                          {savingRename ? '保存中' : '保存'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRenaming(false)}
                          className="px-2 py-1 rounded-lg text-[11px] border cursor-pointer"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {onRenameConversation && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={startRename}
                          className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-80"
                        >
                          <Pencil size={13} />
                          <span>重命名</span>
                        </button>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => void copyConversationId()}
                        className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-80"
                      >
                        {copied ? <Check size={13} /> : <Copy size={13} />}
                        <span>{copied ? '已复制会话 ID' : '复制会话 ID'}</span>
                      </button>
                      {onArchiveConversation && (
                        <>
                          <div
                            className="h-px mx-2 my-1"
                            style={{ backgroundColor: 'var(--border)' }}
                          />
                          {confirmArchive ? (
                            <div className="p-1.5 flex flex-col gap-1.5">
                              <p
                                className="text-[11px] px-1"
                                style={{ color: 'var(--muted)' }}
                              >
                                归档后从列表隐藏，可在「已归档」恢复。
                              </p>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => void archiveConversation()}
                                  className="flex-1 px-2 py-1 rounded-lg text-[11px] font-semibold cursor-pointer"
                                  style={{
                                    backgroundColor: 'var(--ink-btn)',
                                    color: 'var(--ink-btn-text)',
                                  }}
                                >
                                  确定归档
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmArchive(false)}
                                  className="px-2 py-1 rounded-lg text-[11px] border cursor-pointer"
                                  style={{ borderColor: 'var(--border)' }}
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => setConfirmArchive(true)}
                              className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-80"
                              style={{ color: 'var(--text)' }}
                            >
                              <Archive size={13} />
                              <span>归档</span>
                            </button>
                          )}
                        </>
                      )}
                    </>
                  )}
                  {menuError && (
                    <div
                      role="alert"
                      className="mx-1.5 mb-1.5 px-2 py-1.5 rounded-lg text-[11px]"
                      style={{
                        backgroundColor: 'var(--red-soft)',
                        color: 'var(--red)',
                      }}
                    >
                      {menuError}
                    </div>
                  )}
                </div>
              )}
            </div>
        </div>
      </header>
      {scheduleOpen && groupBots.length > 0 && (
        <BotSchedulePanel
          api={api}
          bots={groupBots.map((bot) => ({ id: bot.id, name: bot.name }))}
          initialBotId={groupBots[0]?.id ?? ''}
          currentConversationId={conversation.id}
          onClose={() => setScheduleOpen(false)}
        />
      )}

      {/* 消息滚动流 */}
      <div className="flex-1 overflow-y-auto px-5 py-3 flex flex-col gap-3.5">
        {messages.length === 0 && !streamingText && !isStreaming ? (
          <div className="my-auto text-center flex flex-col items-center gap-2.5 py-8">
            <BotAvatar
              color={displayAvatarColor}
              size={46}
              label={conversation.title}
            />
            <p className="text-sm font-semibold">{conversation.title}</p>
            <p className="text-xs max-w-xs" style={{ color: 'var(--muted)' }}>
              {isMissingBot
                ? '这条会话的助手已停用或不可见，历史记录仍保留，但不能再继续发送。'
                : isBareModel
                  ? '直接和模型对话；它不会带入助手人设，但会参考你的长期记忆。'
                  : '直接打字或按住下方麦克风说话（转文字先填入输入框核对后再发送）。'}
            </p>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isUser = msg.senderType === 'user';
            const isSystem = msg.senderType === 'system';

            if (isSystem) {
              return (
                <div
                  key={msg.id}
                  className="self-center text-xs px-3 py-1 rounded-full"
                  style={{
                    backgroundColor: 'var(--subtle-bg)',
                    color: 'var(--text-2)',
                  }}
                >
                  {msg.content}
                </div>
              );
            }

            const botMember = conversation.members.find(
              (m) => m.memberType === 'bot' && m.id === msg.senderBotId
            );

            return (
              <div key={msg.id} className="flex flex-col gap-1.5">
                {idx === messages.length - 1 && isUser && messages.length > 1 && (
                  <div className="flex items-center gap-2 text-[11px] font-semibold text-blue-500 my-1">
                    <span className="flex-1 h-px bg-blue-500/25" />
                    <span>新</span>
                    <span className="flex-1 h-px bg-blue-500/25" />
                  </div>
                )}

                {isUser ? (
                  <div className="self-end max-w-[82%] flex flex-col items-end gap-1">
                    {conversation.kind === 'group' && msg.senderName && (
                      <span
                        className="text-[11px] font-medium pr-1"
                        style={{ color: 'var(--muted)' }}
                      >
                        {msg.senderName}
                      </span>
                    )}
                    <div
                      className="px-4 py-2.5 rounded-3xl rounded-br-md text-sm leading-relaxed whitespace-pre-wrap break-words"
                      style={{
                        backgroundColor: 'var(--user-bubble)',
                        color: 'var(--user-bubble-text)',
                      }}
                    >
                      <MessageImages meta={msg.meta} />
                      {msg.content !== IMAGE_ONLY_PLACEHOLDER &&
                        (conversation.kind === 'group'
                          ? renderContentWithMentions(msg.content, groupBots)
                          : msg.content)}
                    </div>
                  </div>
                ) : (
                  <div className="self-start max-w-[88%] flex flex-col gap-1">
                    <span
                      className="text-xs font-semibold pl-1"
                      style={{ color: 'var(--link-blue)' }}
                    >
                      {msg.senderName ?? botMember?.name ?? 'AI 助手'}
                    </span>
                    <div className="flex items-end gap-2">
                      <BotAvatar
                        color={
                          (botMember?.avatarColor as AvatarColor) ??
                          displayAvatarColor
                        }
                        size={28}
                        label={msg.senderName ?? 'AI 助手'}
                      />
                      <div
                        className="px-4 py-2.5 rounded-3xl rounded-bl-md text-sm leading-relaxed whitespace-pre-wrap break-words"
                        style={{
                          backgroundColor: 'var(--bot-bubble)',
                          color: 'var(--bot-bubble-text)',
                        }}
                      >
                        <MessageImages meta={msg.meta} />
                        {msg.content !== IMAGE_ONLY_PLACEHOLDER && msg.content}
                      </div>
                    </div>
                  </div>
                )}

                {renderMessageFooter?.(msg)}
              </div>
            );
          })
        )}

        {/* 流式生成中（含首包等待期）气泡 + 一键停止生成 */}
        {(isStreaming || streamingText) && (
          <div className="self-start max-w-[88%] flex flex-col gap-1.5">
            <div className="flex items-center gap-2 pl-1">
              <span
                className="text-xs font-semibold"
                style={{ color: 'var(--link-blue)' }}
              >
                {streamingBotName ?? primaryBot?.name ?? 'AI 助手'}
                {streamingText ? '（正在回复）' : '（正在思考...）'}
              </span>
              <button
                type="button"
                onClick={() => void onStop()}
                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border cursor-pointer"
                style={{
                  backgroundColor: 'var(--card-bg)',
                  borderColor: 'var(--border)',
                  color: 'var(--text)',
                }}
              >
                <Square size={10} />
                <span>停止生成</span>
              </button>
            </div>
            <div className="flex items-end gap-2">
              <BotAvatar
                color={
                  streamingBotColor ||
                  (primaryBot?.avatarColor as AvatarColor) ||
                  displayAvatarColor
                }
                size={28}
                label={streamingBotName ?? 'AI 助手'}
              />
              <div
                className="px-4 py-2.5 rounded-3xl rounded-bl-md text-sm leading-relaxed whitespace-pre-wrap break-words"
                style={{
                  backgroundColor: 'var(--bot-bubble)',
                  color: 'var(--bot-bubble-text)',
                }}
              >
                {streamingText || '思考中...'}
              </div>
            </div>
          </div>
        )}

        {/* 报错提示：家人端严格只展示通俗中文 userMessage，主人端可展开排查详情与重试 */}
        {chatError && (
          <div
            role="alert"
            className="self-center max-w-md rounded-2xl border px-4 py-3 text-xs flex flex-col gap-2"
            style={{
              backgroundColor: 'var(--red-soft)',
              color: 'var(--red)',
              borderColor: 'var(--red-border)',
            }}
          >
            <div className="flex items-center justify-between gap-3">
              <span>{chatError.userMessage}</span>
              {isOwner && onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold cursor-pointer"
                  style={{
                    backgroundColor: 'var(--card-bg)',
                    color: 'var(--text)',
                  }}
                >
                  <RefreshCw size={11} />
                  <span>重试</span>
                </button>
              )}
            </div>
            {isOwner && chatError.detailMessage && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowTechDetail((v) => !v)}
                  className="underline text-[11px] cursor-pointer"
                >
                  {showTechDetail ? '收起排查详情' : '查看主人排查详情'}
                </button>
                {showTechDetail && (
                  <pre className="mt-1 p-2 rounded-xl bg-black/10 whitespace-pre-wrap break-all text-[11px]">
                    {chatError.detailMessage}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 输入框上方扩展槽（如 @ 助手选择浮层） */}
      {aboveComposerSlot && <div className="px-4">{aboveComposerSlot}</div>}

      {/* 底部悬浮输入条 */}
      <ComposerBar
        api={api}
        layout="chat"
        draft={draft}
        onDraftChange={onDraftChange}
        onSend={onSend}
        allowImages={allowImages}
        disabled={isMissingBot}
        disabledHint={
          isMissingBot ? '该助手已停用，这条会话不能继续发送' : undefined
        }
        leftSlot={composerLeftSlot}
        customVoiceCapture={customVoiceCapture}
      />
    </div>
  );
}
