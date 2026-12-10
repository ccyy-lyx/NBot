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
}: {
  events: CodeMessageEventItem[];
  live?: boolean;
  endedAt?: string;
  onLoadEvent?: (eventId: string) => Promise<CodeStreamEventDto | null>;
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
      <CodeTurnSummary
        events={events}
        live={live}
        endedAt={endedAt}
        onLoadEvent={onLoadEvent}
      />
    </div>
  );
}
