import { describe, expect, it } from 'vitest';
import {
  AGENT_QUEUE_TTL_MS,
  agentQueuePosition,
  cancelQueuedAgentTurns,
  enqueueAgentTurn,
  MAX_AGENT_QUEUE,
  pruneAgentQueue,
  takeNextAgentTurn,
  type QueuedAgentTurn,
} from '../src/runtime/agentTurnQueue.js';

function item(
  sessionId: string,
  options: {
    agentId?: string;
    clientMsgId?: string | null;
    enqueuedAt?: number;
  } = {}
): QueuedAgentTurn {
  return {
    queueId: `q-${sessionId}`,
    agentId: options.agentId ?? 'agy',
    sessionId,
    turnId: `t-${sessionId}`,
    payload: { sessionId, prompt: sessionId },
    clientMsgId:
      options.clientMsgId === undefined ? `m-${sessionId}` : options.clientMsgId,
    enqueuedAt: options.enqueuedAt ?? 1000,
  };
}

describe('B2-2 S3 agy 等待队列', () => {
  it('FIFO 入队并返回 1 起始位置', () => {
    let queue: QueuedAgentTurn[] = [];
    const first = enqueueAgentTurn(queue, item('s1'), 1000);
    queue = first.queue;
    expect(first.position).toBe(1);
    const second = enqueueAgentTurn(queue, item('s2'), 1000);
    queue = second.queue;
    expect(second.position).toBe(2);
    expect(queue.map((entry) => entry.sessionId)).toEqual(['s1', 's2']);
  });

  it('同 session + clientMsgId 去重，返回原位置', () => {
    let queue = enqueueAgentTurn([], item('s1'), 1000).queue;
    queue = enqueueAgentTurn(queue, item('s2'), 1000).queue;
    const duplicate = enqueueAgentTurn(queue, item('s1'), 1000);
    expect(duplicate.reason).toBe('duplicate');
    expect(duplicate.position).toBe(1);
    expect(duplicate.queue).toHaveLength(2);
  });

  it('同会话新任务替换旧排队项，不占两个位置', () => {
    let queue = enqueueAgentTurn([], item('s1'), 1000).queue;
    queue = enqueueAgentTurn(queue, item('s2'), 1000).queue;
    const replaced = enqueueAgentTurn(
      queue,
      item('s1', { clientMsgId: 'm-new' }),
      1000
    );
    expect(replaced.queue.map((entry) => entry.clientMsgId)).toEqual([
      'm-s2',
      'm-new',
    ]);
    expect(replaced.position).toBe(2);
  });

  it('队列最多 5 条，第 6 条拒绝', () => {
    let queue: QueuedAgentTurn[] = [];
    for (let i = 0; i < MAX_AGENT_QUEUE; i += 1) {
      queue = enqueueAgentTurn(queue, item(`s${i}`), 1000).queue;
    }
    const full = enqueueAgentTurn(queue, item('s-extra'), 1000);
    expect(full.reason).toBe('full');
    expect(full.position).toBeNull();
    expect(full.queue).toHaveLength(MAX_AGENT_QUEUE);
  });

  it('过期项被清理并返回', () => {
    const now = 1000 + AGENT_QUEUE_TTL_MS + 1;
    const pruned = pruneAgentQueue(
      [item('s1', { enqueuedAt: 1000 }), item('s2', { enqueuedAt: now })],
      now
    );
    expect(pruned.expired.map((entry) => entry.sessionId)).toEqual(['s1']);
    expect(pruned.queue.map((entry) => entry.sessionId)).toEqual(['s2']);
  });

  it('取队首并清理过期项', () => {
    const now = 1000;
    const taken = takeNextAgentTurn(
      [
        item('s1', { enqueuedAt: now }),
        item('s2', { enqueuedAt: now }),
      ],
      now
    );
    expect(taken.item?.sessionId).toBe('s1');
    expect(taken.queue.map((entry) => entry.sessionId)).toEqual(['s2']);
  });

  it('按会话取消并返回被移除项', () => {
    const cancelled = cancelQueuedAgentTurns(
      [item('s1'), item('s2'), item('s1')],
      's1'
    );
    expect(cancelled.removed).toHaveLength(2);
    expect(cancelled.queue.map((entry) => entry.sessionId)).toEqual(['s2']);
  });

  it('查询某会话的排队位置', () => {
    const queue = [item('s1'), item('s2'), item('s3')];
    expect(agentQueuePosition(queue, 's2')).toEqual({
      position: 2,
      queueLength: 3,
    });
    expect(agentQueuePosition(queue, 's9')).toBeNull();
  });
});
