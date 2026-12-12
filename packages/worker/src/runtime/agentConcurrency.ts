/**
 * B2-2：按 Agent 的并发策略（packages/worker）
 * agy 共享登录与 app-data-dir，同机只允许一个活动轮次；
 * 其他 Agent 暂不限制，保持现有同目录多会话并行。
 */
export const SINGLE_ACTIVE_TURN_AGENTS = new Set(['agy']);

export function isAgentTurnBusy(
  activeSessions: Map<string, string>,
  agentId: string,
  sessionId: string
): boolean {
  if (!SINGLE_ACTIVE_TURN_AGENTS.has(agentId)) return false;
  const active = activeSessions.get(agentId);
  return Boolean(active && active !== sessionId);
}

export function clearAgentSession(
  activeSessions: Map<string, string>,
  sessionId: string
): void {
  for (const [agentId, activeSessionId] of activeSessions) {
    if (activeSessionId === sessionId) activeSessions.delete(agentId);
  }
}
