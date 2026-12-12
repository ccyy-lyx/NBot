import { describe, expect, it } from 'vitest';
import {
  clearAgentSession,
  isAgentTurnBusy,
  SINGLE_ACTIVE_TURN_AGENTS,
} from '../src/runtime/agentConcurrency.js';

describe('B2-2 agy 单活动轮次', () => {
  it('同一 agy 会话可重入，另一个 agy 会话被拒绝', () => {
    const active = new Map<string, string>();
    expect(isAgentTurnBusy(active, 'agy', 's1')).toBe(false);
    active.set('agy', 's1');
    expect(isAgentTurnBusy(active, 'agy', 's1')).toBe(false);
    expect(isAgentTurnBusy(active, 'agy', 's2')).toBe(true);
  });

  it('其他 Agent 不受单活动轮次限制', () => {
    const active = new Map<string, string>([['agy', 's1']]);
    expect(isAgentTurnBusy(active, 'codex', 's2')).toBe(false);
    expect(SINGLE_ACTIVE_TURN_AGENTS.has('codex')).toBe(false);
  });

  it('按会话清理归属，不影响其他 Agent', () => {
    const active = new Map<string, string>([
      ['agy', 's1'],
      ['codex', 's2'],
    ]);
    clearAgentSession(active, 's1');
    expect(active.has('agy')).toBe(false);
    expect(active.get('codex')).toBe('s2');
  });
});
