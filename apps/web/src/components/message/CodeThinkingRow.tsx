/**
 * CodeThinkingRow（apps/web）
 * 职责：执行中只显示一行思考首句 +「正在思考」；结束后折成「已思考（×N）」，
 * 点开才读取完整思考。不把思考拼进正文，不按 delta 显示条数。
 */
import { useMemo, useState } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import type { CodeMessageEventItem } from '@nbot/shared';
import type { NBotApiClient } from '../../lib/api';
import { thoughtPreview } from '../../lib/codeWorkLog';
import { normalizeLegacyEvents } from '../../lib/codeEvents';
import { ReasoningDetail } from './ReasoningDetail';

export function CodeThinkingRow({
  api,
  sessionId,
  events,
  live = false,
  streamingThought = '',
  visible = true,
}: {
  api: NBotApiClient;
  sessionId: string;
  events: CodeMessageEventItem[];
  live?: boolean;
  streamingThought?: string;
  visible?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const reasoningItems = useMemo(
    () =>
      normalizeLegacyEvents(events).filter(
        (event) => event.kind === 'thought' && (event.detail ?? '').trim()
      ),
    [events]
  );
  if (!visible) return null;

  const count = reasoningItems.reduce(
    (total, item) => total + (item.eventCount ?? 1),
    0
  );
  const preview =
    thoughtPreview(streamingThought) ||
    thoughtPreview(reasoningItems[0]?.detail ?? '');
  if (!live && reasoningItems.length === 0) return null;

  const expandable = !live && reasoningItems.length > 0;

  return (
    <section className="code-thinking" aria-label="思考过程">
      <button
        type="button"
        className="code-thinking-toggle"
        aria-expanded={expandable ? open : undefined}
        onClick={() => {
          if (expandable) setOpen((value) => !value);
        }}
      >
        <span className="code-thinking-chevron">
          {expandable ? (
            open ? (
              <ChevronDown size={13} />
            ) : (
              <ChevronRight size={13} />
            )
          ) : null}
        </span>
        <span className="code-thinking-brain">
          <Brain size={14} />
        </span>
        <span
          className={`code-thinking-preview${live ? ' shimmer' : ''}`}
          title={preview}
        >
          {preview || (live ? '正在思考' : '')}
        </span>
        <span className="code-thinking-status">
          {live ? '正在思考' : `已思考（×${count}）`}
        </span>
      </button>
      {expandable && open ? (
        <div className="code-thinking-detail">
          <ReasoningDetail
            api={api}
            sessionId={sessionId}
            items={reasoningItems}
          />
        </div>
      ) : null}
    </section>
  );
}
