import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  assertPublicUrl,
  isPrivateAddress,
  requestOutbound,
  withOutboundDeadline,
} from '../src/services/outboundGuard.js';
import { writeLocalFileFailureNotice } from '../src/routes/conversations.js';
import { assertMcpUrlAllowed } from '../src/services/chatMcpServers.js';

async function setup() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-r3-security-master-key-32bytes!',
    jwtSecret: 'nbot-r3-security-jwt-secret-32bytes!',
    workerToken: 'nbot-r3-security-worker-token-2026!',
  });
  const nodeId = randomUUID();
  const projectId = randomUUID();
  const sessionId = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
     VALUES ($1, 'primary-pc', 'test-pc', 'win32', TRUE)`,
    [nodeId]
  );
  await bundle.dbContext.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, 'demo', $3)`,
    [projectId, nodeId, `D:/r3/${projectId}`]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_sessions
       (id, project_id, agent_id, title, status, permission_mode, active_run_id)
     VALUES ($1, $2, 'codex', 'R3', 'running', 'approval', 'r3-security-run')`,
    [sessionId, projectId]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id)
       VALUES ($1, $2, 'r3-security-run')`, [sessionId, nodeId]
  );
  const hub = bundle.workerHub as unknown as {
    online: boolean;
    connectionState: string;
    nodeId: string;
    nodeKey: string;
    socket: { readyState: number; send(raw: string): void; close(...args: unknown[]): void };
    handleCodeStream(payload: Record<string, unknown>): Promise<void>;
  };
  hub.online = true;
  hub.connectionState = 'online';
  hub.nodeId = nodeId;
  hub.nodeKey = 'primary-pc';
  hub.socket = { readyState: 1, send: () => undefined, close: () => undefined };
  return { bundle, sessionId, hub };
}

describe('R3 出站与 Provider 安全', () => {
  it('完整分类 IPv4/IPv6 非公网地址', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '100.64.0.1',
      '169.254.169.254',
      '172.20.1.1',
      '192.168.1.1',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
    ]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    expect(isPrivateAddress('::ffff:93.184.216.34')).toBe(false);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2001:4860:4860::8888')).toBe(false);
  });

  it('R6/E-B01 允许内网时仍硬拦截链路本地与云元数据的等价写法', async () => {
    for (const url of [
      'http://169.254.169.254',
      'http://[fe80::1]',
      'http://[febf::1]',
      'http://[fd00:0ec2:0:0::0254]',
      'http://[::ffff:a9fe:a9fe]',
      'http://[::ffff:169.254.169.254]',
      'http://100.64.0.1',
      'http://[::ffff:100.64.0.1]',
      'http://[::ffff:6440:0001]',
      'http://224.0.0.1',
      'http://[::ffff:224.0.0.1]',
      'http://240.0.0.1',
      'http://[::ffff:f000:0001]',
    ]) {
      await expect(assertPublicUrl(new URL(url), true)).rejects.toThrow(
        /链路本地|元数据/
      );
      await expect(assertMcpUrlAllowed(url, true)).rejects.toThrow(
        /链路本地|元数据/
      );
    }
  });

  it('允许内网开关遵循边界，云元数据始终拒绝，0 重定向直接拒绝', async () => {
    await expect(assertPublicUrl(new URL('http://localhost:9'), false)).rejects.toThrow(
      /内网/
    );
    await expect(
      assertPublicUrl(new URL('http://localhost:9'), true)
    ).resolves.toBeTruthy();
    await expect(
      assertPublicUrl(new URL('http://metadata.google.internal'), true)
    ).rejects.toThrow(/元数据/);
    await expect(
      assertPublicUrl(new URL('http://169.254.169.254'), true)
    ).rejects.toThrow(/链路本地|元数据/);
    await expect(
      assertPublicUrl(new URL('http://[fe80::1]'), true)
    ).rejects.toThrow(/链路本地|元数据/);

    const server = http.createServer((_req, res) => {
      res.writeHead(302, { Location: '/next' });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port =
      typeof address === 'object' && address ? address.port : 0;
    try {
      await expect(
        requestOutbound(`http://127.0.0.1:${port}/`, {
          maxBytes: 1000,
          timeoutMs: 2000,
          maxRedirects: 0,
          allowPrivateNetwork: true,
        })
      ).rejects.toThrow(/禁止重定向/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('响应流超限时立即中止连接', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write(Buffer.alloc(2048, 0x61));
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(Buffer.alloc(2048, 0x62));
      }, 5);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port =
      typeof address === 'object' && address ? address.port : 0;
    try {
      await expect(
        requestOutbound(`http://127.0.0.1:${port}/`, {
          maxBytes: 4096,
          timeoutMs: 5000,
          allowPrivateNetwork: true,
        })
      ).rejects.toThrow(/上限/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('未声明字段与敏感值不进入事件表、消息摘要和广播', async () => {
    const { bundle, sessionId, hub } = await setup();
    try {
      const broadcasts: Array<Record<string, unknown>> = [];
      const clientHub = bundle.clientHub as unknown as {
        broadcastToRole: (
          role: string,
          type: string,
          payload: Record<string, unknown>
        ) => void;
      };
      const original = clientHub.broadcastToRole.bind(clientHub);
      clientHub.broadcastToRole = (role, type, payload) => {
        broadcasts.push(payload);
        original(role, type, payload);
      };
      await hub.handleCodeStream({
        sessionId,
        runId: 'r3-security-run',
        eventId: 'r3-tool-1',
        kind: 'tool_call',
        content: '调用工具',
        commandText: 'curl -H "Authorization: Bearer sk-live-abcd"',
        payload: {
          tool: {
            kind: 'mcp',
            name: 'search',
            status: 'completed',
            argumentsPreview: 'Bearer sk-live-abcd',
            resultPreview: 'ghp_1234567890abcdef',
            rawExtraPayload: 'sk-hidden-raw',
            customHeader: 'Bearer hidden',
          },
          rawExtraPayload: 'sk-hidden-top',
          customHeader: 'Bearer hidden-top',
        },
      });
      await hub.handleCodeStream({
        sessionId,
        runId: 'r3-security-run',
        eventId: 'r3-done-1',
        kind: 'done',
        content: '完成',
      });
      const events = await bundle.dbContext.query<{
        payload: Record<string, unknown>;
      }>(
        `SELECT payload FROM code_session_events
          WHERE code_session_id = $1 AND event_id = 'r3-tool-1'`,
        [sessionId]
      );
      const eventText = JSON.stringify(events[0]?.payload ?? {});
      expect(eventText).not.toContain('sk-live-abcd');
      expect(eventText).not.toContain('ghp_1234567890abcdef');
      expect(eventText).not.toContain('sk-hidden-raw');
      expect(eventText).not.toContain('sk-hidden-top');
      expect(eventText).not.toContain('rawExtraPayload');
      expect(eventText).not.toContain('customHeader');

      const messages = await bundle.dbContext.query<{
        events_json: Array<Record<string, unknown>>;
      }>(
        `SELECT events_json FROM code_messages
          WHERE code_session_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [sessionId]
      );
      const messageText = JSON.stringify(messages[0]?.events_json ?? []);
      expect(messageText).not.toContain('sk-live-abcd');
      expect(messageText).not.toContain('ghp_1234567890abcdef');
      expect(messageText).not.toContain('rawExtraPayload');
      expect(messageText).not.toContain('customHeader');
      expect(JSON.stringify(broadcasts)).not.toContain('sk-live-abcd');
      expect(JSON.stringify(broadcasts)).not.toContain('rawExtraPayload');
    } finally {
      await bundle.close();
    }
  });

  it('多字节长字段的单项摘要 JSON UTF-8 字节严格 ≤ 8192', async () => {
    const { bundle, sessionId, hub } = await setup();
    try {
      await hub.handleCodeStream({
        sessionId,
        runId: 'r3-security-run',
        eventId: 'r3-big-1',
        kind: 'tool_call',
        content: '长内容',
        title: '标'.repeat(5000),
        diffText: '中'.repeat(20000),
        payload: {
          tool: {
            kind: 'mcp',
            name: 'big',
            status: 'completed',
            argumentsPreview: '多'.repeat(6000),
            resultPreview: '字'.repeat(6000),
          },
        },
      });
      await hub.handleCodeStream({
        sessionId,
        runId: 'r3-security-run',
        eventId: 'r3-big-done',
        kind: 'done',
        content: '完成',
      });
      const messages = await bundle.dbContext.query<{
        events_json: Array<Record<string, unknown>>;
      }>(
        `SELECT events_json FROM code_messages
          WHERE code_session_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [sessionId]
      );
      const items = messages[0]?.events_json ?? [];
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        expect(Buffer.byteLength(JSON.stringify(item), 'utf8')).toBeLessThanOrEqual(
          8192
        );
      }
    } finally {
      await bundle.close();
    }
  });

  it('慢速 DNS/解析步骤受整次总截止时间约束', async () => {
    await expect(
      withOutboundDeadline(
        new Promise(() => undefined),
        80
      )
    ).rejects.toMatchObject({ code: 'OUTBOUND_TIMEOUT' });
  });

  it('慢速滴流响应触发整次总截止时间', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write('a');
      }, 50);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port =
      typeof address === 'object' && address ? address.port : 0;
    try {
      await expect(
        requestOutbound(`http://127.0.0.1:${port}/`, {
          maxBytes: 100_000,
          timeoutMs: 200,
          allowPrivateNetwork: true,
        })
      ).rejects.toThrow(/超时/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('本机文件读取失败确定性落 system 消息并广播', async () => {
    const { bundle } = await setup();
    try {
      const owner = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO users (username, display_name, role)
         VALUES ('r3_read_owner', '主人', 'owner') RETURNING id`
      );
      const conversation = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO conversations (kind, title, created_by)
         VALUES ('dm', 'R3 读取', $1) RETURNING id`,
        [owner[0]!.id]
      );
      const conversationId = conversation[0]!.id;
      const broadcasts: Array<Record<string, unknown>> = [];
      await writeLocalFileFailureNotice(
        bundle.dbContext,
        {
          sendToUsers: (_ids, type, payload) => {
            broadcasts.push({ type, ...payload });
          },
        },
        {
          conversationId,
          memberUserIds: [owner[0]!.id],
          error: '目标电脑离线，暂时无法读取本机文件',
        }
      );
      const rows = await bundle.dbContext.query<{
        sender_type: string;
        content: string;
      }>(
        `SELECT sender_type, content FROM chat_messages
          WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [conversationId]
      );
      expect(rows[0]).toMatchObject({ sender_type: 'system' });
      expect(rows[0].content).toContain('本机文件读取失败');
      expect(rows[0].content).toContain('目标电脑离线');
      expect(broadcasts[0]).toMatchObject({
        type: 'chat.message',
        conversationId,
      });
      expect(
        (broadcasts[0]?.message as { content?: string } | undefined)?.content
      ).toContain('本机文件读取失败');
    } finally {
      await bundle.close();
    }
  });
});
