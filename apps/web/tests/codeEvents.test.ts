import { describe, expect, it } from 'vitest';
import type { CodeMessageEventItem } from '@nbot/shared';
import {
  applyStreamDelta,
  joinThoughtChunks,
  normalizeLegacyEvents,
} from '../src/lib/codeEvents';

const base = '2026-12-10T10:00:00.000Z';
const thought = (
  detail: string,
  extra: Partial<CodeMessageEventItem> = {}
): CodeMessageEventItem => ({
  kind: 'thought',
  eventId: extra.eventId ?? `e-${detail}`,
  detail,
  timestamp: base,
  ...extra,
});

describe('Code 流式事件归一', () => {
  it('把相邻 thought 碎块合并为一条，并统计原始条数', () => {
    const events = [
      thought('先看目录', { eventId: 'a', providerItemId: 'p1' }),
      thought('再跑测试', { eventId: 'b', providerItemId: 'p1' }),
      thought('定位失败分支', { eventId: 'c', providerItemId: 'p1' }),
    ];
    const merged = normalizeLegacyEvents(events);
    expect(merged).toHaveLength(1);
    expect(merged[0].kind).toBe('thought');
    expect(merged[0].itemType).toBe('reasoning');
    expect(merged[0].detail).toBe('先看目录\n再跑测试\n定位失败分支');
    expect(merged[0].eventCount).toBe(3);
    expect(merged[0].eventIds).toEqual(['a', 'b', 'c']);
    expect(merged[0].firstEventId).toBe('a');
    expect(merged[0].lastEventId).toBe('c');
  });

  it('providerItemId 或 runId 不同则不合并', () => {
    const merged = normalizeLegacyEvents([
      thought('第一段', { eventId: 'a', providerItemId: 'p1', runId: 'r1' }),
      thought('第二段', { eventId: 'b', providerItemId: 'p2', runId: 'r1' }),
      thought('第三段', { eventId: 'c', providerItemId: 'p1', runId: 'r2' }),
    ]);
    expect(merged).toHaveLength(3);
  });

  it('工具事件会打断思考合并，空 detail 被忽略', () => {
    const merged = normalizeLegacyEvents([
      thought('第一段', { eventId: 'a', providerItemId: 'p1' }),
      {
        kind: 'tool_call',
        eventId: 'tool-1',
        detail: 'npm test',
        timestamp: base,
      },
      thought('第二段', { eventId: 'b', providerItemId: 'p1' }),
      thought('   ', { eventId: 'empty' }),
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[0].kind).toBe('thought');
    expect(merged[1].kind).toBe('tool_call');
    expect(merged[2].kind).toBe('thought');
  });

  it('已经合并过的新消息不会重复计数', () => {
    const merged = normalizeLegacyEvents([
      thought('完整思考', {
        eventId: 'a',
        eventCount: 12,
        eventIds: ['a', 'b'],
        firstEventId: 'a',
        lastEventId: 'b',
        itemType: 'reasoning',
      }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].eventCount).toBe(12);
    expect(merged[0].eventIds).toEqual(['a', 'b']);
  });
});

describe('applyStreamDelta', () => {
  it('没有 offset 时按旧逻辑追加', () => {
    expect(applyStreamDelta('你好', undefined, { content: '，世界' })).toEqual({
      text: '你好，世界',
      itemId: undefined,
      needsResync: false,
    });
  });

  it('offset 匹配时追加并记录 itemId', () => {
    expect(
      applyStreamDelta('你好', 'p1', {
        content: '世界',
        itemId: 'p1',
        offset: 2,
      })
    ).toEqual({ text: '你好世界', itemId: 'p1', needsResync: false });
  });

  it('offset 不匹配或 itemId 变化时不追加，标记 resync', () => {
    expect(
      applyStreamDelta('你好', 'p1', {
        content: '世界',
        itemId: 'p1',
        offset: 1,
      })
    ).toEqual({ text: '你好', itemId: 'p1', needsResync: true });
    expect(
      applyStreamDelta('你好', 'p1', {
        content: '世界',
        itemId: 'p2',
        offset: 2,
      })
    ).toEqual({ text: '你好', itemId: 'p1', needsResync: true });
  });
});

describe('joinThoughtChunks', () => {
  it('拼接增量文本', () => {
    expect(joinThoughtChunks(['先看', '目录', '再跑测试'])).toBe(
      '先看目录再跑测试'
    );
  });

  it('兼容累计全文型 provider', () => {
    expect(joinThoughtChunks(['先看', '先看目录', '先看目录再跑测试'])).toBe(
      '先看目录再跑测试'
    );
  });
});
