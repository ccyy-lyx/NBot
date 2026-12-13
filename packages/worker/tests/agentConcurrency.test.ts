import { describe, expect, it } from 'vitest';
import {
  acquireAgentTurn,
  clearAgentSession,
  releaseAgentTurn,
  SINGLE_ACTIVE_TURN_AGENTS,
  touchAgentHeartbeat,
  type AgentTurnLock,
} from '../src/runtime/agentConcurrency.js';

function lock(
  agentId: string,
  sessionId: string,
  turnId: string,
  now = 1
): AgentTurnLock {
  return {
    agentId,
    sessionId,
    turnId,
    startedAt: now,
    lastHeartbeatAt: now,
  };
}

describe('B2-2 agy 单活动轮次', () => {
  it('同 Agent 不同会话被拒绝，同会话替换写入新 turnId', () => {
    const active = new Map<string, AgentTurnLock>();
    expect(acquireAgentTurn(active, 'agy', 's1', 't1')).toBe(true);
    expect(acquireAgentTurn(active, 'agy', 's2', 't2')).toBe(false);
    expect(acquireAgentTurn(active, 'agy', 's1', 't3')).toBe(true);
    expect(active.get('agy')?.turnId).toBe('t3');
  });

  it('其他 Agent 不受单活动轮次限制', () => {
    const active = new Map<string, AgentTurnLock>();
    expect(acquireAgentTurn(active, 'codex', 's2', 't1')).toBe(true);
    expect(active.has('codex')).toBe(false);
    expect(SINGLE_ACTIVE_TURN_AGENTS.has('codex')).toBe(false);
  });

  it('旧 turnId 不得清掉同会话新锁', () => {
    const active = new Map<string, AgentTurnLock>([
      ['agy', lock('agy', 's1', 'new')],
    ]);
    expect(releaseAgentTurn(active, 'agy', 'old')).toBe(false);
    expect(active.get('agy')?.turnId).toBe('new');
    expect(releaseAgentTurn(active, 'agy', 'new')).toBe(true);
    expect(active.has('agy')).toBe(false);
  });

  it('按会话清理归属并返回被清理的锁', () => {
    const active = new Map<string, AgentTurnLock>([
      ['agy', lock('agy', 's1', 't1')],
      ['codex', lock('codex', 's2', 't2')],
    ]);
    const cleared = clearAgentSession(active, 's1');
    expect(cleared.map((item) => item.sessionId)).toEqual(['s1']);
    expect(active.has('agy')).toBe(false);
    expect(active.get('codex')?.sessionId).toBe('s2');
  });

  it('心跳刷新所有活动锁的时间', () => {
    const active = new Map<string, AgentTurnLock>([
      ['agy', lock('agy', 's1', 't1', 100)],
    ]);
    const locks = touchAgentHeartbeat(active, 5000);
    expect(locks[0]?.lastHeartbeatAt).toBe(5000);
    expect(active.get('agy')?.lastHeartbeatAt).toBe(5000);
  });
});
