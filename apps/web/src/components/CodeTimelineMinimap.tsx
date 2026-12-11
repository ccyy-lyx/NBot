/**
 * Code 会话时间轴导轨（O8）
 * 桌面：左侧细导轨，每个用户轮次一个刻度；悬停/聚焦显示提问 + 该轮回复摘要；点击跳转。
 * 手机：由 CodeThread 的「上一轮 / 下一轮 / 最新」胶囊替代，不渲染本组件。
 */
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import {
  sampleTimelineItems,
  type CodeTimelineItem,
} from '../lib/codeTimeline';

export interface CodeTimelineMinimapProps {
  items: readonly CodeTimelineItem[];
  activeIndex: number;
  onJump: (index: number) => void;
}

export function CodeTimelineMinimap({
  items,
  activeIndex,
  onJump,
}: CodeTimelineMinimapProps) {
  const [hovered, setHovered] = useState<number | null>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const ticks = useMemo(() => sampleTimelineItems(items, 40), [items]);
  if (items.length < 2) return null;

  const clampedActive = Math.max(0, Math.min(activeIndex, items.length - 1));
  const hoveredItem = hovered === null ? null : items[hovered];

  const move = (delta: number) => {
    const next = Math.max(0, Math.min(clampedActive + delta, items.length - 1));
    if (next !== clampedActive) onJump(next);
  };

  return (
    <div
      ref={railRef}
      role="navigation"
      aria-label="会话时间轴"
      tabIndex={0}
      className="hidden min-[900px]:flex absolute left-1 top-16 bottom-28 z-10 w-8 flex-col items-center gap-1 outline-none"
      onKeyDown={(event) => {
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          move(-1);
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          move(1);
        } else if (event.key === 'Home') {
          event.preventDefault();
          onJump(0);
        } else if (event.key === 'End') {
          event.preventDefault();
          onJump(items.length - 1);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onJump(clampedActive);
        } else if (event.key === 'Escape') {
          setHovered(null);
          railRef.current?.blur();
        }
      }}
    >
      <button
        type="button"
        aria-label="上一轮"
        title="上一轮（↑）"
        disabled={clampedActive <= 0}
        onClick={() => move(-1)}
        className="w-6 h-6 rounded-full border flex items-center justify-center cursor-pointer disabled:opacity-30"
        style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
      >
        <ChevronUp size={12} />
      </button>

      <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-1 py-1">
        {ticks.map(({ item, index }) => {
          const active = index === clampedActive;
          return (
            <button
              key={item.messageId}
              type="button"
              aria-label={`跳到第 ${index + 1} 轮：${item.title}`}
              aria-current={active ? 'true' : undefined}
              onMouseEnter={() => setHovered(index)}
              onMouseLeave={() => setHovered((value) => (value === index ? null : value))}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered((value) => (value === index ? null : value))}
              onClick={() => onJump(index)}
              className="w-4 rounded-full cursor-pointer transition-all"
              style={{
                height: active ? 6 : 3,
                backgroundColor: active ? 'var(--ink-btn)' : 'var(--border)',
                opacity: active ? 1 : 0.85,
              }}
            />
          );
        })}
      </div>

      <button
        type="button"
        aria-label="下一轮"
        title="下一轮（↓）"
        disabled={clampedActive >= items.length - 1}
        onClick={() => move(1)}
        className="w-6 h-6 rounded-full border flex items-center justify-center cursor-pointer disabled:opacity-30"
        style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
      >
        <ChevronDown size={12} />
      </button>

      {hoveredItem && (
        <div
          role="tooltip"
          className="absolute left-9 top-1/2 -translate-y-1/2 w-64 max-w-[60vw] rounded-2xl border p-3 flex flex-col gap-1 pointer-events-none"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pop)',
          }}
        >
          <div className="text-[11px] font-semibold line-clamp-2">
            {hoveredItem.title}
          </div>
          <div className="text-[10.5px] leading-relaxed line-clamp-3" style={{ color: 'var(--muted)' }}>
            {hoveredItem.summary || '本轮无文字回复'}
          </div>
        </div>
      )}
    </div>
  );
}
