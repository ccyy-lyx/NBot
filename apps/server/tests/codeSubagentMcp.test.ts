import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { signSubagentToken } from '../src/services/subagentToken.js';

const MASTER_KEY = 'nbot-b21-mcp-master-key-32bytes!';

async function setup() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: MASTER_KEY,
    jwtSecret: 'nbot-b21-mcp-jwt-secret-32bytes!',
    workerToken: 'nbot-b21-mcp-worker-token-2026!',
  });
  const nodeId = randomUUID();
  const projectId = randomUUID();
  const parentId = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
     VALUES ($1, 'primary-pc', 'test-pc', 'win32', TRUE)`,
    [nodeId]
  );
  await bundle.dbContext.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, 'demo', $3)`,
    [projectId, nodeId, `D:/nbot-b21-mcp/${projectId}`]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_sessions
       (id, project_id, agent_id, title, status, permission_mode, runtime_kind)
     VALUES ($1, $2, 'codex', '父会话', 'running', 'approval', 'acp')`,
    [parentId, projectId]
  );
  return { bundle, nodeId, projectId, parentId };
}

function tokenFor(sessionId: string, cid = 'parent-cid', ttl = 60_000) {
  return signSubagentToken(MASTER_KEY, {
    sid: sessionId,
    cid,
    expiresAt: Date.now() + ttl,
  });
}

describe('B2-1 S3 nbot-code MCP delegate_task', () => {
  it('提供 initialize / tools/list / tools/call，并幂等创建子任务', async () => {
    const fixture = await setup();
    try {
      const token = tokenFor(fixture.parentId);
      const headers = { authorization: `Bearer ${token}` };

      const init = await fixture.bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/mcp',
        headers,
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26' },
        },
      });
      expect(init.statusCode).toBe(200);
      expect(init.json().result.serverInfo.name).toBe('nbot-code');

      const list = await fixture.bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/mcp',
        headers,
        payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      });
      const tools = list.json().result.tools as Array<Record<string, unknown>>;
      expect(tools.map((tool) => tool.name)).toEqual(['delegate_task']);
      const schema = tools[0].inputSchema as {
        properties: Record<string, { enum?: string[] }>;
      };
      expect(schema.properties.role?.enum).toEqual(['worker', 'reviewer']);
      expect(schema.properties.reviewOfSessionId).toBeTruthy();

      const call = await fixture.bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/mcp',
        headers,
        payload: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: {
              prompt: '分析这三个文件的差异',
              title: '分析差异',
              permissionMode: 'full',
            },
          },
        },
      });
      expect(call.statusCode).toBe(200);
      const content = call.json().result;
      expect(content.isError).toBe(false);
      const created = JSON.parse(content.content[0].text) as {
        childSessionId: string;
        runId: string;
        status: string;
      };
      expect(created.status).toBe('queued');

      const childRows = await fixture.bundle.dbContext.query<{
        parent_session_id: string;
        permission_mode: string;
      }>(
        `SELECT parent_session_id, permission_mode FROM code_sessions WHERE id = $1`,
        [created.childSessionId]
      );
      expect(childRows[0]).toMatchObject({
        parent_session_id: fixture.parentId,
        permission_mode: 'approval',
      });

      const again = await fixture.bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/mcp',
        headers,
        payload: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: {
              prompt: '分析这三个文件的差异',
              title: '分析差异',
              permissionMode: 'full',
            },
          },
        },
      });
      const againCreated = JSON.parse(
        again.json().result.content[0].text
      ) as { childSessionId: string; runId: string };
      expect(againCreated.childSessionId).toBe(created.childSessionId);
      expect(againCreated.runId).toBe(created.runId);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('拒绝无效 token 与不在运行中的父会话', async () => {
    const fixture = await setup();
    try {
      const unauthorized = await fixture.bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/mcp',
        headers: { authorization: 'Bearer invalid' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      expect(unauthorized.statusCode).toBe(401);

      const expired = signSubagentToken(MASTER_KEY, {
        sid: fixture.parentId,
        cid: 'parent-cid',
        expiresAt: Date.now() - 1000,
      });
      const expiredRes = await fixture.bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/mcp',
        headers: { authorization: `Bearer ${expired}` },
        payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      });
      expect(expiredRes.statusCode).toBe(401);

      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'idle' WHERE id = $1`,
        [fixture.parentId]
      );
      const token = tokenFor(fixture.parentId);
      const call = await fixture.bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/mcp',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: { prompt: '不应创建' },
          },
        },
      });
      expect(call.statusCode).toBe(200);
      expect(call.json().result.isError).toBe(true);
      const children = await fixture.bundle.dbContext.query<{ id: string }>(
        `SELECT id FROM code_sessions WHERE parent_session_id = $1`,
        [fixture.parentId]
      );
      expect(children).toHaveLength(0);
    } finally {
      await fixture.bundle.close();
    }
  });
});
