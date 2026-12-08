/**
 * 助手定时推送面板（apps/web，仅主人从聊天标题打开）
 * 职责：给当前助手添加定时任务，并选择发到单聊还是有这个助手的群聊。
 */
import { X } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { SCHEDULE_PRESETS, type BotScheduleDto, type ScheduleTargetDto } from '@nbot/shared';
import type { NBotApiClient } from '../lib/api';
import { ApiClientError } from '../lib/api';

export interface BotSchedulePanelProps {
  api: NBotApiClient;
  bots: Array<{ id: string; name: string }>;
  initialBotId: string;
  currentConversationId: string;
  onClose: () => void;
}

function cronLabel(expr: string): string {
  return SCHEDULE_PRESETS.find((item) => item.cronExpr === expr)?.label ?? expr;
}

function targetLabel(target: ScheduleTargetDto): string {
  return target.kind === 'group' ? `群聊：${target.title}` : `单聊：${target.title}`;
}

export function BotSchedulePanel({
  api,
  bots,
  initialBotId,
  currentConversationId,
  onClose,
}: BotSchedulePanelProps) {
  const [botId, setBotId] = useState(initialBotId);
  const botName = bots.find((bot) => bot.id === botId)?.name ?? '助手';
  const [items, setItems] = useState<BotScheduleDto[]>([]);
  const [targets, setTargets] = useState<ScheduleTargetDto[]>([]);
  const [prompt, setPrompt] = useState('');
  const [preset, setPreset] = useState(SCHEDULE_PRESETS[0]?.cronExpr ?? '0 8 * * *');
  const [customCron, setCustomCron] = useState('0 8 * * *');
  const [conversationId, setConversationId] = useState(currentConversationId);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setErrorMsg(null);
    try {
      const data = await api.listBotSchedules(botId);
      setItems(data.items ?? []);
      const nextTargets = data.targets ?? [];
      setTargets(nextTargets);
      setConversationId((current) =>
        nextTargets.some((item) => item.id === current)
          ? current
          : nextTargets[0]?.id ?? current
      );
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.userMessage : '读取定时任务失败');
    }
  }, [api, botId]);

  useEffect(() => {
    void load();
  }, [load]);

  const cronExpr = preset === 'custom' ? customCron.trim() : preset;

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!conversationId) {
      setErrorMsg('还没有可以接收推送的单聊或群聊');
      return;
    }
    setSaving(true);
    setErrorMsg(null);
    try {
      const created = await api.createBotSchedule(botId, {
        conversationId,
        title: '',
        prompt: prompt.trim(),
        cronExpr,
        enabled: true,
      });
      setItems((prev) => [...prev, created]);
      setPrompt('');
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.userMessage : '添加定时任务失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (scheduleId: string) => {
    setErrorMsg(null);
    try {
      await api.deleteBotSchedule(botId, scheduleId);
      setItems((prev) => prev.filter((item) => item.id !== scheduleId));
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.userMessage : '删除定时任务失败');
    }
  };

  return (
    <div className="absolute inset-0 z-20 flex flex-col" style={{ backgroundColor: 'var(--canvas-bg)' }}>
      <div className="px-4 py-3 flex items-center justify-between border-b" style={{ borderColor: 'var(--border-soft)' }}>
        <div className="min-w-0">
          <div className="text-sm font-bold">{botName} 的定时推送</div>
          <p className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
            到点后按北京时间生成内容，发到单聊或有这个助手的群聊。
          </p>
        </div>
        <button
          type="button"
          aria-label="关闭定时推送"
          onClick={onClose}
          className="p-2 rounded-full cursor-pointer"
          style={{ backgroundColor: 'var(--subtle-bg)' }}
        >
          <X size={16} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4">
        {bots.length > 1 && (
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">给哪个助手</span>
            <select
              aria-label="选择助手"
              value={botId}
              onChange={(e) => setBotId(e.target.value)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
            >
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>{bot.name}</option>
              ))}
            </select>
          </label>
        )}

        {errorMsg && (
          <div role="alert" className="rounded-xl px-3 py-2 text-xs" style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}>
            {errorMsg}
          </div>
        )}

        <form onSubmit={(e) => void handleCreate(e)} className="flex flex-col gap-2.5">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">推送内容</span>
            <textarea
              required
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="例如：用口语汇总今天和家庭有关的新闻"
              className="px-3 py-2 rounded-xl border text-xs"
              style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">什么时候发</span>
            <select
              aria-label="推送时间"
              value={preset}
              onChange={(e) => setPreset(e.target.value)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
            >
              {SCHEDULE_PRESETS.map((item) => (
                <option key={item.cronExpr} value={item.cronExpr}>{item.label}</option>
              ))}
              <option value="custom">自定义时间</option>
            </select>
          </label>
          {preset === 'custom' && (
            <input
              type="text"
              required
              value={customCron}
              onChange={(e) => setCustomCron(e.target.value)}
              placeholder="5 段时间，如 30 7 * * 1-5"
              className="px-3 py-2 rounded-xl border text-xs"
              style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
            />
          )}
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">发到哪里</span>
            <select
              aria-label="推送目标"
              value={conversationId}
              onChange={(e) => setConversationId(e.target.value)}
              className="px-3 py-2 rounded-xl border text-xs"
              style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
            >
              {targets.map((target) => (
                <option key={target.id} value={target.id}>{targetLabel(target)}</option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            disabled={saving}
            className="py-2 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-60"
            style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
          >
            {saving ? '添加中...' : '添加定时任务'}
          </button>
        </form>

        <div className="flex flex-col gap-2">
          <div className="text-xs font-semibold">已有任务</div>
          {items.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--muted)' }}>还没有定时任务。</p>
          ) : (
            items.map((item) => (
              <div key={item.id} className="rounded-2xl px-3 py-2 text-xs flex items-start justify-between gap-2" style={{ backgroundColor: 'var(--subtle-bg)' }}>
                <div className="min-w-0">
                  <div className="font-semibold">{cronLabel(item.cronExpr)}</div>
                  <div className="truncate">{item.prompt}</div>
                  <div style={{ color: 'var(--muted)' }}>
                    {item.conversationKind === 'group' ? '群聊' : '单聊'}：{item.conversationTitle}
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={`删除定时任务 ${item.prompt}`}
                  onClick={() => void handleDelete(item.id)}
                  className="shrink-0 px-2 py-1 rounded-full cursor-pointer"
                  style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
                >
                  删除
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
