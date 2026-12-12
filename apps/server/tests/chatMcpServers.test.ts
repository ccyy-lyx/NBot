import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { decryptSecret } from '../src/lib/crypto.js';
import {
  assertMcpUrlAllowed,
  createChatMcpServer,
  deleteChatMcpServer,
  listChatMcpServers,
  maskMcpToken,
  probeChatMcpServer,
  updateChatMcpServer,
} from '../src/services/chatMcpServers.js';

const MASTER_KEY = 'nbot-b14-mcp-master-key-32bytes!!';

async function createBase() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: MASTER_KEY,
    jwtSecret: 'nbot-b14-mcp-jwt-secret-32bytes!!',
    workerToken: 'nbot-b14-mcp-worker-token-2026!',
  });
  const owner = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO users (username, display_name, role)
     VALUES ('owner_b14_mcp', '主人', 'owner') RETURNING id`
  );
  return { bundle, ownerId: owner[0]!.id };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B1-4 Chat MCP 服务器配置', () => {
  it('校验出站地址：默认拒绝内网，显式允许后可用，元数据始终拒绝', async () => {
    await expect(
      assertMcpUrlAllowed('http://127.0.0.1:3000/mcp', false)
    ).rejects.toThrow(/内网/);
    await expect(
      assertMcpUrlAllowed('http://127.0.0.1:3000/mcp', true)
    ).resolves.toBeUndefined();
    await expect(
      assertMcpUrlAllowed('http://169.254.169.254/latest/meta-data', true)
    ).rejects.toThrow(/链路本地|元数据|CGNAT/);
    await expect(
      assertMcpUrlAllowed('https://8.8.8.8/mcp', false)
    ).resolves.toBeUndefined();
    await expect(
      assertMcpUrlAllowed('file:///etc/passwd', false)
    ).rejects.toThrow(/http/);
    await expect(
      assertMcpUrlAllowed('https://user:pass@8.8.8.8/mcp', false)
    ).rejects.toThrow(/用户名或密码/);
  });

  it('创建时加密令牌、只回显掩码，更新留空保持原令牌', async () => {
    const { bundle, ownerId } = await createBase();
    try {
      const created = await createChatMcpServer(
        bundle.dbContext,
        ownerId,
        {
          name: '笔记检索',
          url: 'https://8.8.8.8/mcp',
          token: 'secret-token',
          enabled: true,
          ownerOnly: true,
          allowedTools: [],
          allowPrivateNetwork: false,
        },
        MASTER_KEY
      );
      expect(created.tokenMask).toBe('••••oken');
      expect(created.lastProbeStatus).toBe('never');
      expect(created.tools).toEqual([]);

      const rows = await bundle.dbContext.query<{
        token_enc: string | null;
        token_mask: string | null;
      }>(
        'SELECT token_enc, token_mask FROM chat_mcp_servers WHERE id = $1',
        [created.id]
      );
      expect(rows[0]!.token_enc).not.toBe('secret-token');
      expect(decryptSecret(rows[0]!.token_enc!, MASTER_KEY)).toBe(
        'secret-token'
      );
      expect(rows[0]!.token_mask).toBe(maskMcpToken('secret-token'));

      const updated = await updateChatMcpServer(
        bundle.dbContext,
        created.id,
        { name: '笔记检索 2', enabled: false },
        MASTER_KEY
      );
      expect(updated?.name).toBe('笔记检索 2');
      expect(updated?.enabled).toBe(false);
      expect(updated?.tokenMask).toBe('••••oken');
      const afterUpdate = await bundle.dbContext.query<{ token_enc: string }>(
        'SELECT token_enc FROM chat_mcp_servers WHERE id = $1',
        [created.id]
      );
      expect(decryptSecret(afterUpdate[0]!.token_enc, MASTER_KEY)).toBe(
        'secret-token'
      );

      const cleared = await updateChatMcpServer(
        bundle.dbContext,
        created.id,
        { clearToken: true },
        MASTER_KEY
      );
      expect(cleared?.tokenMask).toBeNull();
      const afterClear = await bundle.dbContext.query<{
        token_enc: string | null;
      }>('SELECT token_enc FROM chat_mcp_servers WHERE id = $1', [created.id]);
      expect(afterClear[0]!.token_enc).toBeNull();

      expect((await listChatMcpServers(bundle.dbContext)).length).toBe(1);
      expect(await deleteChatMcpServer(bundle.dbContext, created.id)).toBe(
        true
      );
      expect(await deleteChatMcpServer(bundle.dbContext, created.id)).toBe(
        false
      );
    } finally {
      await bundle.app.close();
    }
  });

  it('同名服务器返回冲突', async () => {
    const { bundle, ownerId } = await createBase();
    try {
      const body = {
        name: '重复名称',
        url: 'https://8.8.8.8/mcp',
        enabled: true,
        ownerOnly: true,
        allowedTools: [],
        allowPrivateNetwork: false,
      };
      await createChatMcpServer(bundle.dbContext, ownerId, body, MASTER_KEY);
      await expect(
        createChatMcpServer(bundle.dbContext, ownerId, body, MASTER_KEY)
      ).rejects.toThrow(/同名/);
    } finally {
      await bundle.app.close();
    }
  });

  it('探测成功缓存只读工具；探测失败保留旧工具并记录脱敏错误', async () => {
    const { bundle, ownerId } = await createBase();
    try {
      const created = await createChatMcpServer(
        bundle.dbContext,
        ownerId,
        {
          name: '工具服务',
          url: 'https://8.8.8.8/mcp',
          enabled: true,
          ownerOnly: true,
          allowedTools: [],
          allowPrivateNetwork: false,
        },
        MASTER_KEY
      );

      const outbound = (
        body: unknown,
        sessionId?: string
      ): {
        status: number;
        headers: Record<string, string>;
        body: Buffer;
        finalUrl: string;
      } => ({
        status: 200,
        headers: {
          'content-type': 'application/json',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: Buffer.from(JSON.stringify(body), 'utf8'),
        finalUrl: 'https://mcp.example.com/mcp',
      });
      const responses = [
        outbound({ jsonrpc: '2.0', id: 1, result: {} }, 'session-1'),
        {
          status: 202,
          headers: {},
          body: Buffer.alloc(0),
          finalUrl: 'https://mcp.example.com/mcp',
        },
        outbound({
          jsonrpc: '2.0',
          id: 2,
          result: {
            tools: [
              {
                name: 'search_docs',
                description: '只读检索',
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'write_doc',
                description: '写入',
                inputSchema: { type: 'object' },
              },
            ],
          },
        }),
      ];
      let requestIndex = 0;
      const requestImpl = vi.fn(async () => {
        const response = responses[requestIndex];
        requestIndex += 1;
        if (!response) throw new Error('no more responses');
        return response;
      });

      const probed = await probeChatMcpServer(
        bundle.dbContext,
        created.id,
        MASTER_KEY,
        requestImpl
      );
      expect(probed?.lastProbeStatus).toBe('ok');
      expect(probed?.tools).toHaveLength(2);
      expect(probed?.tools[0]).toMatchObject({
        name: 'search_docs',
        readOnly: true,
      });
      expect(probed?.tools[1]).toMatchObject({
        name: 'write_doc',
        readOnly: false,
      });
      expect(requestImpl).toHaveBeenCalledTimes(3);

      const failedRequest = vi.fn(async () => {
        throw new Error('network down');
      });
      const failed = await probeChatMcpServer(
        bundle.dbContext,
        created.id,
        MASTER_KEY,
        failedRequest
      );
      expect(failed?.lastProbeStatus).toBe('error');
      expect(failed?.lastProbeError).toContain('network down');
      expect(failed?.tools).toHaveLength(2);

      const moved = await updateChatMcpServer(
        bundle.dbContext,
        created.id,
        { url: 'https://1.1.1.1/mcp' },
        MASTER_KEY
      );
      expect(moved?.url).toBe('https://1.1.1.1/mcp');
      expect(moved?.tools).toEqual([]);
      expect(moved?.lastProbeStatus).toBe('never');
    } finally {
      await bundle.app.close();
    }
  });

  it('未登录访问管理接口返回 401', async () => {
    const { bundle } = await createBase();
    try {
      const res = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/chat/mcp/servers',
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await bundle.app.close();
    }
  });
});
