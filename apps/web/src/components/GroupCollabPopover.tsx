/**
 * 群聊顶部悬浮模式与协作进度胶囊（apps/web）
 * 职责：展示模式 A/B/C 与「协作中（第 X/N 轮）」及秒级「停止」按钮；点击展开切换模式、
 * 指定主控助手、主人微调 2~15 轮上限（对家人隐藏轮数调节控件）、提示多人闲聊静默规则与快捷「发起讨论」。
 */
import { ChevronDown, Sparkles, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_GROUP_MAX_ROUNDS,
  type ConversationDto,
  type GroupCollabStateDto,
  type GroupMode,
  type GroupModePatchReq,
} from '@nbot/shared';
import { ApiClientError } from '../lib/api';

const MODE_META: Record<
  GroupMode,
  { short: string; title: string; desc: string }
> = {
  A: {
    short: '模式 A · 仅 @ 触发',
    title: '模式 A：默认静默，仅 @ 触发',
    desc: '只有被明确 @ 的助手依次回复 1 次，日常聊天完全不打扰。',
  },
  B: {
    short: '模式 B · 主控调度',
    title: '模式 B：主控调度 / 接力协作',
    desc: '主控助手拆解并依次调度专职助手接力，达上限由主控汇总收口。',
  },
  C: {
    short: '模式 C · 圆桌讨论',
    title: '模式 C：多助手圆桌讨论',
    desc: '各助手围绕议题轮流发表新观点、补充或反驳，无新信息自动跳过。',
  },
};

export interface GroupCollabPopoverProps {
  conversation: ConversationDto;
  collabState: GroupCollabStateDto | null;
  /** 仅主人为 true；家人 DOM 严禁渲染 2~15 轮上限调节控件 */
  canEditMaxRounds: boolean;
  onUpdateMode: (patch: GroupModePatchReq) => Promise<void>;
  onStop: () => Promise<void>;
  onArmTriggerCollab?: () => void;
  triggerCollabArmed?: boolean;
}

export function GroupCollabPopover({
  conversation,
  collabState,
  canEditMaxRounds,
  onUpdateMode,
  onStop,
  onArmTriggerCollab,
  triggerCollabArmed = false,
}: GroupCollabPopoverProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectedMode, setSelectedMode] = useState<GroupMode>(
    conversation.groupMode
  );
  const [coordinatorBotId, setCoordinatorBotId] = useState<string>(
    conversation.coordinatorBotId ?? ''
  );
  const [maxRounds, setMaxRounds] = useState<number>(conversation.maxRounds);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const savingRef = useRef(false);

  const groupBots = conversation.members.filter((m) => m.memberType === 'bot');
  const firstBotId = groupBots[0]?.id ?? '';
  const humanCount = conversation.members.filter(
    (m) => m.memberType === 'user'
  ).length;
  const isMultiHuman = humanCount >= 2;
  const isRunning = collabState?.status === 'running';

  useEffect(() => {
    setSelectedMode(conversation.groupMode);
    setCoordinatorBotId(conversation.coordinatorBotId ?? firstBotId);
    setMaxRounds(conversation.maxRounds);
  }, [
    conversation.id,
    conversation.groupMode,
    conversation.coordinatorBotId,
    conversation.maxRounds,
    firstBotId,
  ]);

  const handleModeClick = (nextMode: GroupMode) => {
    setSelectedMode(nextMode);
    if (nextMode !== conversation.groupMode) {
      setMaxRounds(DEFAULT_GROUP_MAX_ROUNDS[nextMode]);
    }
    if (nextMode === 'B' && !coordinatorBotId && groupBots[0]) {
      setCoordinatorBotId(groupBots[0].id);
    }
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setErrorMsg(null);
    try {
      const payload: GroupModePatchReq = {
        groupMode: selectedMode,
        coordinatorBotId:
          selectedMode === 'B'
            ? coordinatorBotId || groupBots[0]?.id || null
            : conversation.coordinatorBotId,
      };
      if (canEditMaxRounds) {
        const safeRounds = Number.isFinite(maxRounds)
          ? Math.min(Math.max(Math.round(maxRounds), 2), 15)
          : DEFAULT_GROUP_MAX_ROUNDS[selectedMode];
        payload.maxRounds = safeRounds;
      }
      await onUpdateMode(payload);
      setOpen(false);
    } catch (err) {
      // 红线 6：家人端严禁暴露英文 Error.message 或 HTTP 状态码，仅展示通俗中文 userMessage
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '保存群聊协作模式失败，请稍后再试'
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div className="relative flex items-center gap-1.5">
      {/* 顶部模式与协作进度悬浮胶囊 */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label="切换群聊协作模式"
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-semibold cursor-pointer"
        style={{
          backgroundColor: isRunning ? 'var(--orange-soft)' : 'var(--card-bg)',
          borderColor: isRunning ? 'var(--orange)' : 'var(--border)',
          color: isRunning ? 'var(--orange)' : 'var(--text)',
          boxShadow: 'var(--shadow-pill)',
        }}
      >
        {isRunning ? (
          <span>
            协作中（第 {collabState.currentRound}/{collabState.maxRounds} 轮）
          </span>
        ) : (
          <span>{MODE_META[conversation.groupMode].short}</span>
        )}
        <ChevronDown size={13} />
      </button>

      {/* 运行中醒目的一键停止并清空队列按钮 */}
      {isRunning && (
        <button
          type="button"
          onClick={() => void onStop()}
          aria-label="停止协作并清空队列"
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-semibold cursor-pointer border"
          style={{
            backgroundColor: 'var(--red-soft)',
            color: 'var(--red)',
            borderColor: 'var(--red-border)',
          }}
        >
          <Square size={11} />
          <span>停止</span>
        </button>
      )}

      {open && (
        <div
          className="absolute right-0 top-full mt-2 w-80 max-w-[90vw] rounded-3xl border p-4 z-40 flex flex-col gap-3 text-xs"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pill)',
          }}
        >
          <div className="font-bold text-sm">群聊协作模式</div>

          <div className="flex flex-col gap-1.5">
            {(['A', 'B', 'C'] as const).map((m) => {
              const active = selectedMode === m;
              return (
                <button
                  key={m}
                  type="button"
                  onClick={() => handleModeClick(m)}
                  className="text-left px-3 py-2 rounded-2xl border cursor-pointer flex flex-col gap-0.5"
                  style={{
                    backgroundColor: active
                      ? 'var(--active-row)'
                      : 'var(--subtle-bg)',
                    borderColor: active ? 'var(--ink-btn)' : 'var(--border-soft)',
                  }}
                >
                  <span className="font-semibold">{MODE_META[m].title}</span>
                  <span
                    className="text-[11px] leading-snug"
                    style={{ color: 'var(--muted)' }}
                  >
                    {MODE_META[m].desc}
                  </span>
                </button>
              );
            })}
          </div>

          {selectedMode === 'B' && groupBots.length > 0 && (
            <label className="flex flex-col gap-1">
              <span className="font-semibold">指定主控助手</span>
              <select
                aria-label="选择主控助手"
                value={coordinatorBotId}
                onChange={(e) => setCoordinatorBotId(e.target.value)}
                className="px-3 py-1.5 rounded-xl border text-xs"
                style={{
                  backgroundColor: 'var(--canvas-bg)',
                  borderColor: 'var(--border)',
                }}
              >
                {groupBots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* 2~15 轮硬刹车上限调节控件：仅主人渲染，家人端彻底隐藏 */}
          {canEditMaxRounds && selectedMode !== 'A' && (
            <label className="flex items-center justify-between gap-2">
              <span className="font-semibold">最大连续轮数上限（2~15）</span>
              <input
                type="number"
                aria-label="最大连续轮数上限"
                min={2}
                max={15}
                value={Number.isFinite(maxRounds) ? maxRounds : DEFAULT_GROUP_MAX_ROUNDS[selectedMode]}
                onChange={(e) => {
                  const parsed = Number(e.target.value);
                  setMaxRounds(
                    Number.isFinite(parsed)
                      ? parsed
                      : DEFAULT_GROUP_MAX_ROUNDS[selectedMode]
                  );
                }}
                className="w-20 px-2.5 py-1 rounded-xl border text-center"
                style={{
                  backgroundColor: 'var(--canvas-bg)',
                  borderColor: 'var(--border)',
                }}
              />
            </label>
          )}

          {isMultiHuman && selectedMode !== 'A' && (
            <div
              className="rounded-2xl px-3 py-2 text-[11px] leading-relaxed flex flex-col gap-2"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                color: 'var(--text-2)',
              }}
            >
              <span>
                多人家庭群日常闲聊时助手自动保持静默；需要多助手接力或圆桌时，请
                @主控助手 或点击下方「发起讨论」。
              </span>
              {onArmTriggerCollab &&
              conversation.groupMode !== 'A' &&
              selectedMode === conversation.groupMode ? (
                <button
                  type="button"
                  onClick={() => {
                    onArmTriggerCollab();
                    setOpen(false);
                  }}
                  className="inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-full font-semibold cursor-pointer"
                  style={{
                    backgroundColor: triggerCollabArmed
                      ? 'var(--orange-soft)'
                      : 'var(--ink-btn)',
                    color: triggerCollabArmed
                      ? 'var(--orange)'
                      : 'var(--ink-btn-text)',
                  }}
                >
                  <Sparkles size={12} />
                  <span>
                    {triggerCollabArmed
                      ? '已准备发起讨论（发送即触发）'
                      : '发起讨论'}
                  </span>
                </button>
              ) : (
                <span style={{ color: 'var(--muted)' }}>
                  请先点击「保存模式」生效后再发起讨论
                </span>
              )}
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="rounded-xl px-3 py-1.5 text-[11px]"
              style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
            >
              {errorMsg}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-1">
            {isRunning ? (
              <button
                type="button"
                onClick={() => {
                  void onStop();
                  setOpen(false);
                }}
                className="px-3 py-1.5 rounded-full font-semibold cursor-pointer"
                style={{
                  backgroundColor: 'var(--red-soft)',
                  color: 'var(--red)',
                }}
              >
                停止并清空队列
              </button>
            ) : (
              <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                {selectedMode === 'A'
                  ? '仅 @ 回复'
                  : `当前上限：${Number.isFinite(maxRounds) ? maxRounds : DEFAULT_GROUP_MAX_ROUNDS[selectedMode]} 轮`}
              </span>
            )}
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="px-3 py-1.5 rounded-full border cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="px-3.5 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                {saving ? '保存中...' : '保存模式'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
