/**
 * Code 流式事件归一（apps/web）
 * 职责：
 * 1) 兼容旧消息：把相邻的 thought 碎块合并为一条 reasoning，避免「思考过程（N 条）」；
 * 2) 实时流：按 itemId + offset 校验增量，乱序/丢包时不盲拼，交给 done 后重拉。
 */
import type { CodeMessageEventItem } from '@nbot/shared';

/** 相邻 thought 碎块合并；新消息已合并时保持原样，避免重复计数 */
export function normalizeLegacyEvents(
  events: CodeMessageEventItem[]
): CodeMessageEventItem[] {
  const result: CodeMessageEventItem[] = [];
  for (const raw of events) {
    if (!raw || raw.kind !== 'thought') {
      result.push(raw);
      continue;
    }
    const detail = (raw.detail ?? '').trim();
    if (!detail) continue;
    const previous = result[result.length - 1];
    const canMerge =
      previous?.kind === 'thought' &&
      (previous.providerItemId ?? null) === (raw.providerItemId ?? null) &&
      (previous.runId ?? null) === (raw.runId ?? null);
    if (!canMerge) {
      result.push(toThoughtItem(raw, detail));
      continue;
    }
    const merged = mergeThoughtItem(previous, raw, detail);
    result[result.length - 1] = merged;
  }
  return result;
}

function toThoughtItem(
  raw: CodeMessageEventItem,
  detail: string
): CodeMessageEventItem {
  const eventId = raw.eventId;
  return {
    ...raw,
    itemType: 'reasoning',
    status: raw.status ?? 'completed',
    detail,
    eventIds: raw.eventIds ?? (eventId ? [eventId] : []),
    firstEventId:
      raw.firstEventId ?? raw.eventIds?.[0] ?? eventId ?? undefined,
    lastEventId:
      raw.lastEventId ??
      raw.eventIds?.[raw.eventIds.length - 1] ??
      eventId ??
      undefined,
    eventCount: raw.eventCount ?? 1,
  };
}

function mergeThoughtItem(
  previous: CodeMessageEventItem,
  next: CodeMessageEventItem,
  nextDetail: string
): CodeMessageEventItem {
  const previousDetail = (previous.detail ?? '').trim();
  const mergedDetail = previousDetail
    ? nextDetail.startsWith(previousDetail)
      ? nextDetail
      : `${previousDetail}${nextDetail}`
    : nextDetail;
  const nextEventIds = next.eventIds ?? (next.eventId ? [next.eventId] : []);
  const eventIds = [...(previous.eventIds ?? []), ...nextEventIds].slice(0, 20);
  return {
    ...previous,
    itemType: 'reasoning',
    status: 'completed',
    detail: mergedDetail,
    truncated: Boolean(previous.truncated || next.truncated),
    eventIds,
    firstEventId:
      previous.firstEventId ??
      previous.eventIds?.[0] ??
      previous.eventId ??
      eventIds[0],
    lastEventId:
      next.lastEventId ??
      next.eventIds?.[next.eventIds.length - 1] ??
      next.eventId ??
      eventIds[eventIds.length - 1],
    eventCount: (previous.eventCount ?? 1) + (next.eventCount ?? 1),
  };
}

export interface StreamDeltaInput {
  content: string;
  itemId?: string | null;
  offset?: number;
}

export interface StreamTextState {
  /** 按首次出现顺序保存 itemId，最终正文按此顺序拼接 */
  order: string[];
  /** itemId -> 该条目已累计文本 */
  parts: Record<string, string>;
  /** 当前正在写入的 itemId */
  currentItemId?: string;
  /** 是否发生 offset 断层；done 后由消息接口重拉 */
  needsResync: boolean;
}

export function createStreamTextState(): StreamTextState {
  return { order: [], parts: {}, needsResync: false };
}

/** 把各 item 的文本按出现顺序拼成最终正文 */
export function streamTextOf(state: StreamTextState): string {
  return state.order.map((key) => state.parts[key] ?? '').join('');
}

/**
 * 应用一次 text 增量。
 * - offset 按 itemId 分别累计：同一 item 内必须匹配；
 * - itemId 变化且 offset=0 时视为新段落，允许切换（OpenCode 多 text part）；
 * - 没有 offset（旧 Worker）直接追加到当前 item；
 * - 真正断层时保留 needsResync，done 后重拉，不盲拼。
 */
export function applyStreamTextPart(
  state: StreamTextState,
  delta: StreamDeltaInput
): StreamTextState {
  if (state.needsResync) return state;
  const key = delta.itemId ?? state.currentItemId ?? '__default__';
  const current = state.parts[key] ?? '';
  if (delta.offset !== undefined && current.length !== delta.offset) {
    return { ...state, needsResync: true };
  }
  const order = state.order.includes(key) ? state.order : [...state.order, key];
  return {
    order,
    parts: { ...state.parts, [key]: current + delta.content },
    currentItemId: key,
    needsResync: false,
  };
}

/** 把多个 thought 原文按 seq 拼接；兼容「累计全文」型 provider */
export function joinThoughtChunks(chunks: string[]): string {
  let text = '';
  for (const chunk of chunks) {
    if (!chunk) continue;
    if (text && chunk.startsWith(text)) {
      text = chunk;
      continue;
    }
    text += chunk;
  }
  return text;
}
