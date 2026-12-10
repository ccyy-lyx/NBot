/**
 * ReasoningDetail（apps/web）
 * 职责：展开「已思考」时按事件 ID / 轮次 / provider 条目读取完整思考；
 * 读取上限 256KB；失败给重试，不把预览当完整内容。
 */
import { useCallback, useEffect, useState } from 'react';
import type { CodeMessageEventItem } from '@nbot/shared';
import type { NBotApiClient } from '../../lib/api';
import { joinThoughtChunks } from '../../lib/codeEvents';
import { MessageMarkdown } from './MessageMarkdown';

const MAX_REASONING_BYTES = 256 * 1024;

export function ReasoningDetail({
  api,
  sessionId,
  items,
}: {
  api: NBotApiClient;
  sessionId: string;
  items: CodeMessageEventItem[];
}) {
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setTruncated(items.some((item) => item.truncated));
    try {
      const chunks: string[] = [];
      const encoder = new TextEncoder();
      let bytes = 0;
      const append = (value: string | undefined) => {
        if (!value || bytes >= MAX_REASONING_BYTES) return;
        const available = MAX_REASONING_BYTES - bytes;
        let used = 0;
        let end = 0;
        for (const char of value) {
          const size = encoder.encode(char).length;
          if (used + size > available) break;
          used += size;
          end += char.length;
        }
        const slice = value.slice(0, end);
        chunks.push(slice);
        bytes += used;
        if (end < value.length) setTruncated(true);
      };

      for (const [index, item] of items.entries()) {
        if (bytes >= MAX_REASONING_BYTES) {
          setTruncated(true);
          break;
        }
        if (index > 0) append('\n\n');
        const eventIds = item.eventIds ?? [];
        const needsFullRange =
          (item.eventCount ?? 0) > eventIds.length;
        if (!needsFullRange && eventIds.length > 0) {
          for (const eventId of eventIds) {
            if (bytes >= MAX_REASONING_BYTES) break;
            const replay = await api.getCodeSessionEvent(sessionId, eventId);
            append(replay.items[0]?.content);
          }
          continue;
        }
        if (item.runId && item.providerItemId) {
          let afterSeq = 0;
          while (bytes < MAX_REASONING_BYTES) {
            const replay = await api.listCodeSessionEvents(
              sessionId,
              afterSeq,
              500,
              {
                kind: 'thought',
                runId: item.runId,
                providerItemId: item.providerItemId,
              }
            );
            for (const event of replay.items) append(event.content);
            if (!replay.hasMore || replay.items.length === 0) break;
            afterSeq = replay.lastSeq;
          }
          continue;
        }
        if (item.firstEventId) {
          const first = await api.getCodeSessionEvent(
            sessionId,
            item.firstEventId
          );
          const firstEvent = first.items[0];
          if (firstEvent) {
            append(firstEvent.content);
            let afterSeq = firstEvent.seq;
            while (bytes < MAX_REASONING_BYTES) {
              const replay = await api.listCodeSessionEvents(
                sessionId,
                afterSeq,
                500,
                { kind: 'thought' }
              );
              for (const event of replay.items) {
                if (item.lastEventId && event.eventId === item.lastEventId) {
                  append(event.content);
                  afterSeq = replay.lastSeq;
                  break;
                }
                append(event.content);
              }
              if (!replay.hasMore || replay.items.length === 0) break;
              afterSeq = replay.lastSeq;
            }
          }
          continue;
        }
        if (eventIds.length > 0) {
          for (const eventId of eventIds) {
            if (bytes >= MAX_REASONING_BYTES) break;
            const replay = await api.getCodeSessionEvent(sessionId, eventId);
            append(replay.items[0]?.content);
          }
          continue;
        }
        append(item.detail);
      }

      const joined = joinThoughtChunks(chunks);
      setText(joined.trim() || items.map((item) => item.detail).join('\n\n'));
    } catch (err) {
      setError(
        err instanceof Error ? err.message : '读取完整思考失败，请重试'
      );
    } finally {
      setLoading(false);
    }
  }, [api, items, sessionId]);

  useEffect(() => {
    void load();
  }, [load, retrySeq]);

  return (
    <div className="reasoning-detail">
      {loading ? (
        <div className="reasoning-status">正在读取完整思考…</div>
      ) : error ? (
        <div className="reasoning-status reasoning-error">
          <span>{error}</span>
          <button type="button" onClick={() => setRetrySeq((value) => value + 1)}>
            重试
          </button>
        </div>
      ) : (
        <>
          <MessageMarkdown text={text} />
          {truncated ? (
            <div className="reasoning-status">思考过长，已截断到 256KB。</div>
          ) : null}
        </>
      )}
    </div>
  );
}
