import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { buildMemoryContext } from '../src/services/memoryContext.js';
import { MemoryExtractor } from '../src/services/memoryExtractor.js';

/** Mock LLM 服务：捕获每次发出的真实 messages 系统提示词，并支持模拟提炼模型超时与成功提取 */
function startCaptureLlm() {
  const capturedPayloads: Array<{
    model: string;
    messages: Array<{ role: string; content: string }>;
  }> = [];
  let extractBehavior: 'ok' | 'timeout' = 'ok';

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    capturedPayloads.push(body);

    if (body.model === 'extract-free-model') {
      if (extractBehavior === 'timeout') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        req.once('close', () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  { tier: 'shared', content: '备用钥匙在玄关鞋柜第二层棕色盒子里' },
                ]),
              },
            },
          ],
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '推荐淮扬菜（清炖狮子头），避开海鲜。',
            },
          },
        ],
      })
    );
  });

  return new Promise<{
    baseUrl: string;
    capturedPayloads: typeof capturedPayloads;
    setExtractBehavior: (b: 'ok' | 'timeout') => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        capturedPayloads,
        setExtractBehavior: (b) => {
          extractBehavior = b;
        },
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

describe('S5 三层家人记忆存储、AI 对话层隐私硬隔离与后台静默提炼验证', () => {
  const testMasterKey = 'nbot-s5-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-s5-test-jwt-secret-32bytes!';

  // 场景：完整覆盖黄金成功样例 1 与 D-03 分权边界 + 后台静默提炼成功与超时降级
  it('家庭群物理排除全部私密记忆、单聊绝不串读他人私密、D-03 严格分权、提炼推送与超时不中断聊天', async () => {
    const mock = await startCaptureLlm();
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
    });

    try {
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');

      // 初始化主人 + 邀请伴侣
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s5',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;
      const ownerId: string = ownerRes.json().data.user.id;

      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partnerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invRes.json().data.code,
          displayName: '伴侣',
          username: 'partner',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      const partnerToken: string = partnerRes.json().data.accessToken;
      const partnerId: string = partnerRes.json().data.user.id;

      // 配置对话模型与免费提炼模型路由
      const provRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: 'MockLLM',
          kind: 'openai_compat',
          baseUrl: mock.baseUrl,
          apiKey: 'sk-mock-s5-key-123456',
          models: ['chat-main', 'extract-free-model'],
        },
      });
      const providerId: string = provRes.json().data.id;
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { purpose: 'chat_default', providerId, modelName: 'chat-main' },
      });
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          purpose: 'memory_extract',
          providerId,
          modelName: 'extract-free-model',
        },
      });

      // 创建开放助手与私密助手
      const sharedBotRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: '家庭生活助理',
          avatarColor: 'teal',
          systemPrompt: '你是家庭生活助理。',
          visibility: 'family_shared',
        },
      });
      const sharedBotId: string = sharedBotRes.json().data.id;

      const privateBotRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: '个人技术助手',
          avatarColor: 'purple',
          systemPrompt: '你是主人的技术助手。',
          visibility: 'owner_only',
        },
      });
      const privateBotId: string = privateBotRes.json().data.id;

      // 写入三层黄金测试记忆
      const partnerPrivRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          tier: 'private',
          content: '打算下周偷偷给主人买一块手表作为惊喜',
        },
      });
      expect(partnerPrivRes.statusCode).toBe(201);
      const partnerPrivId: string = partnerPrivRes.json().data.id;

      const ownerPrivRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          tier: 'private',
          ownerUserId: ownerId,
          content: '主人偏好极简代码审查',
        },
      });
      const ownerPrivId: string = ownerPrivRes.json().data.id;

      await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          tier: 'shared',
          content: '妈妈对海鲜过敏',
        },
      });

      const ownerBotMemRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          tier: 'bot',
          botId: privateBotId,
          content: '仅主人技术助手专属：默认使用 ARM64 镜像',
        },
      });
      const ownerBotMemId: string = ownerBotMemRes.json().data.id;

      // 1. 直接验证 buildMemoryContext 家庭群绝对隔离：含「妈妈对海鲜过敏」，privateItems 恒为 [] 且 0 泄露「手表」与私密助手记忆
      const groupCtx = await buildMemoryContext(bundle.dbContext, {
        conversation: { id: 'group-id', kind: 'group' },
        senderUserId: ownerId,
        targetBot: { id: sharedBotId, visibility: 'family_shared' },
      });
      expect(groupCtx.privateItems).toEqual([]);
      expect(groupCtx.sharedItems.join(' ')).toContain('妈妈对海鲜过敏');
      expect(groupCtx.promptText).toContain('妈妈对海鲜过敏');
      expect(groupCtx.promptText).not.toContain('手表');
      expect(groupCtx.promptText).not.toContain('极简代码审查');
      expect(groupCtx.promptText).not.toContain('ARM64');

      // 2. 主人单聊开放助手：包含主人私密 + 共享，绝不含伴侣「手表」私密记忆
      const ownerDmRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { kind: 'dm', title: '家庭生活助理', botIds: [sharedBotId] },
      });
      const ownerDmId: string = ownerDmRes.json().data.id;

      // 建立 WS 监听验证后台提炼自动推送 memory.extracted 轻提示
      const ownerWsEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const ws = new WebSocket(`${wsBase}/ws/client`);
      ws.on('message', (d) => ownerWsEvents.push(JSON.parse(String(d))));
      await new Promise<void>((resolve) => {
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'auth', token: ownerToken }));
          resolve();
        });
      });
      // 等真实 ws.connected 回执再继续，避免高负载下固定睡眠不足导致鉴权未完成、推送漏收。
      await vi.waitFor(() => {
        expect(ownerWsEvents.some((e) => e.type === 'ws.connected')).toBe(true);
      }, { timeout: 5000 });

      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${ownerDmId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '推荐周末带妈妈聚餐的菜系，另外家里备用钥匙放鞋柜第二层了',
          clientMsgId: 's5-dm-1',
        },
      });
      await bundle.activeDmStreams.waitForIdle(ownerDmId);
      await bundle.memoryExtractor.waitForIdle();
      // 提炼在 waitForIdle 前已发出推送；回环 WS 帧投递受事件循环调度影响，改为条件等待后再断言。
      await vi.waitFor(() => {
        expect(ownerWsEvents.some((e) => e.type === 'memory.extracted')).toBe(true);
      }, { timeout: 5000 });

      // 核查实际发给对话大模型的系统提示词
      const chatReq = mock.capturedPayloads.find((p) => p.model === 'chat-main');
      expect(chatReq).toBeDefined();
      const sysPrompt = chatReq!.messages.find((m) => m.role === 'system')?.content ?? '';
      expect(sysPrompt).toContain('妈妈对海鲜过敏');
      expect(sysPrompt).toContain('主人偏好极简代码审查');
      expect(sysPrompt).not.toContain('手表');
      expect(sysPrompt).not.toContain('ARM64');

      // 验证后台提炼自动落库并推 memory.extracted 轻提示
      expect(ownerWsEvents.some((e) => e.type === 'memory.extracted')).toBe(true);

      // 3. D-03 分权硬校验：伴侣只见本人私密 + 家庭共享；越权查/改/删主人私密或 bot 层一律 403
      const partnerMems = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(partnerMems.statusCode).toBe(200);
      const partnerTexts = (
        partnerMems.json().data.items as Array<{ content: string }>
      ).map((x) => x.content);
      expect(partnerTexts).toContain('打算下周偷偷给主人买一块手表作为惊喜');
      expect(partnerTexts).toContain('妈妈对海鲜过敏');
      expect(partnerTexts).not.toContain('主人偏好极简代码审查');
      expect(partnerTexts).not.toContain('仅主人技术助手专属：默认使用 ARM64 镜像');

      expect(
        (
          await bundle.app.inject({
            method: 'GET',
            url: '/api/v1/memories?tier=bot',
            headers: { authorization: `Bearer ${partnerToken}` },
          })
        ).statusCode
      ).toBe(403);

      expect(
        (
          await bundle.app.inject({
            method: 'DELETE',
            url: `/api/v1/memories/${ownerPrivId}`,
            headers: { authorization: `Bearer ${partnerToken}` },
          })
        ).statusCode
      ).toBe(403);

      expect(
        (
          await bundle.app.inject({
            method: 'PATCH',
            url: `/api/v1/memories/${ownerBotMemId}`,
            headers: { authorization: `Bearer ${partnerToken}` },
            payload: { content: '越权篡改' },
          })
        ).statusCode
      ).toBe(403);

      // 4. 主人全局纠偏权：可查看并修改伴侣私密记忆并立即生效
      const ownerAllMems = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/memories?ownerUserId=${partnerId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(ownerAllMems.statusCode).toBe(200);
      expect(ownerAllMems.json().data.items[0].id).toBe(partnerPrivId);

      const ownerEditPartnerMem = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/memories/${partnerPrivId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '打算下周偷偷给主人买一块机械手表作为惊喜' },
      });
      expect(ownerEditPartnerMem.statusCode).toBe(200);
      expect(ownerEditPartnerMem.json().data.content).toContain('机械手表');

      // 5. 模拟 memory_extract 模型超时：绝不抛错、不打断聊天、记录 lastError
      mock.setExtractBehavior('timeout');
      const shortExtractor = new MemoryExtractor({
        dbContext: bundle.dbContext,
        clientHub: bundle.clientHub,
        logger: bundle.app.log,
        masterKey: testMasterKey,
        timeoutMs: 100,
      });
      shortExtractor.enqueue({
        conversation: {
          id: ownerDmId,
          kind: 'dm',
          title: '家庭生活助理',
          created_by: ownerId,
          group_mode: 'A',
          coordinator_bot_id: null,
          max_rounds: 5,
          provider_id: null,
          model_name: null,
          title_source: 'auto',
          title_generated_at: null,
          archived_at: null,
          created_at: new Date(),
          updated_at: new Date(),
        },
        senderUserId: ownerId,
        botId: sharedBotId,
        userMessageId: '00000000-0000-0000-0000-000000000001',
        userContent: '超时测试',
        assistantContent: '测试回复',
      });
      await shortExtractor.waitForIdle();
      expect(shortExtractor.lastError).toBeTruthy();

      // 6. 验证 /api/v1/profiles CRUD（含饮食忌口与生日纪念日 importantDates）写入并即时注入 buildMemoryContext
      const profileUpdate = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/profiles/${partnerId}`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          nickname: '小美',
          dietaryNotes: '不吃香菜与海鲜',
          preferences: '喜欢清淡淮扬菜',
          habits: '周末爱看电影',
          importantDates: [{ label: '生日', date: '05-18' }],
        },
      });
      expect(profileUpdate.statusCode).toBe(200);
      expect(profileUpdate.json().data.importantDates).toEqual([
        { label: '生日', date: '05-18' },
      ]);

      const profileList = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/profiles',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(profileList.statusCode).toBe(200);
      const partnerProfile = (
        profileList.json().data.items as Array<{
          userId: string;
          dietaryNotes: string;
          importantDates: Array<{ label: string; date: string }>;
        }>
      ).find((p) => p.userId === partnerId);
      expect(partnerProfile?.dietaryNotes).toContain('不吃香菜');
      expect(partnerProfile?.importantDates).toEqual([
        { label: '生日', date: '05-18' },
      ]);

      const groupCtxWithProfile = await buildMemoryContext(bundle.dbContext, {
        conversation: { id: 'group-id-2', kind: 'group' },
        senderUserId: ownerId,
        targetBot: { id: sharedBotId, visibility: 'family_shared' },
      });
      expect(groupCtxWithProfile.promptText).toContain('不吃香菜与海鲜');
      expect(groupCtxWithProfile.promptText).toContain('生日(05-18)');

      // 7. 验证 PATCH 收窄记忆范围（shared -> private）时，失权伴侣 WS 仅收到 action='deleted' 撤回通知（不泄露修改后敏感正文）
      const partnerWsEvents: Array<{
        type: string;
        payload: Record<string, unknown>;
      }> = [];
      const partnerWs = new WebSocket(`${wsBase}/ws/client`);
      partnerWs.on('message', (d) => partnerWsEvents.push(JSON.parse(String(d))));
      await new Promise<void>((resolve) => {
        partnerWs.once('open', () => {
          partnerWs.send(JSON.stringify({ type: 'auth', token: partnerToken }));
          resolve();
        });
      });
      await new Promise((r) => setTimeout(r, 60));

      const narrowMemRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { tier: 'shared', content: '原本共享的周末安排' },
      });
      const narrowMemId: string = narrowMemRes.json().data.id;
      await new Promise((r) => setTimeout(r, 40));
      partnerWsEvents.length = 0;

      const narrowed = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/memories/${narrowMemId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          tier: 'private',
          ownerUserId: ownerId,
          content: '主人绝密惊喜方案',
        },
      });
      expect(narrowed.statusCode).toBe(200);
      await new Promise((r) => setTimeout(r, 60));

      const revokeEv = partnerWsEvents.find(
        (e) =>
          e.type === 'memory.updated' &&
          e.payload.memoryId === narrowMemId &&
          e.payload.action === 'deleted'
      );
      expect(revokeEv).toBeDefined();
      expect(JSON.stringify(partnerWsEvents)).not.toContain('主人绝密惊喜方案');

      // 8. 验证 DELETE 记忆后立即从 buildMemoryContext 与查询接口消失，且外键不存在返回 404
      const missingUserRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          tier: 'private',
          ownerUserId: '99999999-9999-4999-8999-999999999999',
          content: '无效成员测试',
        },
      });
      expect(missingUserRes.statusCode).toBe(404);

      const delRes = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/memories/${ownerPrivId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(delRes.statusCode).toBe(200);

      const ctxAfterDel = await buildMemoryContext(bundle.dbContext, {
        conversation: { id: ownerDmId, kind: 'dm' },
        senderUserId: ownerId,
        targetBot: { id: sharedBotId, visibility: 'family_shared' },
      });
      expect(ctxAfterDel.promptText).not.toContain('极简代码审查');

      // 9. 验证移除家人选择 purge 时彻底清空该成员的个人私密记忆（不残留）
      const removePartner = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/family/members/${partnerId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { dataPolicy: 'purge' },
      });
      expect(removePartner.statusCode).toBe(200);

      const remainPartnerPriv = await bundle.dbContext.query<{ id: string }>(
        `SELECT id FROM memories WHERE owner_user_id = $1 AND tier = 'private' AND deleted_at IS NULL`,
        [partnerId]
      );
      expect(remainPartnerPriv).toHaveLength(0);

      partnerWs.close();
      ws.close();
    } finally {
      await bundle.close();
      await mock.close();
    }
  });

  // 场景：双端在线时后台提炼出个人私密记忆，仅向归属人推送 memory.extracted，绝不推送给其他在线家人
  it('后台提炼 private 记忆仅推送给归属人 WS，其他在线家人 WS 0 泄露', async () => {
    const privateExtractServer = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // 消费请求体
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  { tier: 'private', content: '下周偷偷准备结婚纪念日惊喜戒指' },
                ]),
              },
            },
          ],
        })
      );
    });
    const mockBaseUrl = await new Promise<string>((resolve) => {
      privateExtractServer.listen(0, '127.0.0.1', () => {
        const addr = privateExtractServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve(`http://127.0.0.1:${port}/v1`);
      });
    });

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
    });

    try {
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');

      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_ws_priv',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;

      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partnerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invRes.json().data.code,
          displayName: '伴侣',
          username: 'partner_web',
          password: 'Family#2026',
          deviceType: 'web',
        },
      });
      const partnerToken: string = partnerRes.json().data.accessToken;

      const provRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: 'PrivMock',
          kind: 'openai_compat',
          baseUrl: mockBaseUrl,
          apiKey: 'sk-priv-ws-test-1234',
          models: ['chat-main', 'extract-priv'],
        },
      });
      const providerId: string = provRes.json().data.id;
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { purpose: 'chat_default', providerId, modelName: 'chat-main' },
      });
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          purpose: 'memory_extract',
          providerId,
          modelName: 'extract-priv',
        },
      });

      const botRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: '家庭助理',
          avatarColor: 'teal',
          systemPrompt: '你是家庭助理。',
          visibility: 'family_shared',
        },
      });
      const botId: string = botRes.json().data.id;

      const dmRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { kind: 'dm', title: '家庭助理', botIds: [botId] },
      });
      const dmId: string = dmRes.json().data.id;

      const ownerEvs: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const partnerEvs: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const ownerWs = new WebSocket(`${wsBase}/ws/client`);
      const partnerWs = new WebSocket(`${wsBase}/ws/client`);
      ownerWs.on('message', (d) => ownerEvs.push(JSON.parse(String(d))));
      partnerWs.on('message', (d) => partnerEvs.push(JSON.parse(String(d))));
      await Promise.all([
        new Promise<void>((r) =>
          ownerWs.once('open', () => {
            ownerWs.send(JSON.stringify({ type: 'auth', token: ownerToken }));
            r();
          })
        ),
        new Promise<void>((r) =>
          partnerWs.once('open', () => {
            partnerWs.send(JSON.stringify({ type: 'auth', token: partnerToken }));
            r();
          })
        ),
      ]);
      // 两端都等真实 ws.connected 回执再发消息，避免高负载下固定睡眠不足导致鉴权未完成、推送漏收。
      await vi.waitFor(() => {
        expect(ownerEvs.some((e) => e.type === 'ws.connected')).toBe(true);
        expect(partnerEvs.some((e) => e.type === 'ws.connected')).toBe(true);
      }, { timeout: 5000 });

      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          content: '帮我记住下周偷偷买纪念日戒指',
          clientMsgId: 'priv-ws-1',
        },
      });
      await bundle.activeDmStreams.waitForIdle(dmId);
      await bundle.memoryExtractor.waitForIdle();
      // 归属人已收到真实推送后再留出短观察窗，确认其他在线家人连接没有收到任何对应帧。
      await vi.waitFor(() => {
        expect(
          ownerEvs.some(
            (e) =>
              e.type === 'memory.extracted' &&
              JSON.stringify(e.payload).includes('惊喜戒指')
          )
        ).toBe(true);
      }, { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 100));

      expect(
        ownerEvs.some(
          (e) =>
            e.type === 'memory.extracted' &&
            JSON.stringify(e.payload).includes('惊喜戒指')
        )
      ).toBe(true);
      expect(
        partnerEvs.some((e) => e.type === 'memory.extracted')
      ).toBe(false);
      expect(JSON.stringify(partnerEvs)).not.toContain('惊喜戒指');

      ownerWs.close();
      partnerWs.close();
    } finally {
      await bundle.close();
      await new Promise<void>((r) => {
        privateExtractServer.closeAllConnections();
        privateExtractServer.close(() => r());
      });
    }
  });
});
