/**
 * B2-2 S3：单活动轮次 Agent 的 FIFO 等待队列（packages/worker）
 * 纯函数实现，便于单测；队列只在 Worker 内存，重启失效并明确提示重发。
 */
export const MAX_AGENT_QUEUE = 5;
export const AGENT_QUEUE_TTL_MS = 10 * 60_000;

export interface QueuedAgentTurn {
  queueId: string;
  agentId: string;
  sessionId: string;
  turnId: string;
  payload: Record<string, unknown>;
  clientMsgId: string | null;
  enqueuedAt: number;
}

export interface AgentQueuePruneResult {
  queue: QueuedAgentTurn[];
  expired: QueuedAgentTurn[];
}

export function pruneAgentQueue(
  queue: QueuedAgentTurn[],
  now = Date.now()
): AgentQueuePruneResult {
  const active: QueuedAgentTurn[] = [];
  const expired: QueuedAgentTurn[] = [];
  for (const item of queue) {
    if (now - item.enqueuedAt > AGENT_QUEUE_TTL_MS) expired.push(item);
    else active.push(item);
  }
  return { queue: active, expired };
}

export interface EnqueueAgentTurnResult {
  queue: QueuedAgentTurn[];
  position: number | null;
  reason: 'full' | 'duplicate' | null;
  expired: QueuedAgentTurn[];
}

/**
 * 入队规则：
 * - 先清理过期项；
 * - 同 session + clientMsgId 视为重复，返回原位置；
 * - 同 session 的新任务替换旧排队项（对齐「同会话旧轮次先中止」）；
 * - 最多 5 条，满时拒绝。
 */
export function enqueueAgentTurn(
  queue: QueuedAgentTurn[],
  item: QueuedAgentTurn,
  now = Date.now()
): EnqueueAgentTurnResult {
  const pruned = pruneAgentQueue(queue, now);
  let next = pruned.queue;
  const duplicateIndex =
    item.clientMsgId === null
      ? -1
      : next.findIndex(
          (existing) =>
            existing.sessionId === item.sessionId &&
            existing.clientMsgId === item.clientMsgId
        );
  if (duplicateIndex >= 0) {
    return {
      queue: next,
      position: duplicateIndex + 1,
      reason: 'duplicate',
      expired: pruned.expired,
    };
  }
  next = next.filter((existing) => existing.sessionId !== item.sessionId);
  if (next.length >= MAX_AGENT_QUEUE) {
    return {
      queue: next,
      position: null,
      reason: 'full',
      expired: pruned.expired,
    };
  }
  next = [...next, item];
  return {
    queue: next,
    position: next.length,
    reason: null,
    expired: pruned.expired,
  };
}

export function takeNextAgentTurn(
  queue: QueuedAgentTurn[],
  now = Date.now()
): {
  item: QueuedAgentTurn | null;
  queue: QueuedAgentTurn[];
  expired: QueuedAgentTurn[];
} {
  const pruned = pruneAgentQueue(queue, now);
  const [item, ...rest] = pruned.queue;
  return { item: item ?? null, queue: rest, expired: pruned.expired };
}

export function cancelQueuedAgentTurns(
  queue: QueuedAgentTurn[],
  sessionId: string
): {
  queue: QueuedAgentTurn[];
  removed: QueuedAgentTurn[];
} {
  const removed = queue.filter((item) => item.sessionId === sessionId);
  return {
    queue: queue.filter((item) => item.sessionId !== sessionId),
    removed,
  };
}

/** 队首之外某会话的当前排队位置；不存在返回 null */
export function agentQueuePosition(
  queue: QueuedAgentTurn[],
  sessionId: string
): { position: number; queueLength: number } | null {
  const index = queue.findIndex((item) => item.sessionId === sessionId);
  if (index < 0) return null;
  return { position: index + 1, queueLength: queue.length };
}
