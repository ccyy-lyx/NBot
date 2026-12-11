/**
 * Agent 事件归一（packages/worker）
 * 职责：把各 provider 的原始通知映射为统一 AgentEvent，并保证 eventId 在重发时稳定；
 * 游标 seq 由 Hub 落库事务分配，Worker 不生成 seq。
 */
import crypto from 'node:crypto';
import type { AgentEvent, AgentEventKind } from './types.js';

const EVENT_KIND_SET = new Set<AgentEventKind>([
  'text',
  'thought',
  'tool_call',
  'diff',
  'done',
  'error',
  'plan',
  'usage',
  'question',
  'subagent',
  'approval_request',
  'capability_update',
  'status',
]);

/** 生成稳定事件 ID（同一次采集内不重复；重发时沿用） */
export function createEventId(prefix = 'evt'): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** 判断事件类别是否受支持；未知类别按 tool_call 诊断保留，避免吞事件 */
export function normalizeEventKind(kind: string): AgentEventKind {
  return EVENT_KIND_SET.has(kind as AgentEventKind)
    ? (kind as AgentEventKind)
    : 'tool_call';
}

/** 归一单条原始事件：缺 eventId 时生成，限制内容长度防爆库 */
export function normalizeAgentEvent(
  raw: Omit<Partial<AgentEvent>, 'kind'> & { kind: string; content?: string },
  context: { runId?: string; providerItemId?: string; parentId?: string } = {}
): AgentEvent {
  const rawContent =
    typeof raw.content === 'string' ? raw.content : undefined;
  const rawDiffText =
    typeof raw.diffText === 'string' ? raw.diffText : undefined;
  return {
    eventId: raw.eventId ?? createEventId(),
    kind: normalizeEventKind(raw.kind),
    content: rawContent ? rawContent.slice(0, 64 * 1024) : undefined,
    title: raw.title,
    targetPath: raw.targetPath,
    diffText: rawDiffText ? rawDiffText.slice(0, 256 * 1024) : undefined,
    commandText: raw.commandText,
    payload: raw.payload,
    runId: raw.runId ?? context.runId ?? null,
    providerItemId: raw.providerItemId ?? context.providerItemId ?? null,
    parentId: raw.parentId ?? context.parentId ?? null,
    ...(rawContent && rawContent.length > 64 * 1024
      ? { fullContent: rawContent }
      : {}),
    ...(rawDiffText && rawDiffText.length > 256 * 1024
      ? { fullDiffText: rawDiffText }
      : {}),
  };
}

/** 事件去重器：同 eventId 只产出一份（用于原生历史重放与实时流重叠） */
export class EventDedupe {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  constructor(private readonly maxEntries = 5000) {}

  public accept(eventId: string): boolean {
    if (this.seen.has(eventId)) return false;
    this.seen.add(eventId);
    this.order.push(eventId);
    if (this.order.length > this.maxEntries) {
      const oldest = this.order.shift();
      if (oldest) this.seen.delete(oldest);
    }
    return true;
  }

  public reset(): void {
    this.seen.clear();
    this.order.length = 0;
  }
}
