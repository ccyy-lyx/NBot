/**
 * B2-2：按 Agent 的并发策略（packages/worker）
 * agy 共享登录与 app-data-dir，同机只允许一个活动轮次；
 * 锁带 turnId，旧轮次收尾不得清掉同会话新轮次的锁。
 */
export const SINGLE_ACTIVE_TURN_AGENTS = new Set(['agy']);

export interface AgentTurnLock {
  agentId: string;
  sessionId: string;
  turnId: string;
  startedAt: number;
  lastHeartbeatAt: number;
}

export function isAgentTurnBusy(
  activeSessions: Map<string, AgentTurnLock>,
  agentId: string,
  sessionId: string
): boolean {
  if (!SINGLE_ACTIVE_TURN_AGENTS.has(agentId)) return false;
  const active = activeSessions.get(agentId);
  return Boolean(active && active.sessionId !== sessionId);
}

/**
 * 获取活动轮次锁。
 * - 其他 Agent：直接放行，不写锁；
 * - 同 Agent 空闲：写入锁；
 * - 同 Agent 被其他会话占用：拒绝；
 * - 同 Agent 同会话（替换旧轮次）：写入新 turnId，旧轮次释放时不会误删。
 */
export function acquireAgentTurn(
  activeSessions: Map<string, AgentTurnLock>,
  agentId: string,
  sessionId: string,
  turnId: string,
  now = Date.now()
): boolean {
  if (!SINGLE_ACTIVE_TURN_AGENTS.has(agentId)) return true;
  const active = activeSessions.get(agentId);
  if (active && active.sessionId !== sessionId) return false;
  activeSessions.set(agentId, {
    agentId,
    sessionId,
    turnId,
    startedAt: now,
    lastHeartbeatAt: now,
  });
  return true;
}

/** 只有 turnId 匹配才释放；旧轮次的 finally 不得清掉新轮次或其他会话的锁 */
export function releaseAgentTurn(
  activeSessions: Map<string, AgentTurnLock>,
  agentId: string,
  turnId: string
): boolean {
  const active = activeSessions.get(agentId);
  if (!active || active.turnId !== turnId) return false;
  activeSessions.delete(agentId);
  return true;
}

/** 停止/断线按会话清理；返回被清理的锁，便于上报 idle */
export function clearAgentSession(
  activeSessions: Map<string, AgentTurnLock>,
  sessionId: string
): AgentTurnLock[] {
  const cleared: AgentTurnLock[] = [];
  for (const [agentId, lock] of activeSessions) {
    if (lock.sessionId === sessionId) {
      cleared.push(lock);
      activeSessions.delete(agentId);
    }
  }
  return cleared;
}

/** 心跳更新所有活动锁，返回最新快照 */
export function touchAgentHeartbeat(
  activeSessions: Map<string, AgentTurnLock>,
  now = Date.now()
): AgentTurnLock[] {
  const locks: AgentTurnLock[] = [];
  for (const lock of activeSessions.values()) {
    lock.lastHeartbeatAt = now;
    locks.push(lock);
  }
  return locks;
}
