import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkerRuntime, type CodingAgentAdapter } from '@nbot/worker';
import { createApp } from '../src/app.js';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 5000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('等待条件超时');
}

describe('S1 原生适配器底座：迁移、能力接口、会话绑定与持久事件游标', () => {
  const testMasterKey = 'nbot-s1-test-master-key-32bytes!!';
  const testJwtSecret = 'nbot-s1-test-jwt-secret-32bytes!!';
  const testWorkerToken = 'nbot-s1-worker-secret-token-2026!';

  it('0015 迁移可用、旧会话保持 acp、能力接口三态、事件 seq 单调且重发不重复', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-s1-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    const captured: Array<{ prompt: string; sessionId: string }> = [];
    const mockAdapter: CodingAgentAdapter = {
      id: 'codex',
      displayName: 'Codex',
      preferredTransport: 'acp',
      async detect() {
        return {
          id: 'codex',
          name: 'Codex',
          ready: true,
          version: 'mock-1.0',
          transport: 'acp',
        };
      },
      async *runTurn(ctx) {
        captured.push({ prompt: ctx.prompt, sessionId: ctx.sessionId });
        yield { kind: 'thought', content: '分析中' };
        yield { kind: 'text', content: `收到：${ctx.rawUserPrompt}` };
        yield {
          kind: 'done',
          content: `完成：${ctx.rawUserPrompt}`,
          externalSessionRef: 'codex-thread-1',
        };
      },
    };

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      workerToken: testWorkerToken,
    });
    let workerRuntime: ReturnType<typeof createWorkerRuntime> | null = null;

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s1',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;
      const auth = { authorization: `Bearer ${ownerToken}` };

      // 0015 新列/新表必须真实存在
      const columns = await bundle.dbContext.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'code_sessions'`
      );
      const names = columns.map((c) => c.column_name);
      expect(names).toContain('runtime_kind');
      expect(names).toContain('provider_meta');
      expect(names).toContain('requested_permission_mode');
      const eventsTable = await bundle.dbContext.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_name IN ('code_session_events','code_questions')`
      );
      expect(eventsTable.map((t) => t.table_name).sort()).toEqual([
        'code_questions',
        'code_session_events',
      ]);

      // 历史会话模拟：直接插入缺省 runtime_kind 的行，必须回显 acp
      const nodeRows = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform, online)
         VALUES ('primary-pc', 'dev-pc', 'win32', FALSE) RETURNING id`
      );
      const projectRows = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
         VALUES ($1, 'demo', $2) RETURNING id`,
        [nodeRows[0].id, demoRepo]
      );
      const legacy = await bundle.dbContext.query<{ id: string; runtime_kind: string }>(
        `INSERT INTO code_sessions (project_id, agent_id, title)
         VALUES ($1, 'claude', '历史会话') RETURNING id, runtime_kind`,
        [projectRows[0].id]
      );
      expect(legacy[0].runtime_kind).toBe('acp');

      // 能力接口：owner 可查、非法 Agent 400、家人 403；离线时返回默认 + 原因
      const capsRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/agents/codex/capabilities',
        headers: auth,
      });
      expect(capsRes.statusCode).toBe(200);
      expect(capsRes.json().data.agentId).toBe('codex');
      expect(capsRes.json().data.source).toBe('default');
      expect(String(capsRes.json().data.reason)).toContain('离线');
      expect(
        (
          await bundle.app.inject({
            method: 'GET',
            url: '/api/v1/code/agents/unknown/capabilities',
            headers: auth,
          })
        ).statusCode
      ).toBe(400);

      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: auth,
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partnerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invRes.json().data.code,
          displayName: '伴侣',
          username: 'partner_s1',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      const partnerToken: string = partnerRes.json().data.accessToken;
      expect(
        (
          await bundle.app.inject({
            method: 'GET',
            url: '/api/v1/code/agents/codex/capabilities',
            headers: { authorization: `Bearer ${partnerToken}` },
          })
        ).statusCode
      ).toBe(403);

      // 启动 Mock Worker，创建会话并跑通一轮
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');
      workerRuntime = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: testWorkerToken,
        nodeKey: 'primary-pc',
        authorizedDirs: [demoRepo],
        adapterOverrides: { codex: mockAdapter },
      });
      await workerRuntime.start();
      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return res.json().data.online ? true : null;
      });

      const createRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: { projectId: projectRows[0].id, agentId: 'codex' },
      });
      expect(createRes.statusCode).toBe(201);
      const session = createRes.json().data;
      expect(session.runtimeKind).toBe('codex-app-server');

      const sendRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${session.id}/messages`,
        headers: auth,
        payload: { content: '第一轮', clientMsgId: 's1-msg-1' },
      });
      expect(sendRes.statusCode).toBe(201);

      const idle = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/sessions',
          headers: auth,
        });
        const row = res
          .json()
          .data.items.find((s: { id: string }) => s.id === session.id);
        return row?.status === 'idle' ? row : null;
      });
      expect(idle.externalSessionRef).toBe('codex-thread-1');
      expect(captured.length).toBe(1);

      // 持久事件：seq 从 1 单调递增，包含 done，且 eventId 无重复
      const eventsRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${session.id}/events?afterSeq=0`,
        headers: auth,
      });
      expect(eventsRes.statusCode).toBe(200);
      const replay = eventsRes.json().data;
      expect(replay.items.length).toBeGreaterThan(0);
      const seqs = replay.items.map((e: { seq: number }) => e.seq);
      expect(seqs[0]).toBe(1);
      for (let i = 1; i < seqs.length; i += 1) {
        expect(seqs[i]).toBe(seqs[i - 1] + 1);
      }
      expect(
        replay.items.some((e: { kind: string }) => e.kind === 'done')
      ).toBe(true);

      const dupes = await bundle.dbContext.query<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT event_id FROM code_session_events
           WHERE code_session_id = $1
           GROUP BY event_id HAVING COUNT(*) > 1
         ) t`,
        [session.id]
      );
      expect(Number(dupes[0].cnt)).toBe(0);

      // 增量补拉：afterSeq 只返回其后事件
      const afterRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${session.id}/events?afterSeq=${replay.lastSeq - 1}`,
        headers: auth,
      });
      expect(afterRes.json().data.items.length).toBe(1);
    } finally {
      await workerRuntime?.stop();
      await bundle.app.close();
    }
  }, 30000);
});
