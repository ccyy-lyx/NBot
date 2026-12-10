/**
 * Code 消息过程区（apps/web）
 * 职责：把一条消息里的事件拆成「思考（默认折叠）」与「执行摘要（默认折叠）」；
 * 不再把 [thought]/[tool_call] 原始行铺进气泡。
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type {
  CodeMessageEventItem,
  CodeStreamEventDto,
} from '@nbot/shared';
import { CodeTurnSummary } from './CodeTurnSummary';

export function CodeMessageProcess({
  events,
  live = false,
  endedAt,
  onLoadEvent,
  onFallbackCursorAgent,
}: {
  events: CodeMessageEventItem[];
  live?: boolean;
  endedAt?: string;
  onLoadEvent?: (eventId: string) => Promise<CodeStreamEventDto | null>;
  onFallbackCursorAgent?: () => void;
}) {
  const [thoughtOpen, setThoughtOpen] = useState(false);
  const thoughtText = events
    .filter((event) => event.kind === 'thought')
    .map((event) => event.detail)
    .filter(Boolean)
    .join('\n\n');
  const processEvents = events.filter(
    (event) =>
      event.kind === 'thought' ||
      event.kind === 'tool_call' ||
      event.kind === 'diff' ||
      event.kind === 'error'
  );
  const cursorNoText = events.some(
    (event) =>
      event.kind === 'error' &&
      (event.detail.includes('CURSOR_NO_ASSISTANT_TEXT') ||
        event.detail.includes('未返回助手正文'))
  );
  if (processEvents.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5 w-full">
      {thoughtText ? (
        <div
          className="rounded-2xl border"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--subtle-bg)' }}
        >
          <button
            type="button"
            onClick={() => setThoughtOpen((value) => !value)}
            aria-expanded={thoughtOpen}
            className="w-full flex items-center gap-2 px-3 py-2 text-left cursor-pointer"
          >
            <span style={{ color: 'var(--muted)' }}>
              {thoughtOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </span>
            <span className="text-[11px] font-semibold" style={{ color: 'var(--text-2)' }}>
              思考过程（{events.filter((event) => event.kind === 'thought').length} 条，默认折叠）
            </span>
          </button>
          {thoughtOpen ? (
            <div
              className="px-3 pb-2.5 text-[11px] leading-relaxed whitespace-pre-wrap break-words"
              style={{ color: 'var(--text-2)' }}
            >
              {thoughtText}
            </div>
          ) : null}
        </div>
      ) : null}
      {cursorNoText && onFallbackCursorAgent ? (
        <div
          className="rounded-2xl border px-3 py-2 flex flex-col gap-1.5"
          style={{
            borderColor: 'var(--orange)',
            backgroundColor: 'var(--orange-soft)',
          }}
        >
          <div className="text-[10.5px]" style={{ color: 'var(--orange)' }}>
            当前 Cursor 通道没有返回正文。可改用 cursor-agent 通道新建会话继续；不会自动重放上一轮已执行的工具。
          </div>
          <button
            type="button"
            onClick={onFallbackCursorAgent}
            className="self-start inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-bold cursor-pointer"
            style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
          >
            改用 cursor-agent 新建会话
          </button>
        </div>
      ) : null}
      <CodeTurnSummary
        events={events}
        live={live}
        endedAt={endedAt}
        onLoadEvent={onLoadEvent}
      />
    </div>
  );
}
