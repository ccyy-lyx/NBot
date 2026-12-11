/**
 * 新建会话选择器（apps/web）
 * 职责：把「有人设的助手」和「无人设的裸模型」分两组列出来，按当前角色已过滤的选项渲染；
 * 家人只会看到主人开放过的助手和模型，不在此处做权限判断（服务端仍会二次校验）。
 */
import { Bot, Search, Sparkles, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { BareModelOption, BotDto } from '@nbot/shared';
import { BotAvatar } from './BotAvatar';

export interface NewConversationModalProps {
  open: boolean;
  bots: BotDto[];
  models: BareModelOption[];
  /** 创建失败时的中文提示 */
  error?: string | null;
  onClose: () => void;
  onPickBot: (bot: BotDto) => void | Promise<void>;
  onPickModel: (model: BareModelOption) => void | Promise<void>;
}

function modelHint(model: BareModelOption): string {
  const vision =
    model.vision === 'yes'
      ? '能看图'
      : model.vision === 'no'
        ? '不能看图'
        : '识图未测试';
  return `${model.providerName} · ${vision}`;
}

export function NewConversationModal({
  open,
  bots,
  models,
  error,
  onClose,
  onPickBot,
  onPickModel,
}: NewConversationModalProps) {
  const [keyword, setKeyword] = useState('');
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    if (!open) {
      setKeyword('');
      setPicking(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return { bots, models };
    return {
      bots: bots.filter(
        (bot) =>
          bot.name.toLowerCase().includes(q) ||
          bot.roleDesc.toLowerCase().includes(q)
      ),
      models: models.filter(
        (model) =>
          model.modelName.toLowerCase().includes(q) ||
          model.providerName.toLowerCase().includes(q)
      ),
    };
  }, [bots, models, keyword]);

  if (!open) return null;

  // 多会话不再去重，必须防同帧双击创建出两条重复会话
  const pick = async (action: () => void | Promise<void>) => {
    if (picking) return;
    setPicking(true);
    try {
      await action();
    } finally {
      setPicking(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.28)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="新建会话"
        className="w-full max-w-md max-h-[85vh] rounded-3xl border flex flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.18)',
        }}
      >
        <div className="flex items-center justify-between px-5 pt-4 pb-2">
          <div>
            <h2 className="text-sm font-bold">开始新会话</h2>
            <p className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
              选一位带人设的助手，或直接和模型对话
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭新建会话"
            onClick={onClose}
            className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            <X size={14} />
          </button>
        </div>

        <div className="px-5 pb-2">
          <div
            className="flex items-center gap-2 px-3 py-2 rounded-2xl border"
            style={{
              backgroundColor: 'var(--subtle-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <Search size={14} style={{ color: 'var(--muted)' }} />
            <input
              type="search"
              aria-label="搜索助手或模型"
              placeholder="搜索助手或模型"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              className="flex-1 min-w-0 bg-transparent outline-none text-xs"
              style={{ color: 'var(--text)' }}
            />
          </div>
          {error && (
            <div
              role="alert"
              className="mt-2 px-3 py-2 rounded-xl text-[11px]"
              style={{
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-3 pb-4 flex flex-col gap-3">
          <section>
            <div
              className="text-[11px] font-semibold px-2 pt-1 pb-1.5"
              style={{ color: 'var(--muted)' }}
            >
              助手 · 带人设
            </div>
            {filtered.bots.length === 0 ? (
              <p
                className="px-3 py-2 text-[11px]"
                style={{ color: 'var(--muted)' }}
              >
                没有匹配的助手。主人可以在设置里创建或对家人开放助手。
              </p>
            ) : (
              <div className="flex flex-col gap-1">
                {filtered.bots.map((bot) => (
                  <button
                    key={bot.id}
                    type="button"
                    disabled={picking}
                    onClick={() => void pick(() => onPickBot(bot))}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-2xl text-left cursor-pointer hover:opacity-90 disabled:opacity-60 disabled:cursor-wait"
                    style={{ backgroundColor: 'var(--subtle-bg)' }}
                  >
                    <BotAvatar
                      avatarId={bot.avatarId}
                      color={bot.avatarColor}
                      size={30}
                      label={bot.name}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold truncate">
                        {bot.name}
                      </div>
                      <div
                        className="text-[11px] truncate"
                        style={{ color: 'var(--muted)' }}
                      >
                        {bot.roleDesc || '自带人设与回复要求'}
                      </div>
                    </div>
                    <Bot size={13} style={{ color: 'var(--muted)' }} />
                  </button>
                ))}
              </div>
            )}
          </section>

          <section>
            <div
              className="text-[11px] font-semibold px-2 pt-1 pb-1.5"
              style={{ color: 'var(--muted)' }}
            >
              模型 · 无人设
            </div>
            {filtered.models.length === 0 ? (
              <p
                className="px-3 py-2 text-[11px]"
                style={{ color: 'var(--muted)' }}
              >
                没有可用的裸模型。主人可以在「模型服务商」里给家人打开模型。
              </p>
            ) : (
              <div className="flex flex-col gap-1">
                {filtered.models.map((model) => (
                  <button
                    key={`${model.providerId}:${model.modelName}`}
                    type="button"
                    disabled={picking}
                    onClick={() => void pick(() => onPickModel(model))}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-2xl text-left cursor-pointer hover:opacity-90 disabled:opacity-60 disabled:cursor-wait"
                    style={{ backgroundColor: 'var(--subtle-bg)' }}
                  >
                    <span
                      className="w-[30px] h-[30px] rounded-full flex items-center justify-center shrink-0"
                      style={{
                        backgroundColor: 'var(--ink-btn)',
                        color: 'var(--ink-btn-text)',
                      }}
                    >
                      <Sparkles size={14} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold truncate">
                        {model.modelName}
                      </div>
                      <div
                        className="text-[11px] truncate"
                        style={{ color: 'var(--muted)' }}
                      >
                        {modelHint(model)}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
