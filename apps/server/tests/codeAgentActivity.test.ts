import { describe, expect, it } from 'vitest';
import type { CodeAgentActivityDto } from '@nbot/shared';
import { createApp } from '../src/app.js';

describe('B2-2 agy 活动锁 Hub 状态', () => {
  it('收到 running 后保存活动会话，收到 idle 后清空', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-b22-activity-master-key-32!',
      jwtSecret: 'nbot-b22-activity-jwt-secret-32!',
      workerToken: 'nbot-b22-activity-worker-token!',
    });
    try {
      const hub = bundle.workerHub as unknown as {
        online: boolean;
        handleAgentActivity(payload: Record<string, unknown>): void;
        sweepStaleAgentActivities(now?: number): void;
        getAgentActivities(): CodeAgentActivityDto[];
      };
      hub.online = true;
      hub.handleAgentActivity({
        agentId: 'agy',
        sessionId: '11111111-1111-4111-8111-111111111111',
        state: 'running',
        startedAt: '2026-12-12T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-12T00:00:15.000Z',
        queueLength: 0,
      });
      const running = hub.getAgentActivities();
      expect(running).toHaveLength(1);
      expect(running[0]).toMatchObject({
        agentId: 'agy',
        sessionId: '11111111-1111-4111-8111-111111111111',
        state: 'running',
      });

      hub.sweepStaleAgentActivities(Date.now() + 60_000);
      expect(hub.getAgentActivities()[0]?.state).toBe('stale');

      hub.handleAgentActivity({
        agentId: 'agy',
        sessionId: '11111111-1111-4111-8111-111111111111',
        state: 'idle',
      });
      expect(hub.getAgentActivities()).toEqual([]);
    } finally {
      await bundle.app.close();
    }
  });

  it('未登录访问活动快照返回 401', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      jwtSecret: 'nbot-b22-activity-jwt-secret-32!',
      workerToken: 'nbot-b22-activity-worker-token!',
    });
    try {
      const res = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/agent-activity',
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await bundle.app.close();
    }
  });
});
