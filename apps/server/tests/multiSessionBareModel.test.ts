import http from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  IMAGE_ONLY_PLACEHOLDER,
  type ConversationMemberSummary,
} from '@nbot/shared';
import { createApp } from '../src/app.js';
import {
  buildProvisionalTitle,
  sanitizeConversationForViewer,
  type ConversationRow,
} from '../src/routes/conversations.js';
import { sanitizeConversationTitle } from '../src/services/conversationTitle.js';

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** 本地 Mock 上游：同一 /chat/completions 按 model 区分对话、记忆提炼与标题生成 */
function startMockUpstream() {
  const payloads: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url?.includes('/chat/completions')) {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = {};
      }
      payloads.push(body);
      const messages = Array.isArray(body.messages)
        ? (body.messages as Array<{ role?: string; content?: unknown }>)
        : [];
      const systemText =
        typeof messages[0]?.content === 'string' ? messages[0].content : '';
      const model = typeof body.model === 'string' ? body.model : '';

      let reply = '收到，我来回答。';
      if (model === 'extract-free') {
        reply = systemText.includes('会话标题生成器')
          ? '周末聚餐推荐'
          : '[]';
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise<{
    baseUrl: string;
    payloads: Array<Record<string, unknown>>;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        payloads,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

describe('M7 多会话、裸模型与家人模型白名单', () => {
  it('临时标题取前 20 字，纯图片会话叫「图片对话」', () => {
    expect(buildProvisionalTitle('今天晚饭吃什么', false)).toBe('今天晚饭吃什么');
    expect(
      buildProvisionalTitle('一二三四五六七八九十一二三四五六七八九十二三', false)
    ).toBe('一二三四五六七八九十一二三四五六七八九十');
    expect(buildProvisionalTitle(IMAGE_ONLY_PLACEHOLDER, true)).toBe(
      '图片对话'
    );
    expect(sanitizeConversationTitle('“周末聚餐推荐。”')).toBe('周末聚餐推荐');
    expect(sanitizeConversationTitle('周末聚餐')).toBe('');
    expect(sanitizeConversationTitle('周末聚餐推荐')).toBe('周末聚餐推荐');
    expect(sanitizeConversationTitle('[]')).toBe('');
  });

  it('家人视角 DTO 绝不返回 owner_only 助手，失效主控同步清空', () => {
    const row: ConversationRow = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'group',
      title: '家庭群',
      created_by: '22222222-2222-4222-8222-222222222222',
      group_mode: 'B',
      coordinator_bot_id: '33333333-3333-4333-8333-333333333333',
      max_rounds: 5,
      provider_id: null,
      model_name: null,
      title_source: 'manual',
      title_generated_at: null,
      archived_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    const members: ConversationMemberSummary[] = [
      {
        memberType: 'user',
        id: '22222222-2222-4222-8222-222222222222',
        name: '伴侣',
        avatarColor: 'purple',
        role: 'family',
      },
      {
        memberType: 'bot',
        id: '33333333-3333-4333-8333-333333333333',
        name: '私密助手',
        avatarColor: 'teal',
        visibility: 'owner_only',
      },
      {
        memberType: 'bot',
        id: '44444444-4444-4444-8444-444444444444',
        name: '共享助手',
        avatarColor: 'blue',
        visibility: 'family_shared',
      },
    ];

    const familyDto = sanitizeConversationForViewer(row, members, 'family');
    expect(familyDto).not.toBeNull();
    expect(
      familyDto!.members.some((member) => member.id === '33333333-3333-4333-8333-333333333333')
    ).toBe(false);
    expect(familyDto!.coordinatorBotId).toBeNull();

    const ownerDto = sanitizeConversationForViewer(row, members, 'owner');
    expect(
      ownerDto!.members.some((member) => member.id === '33333333-3333-4333-8333-333333333333')
    ).toBe(true);

    const dmRow: ConversationRow = {
      ...row,
      kind: 'dm',
      coordinator_bot_id: null,
    };
    expect(
      sanitizeConversationForViewer(
        dmRow,
        [members[0]!, members[1]!],
        'family'
      )
    ).toBeNull();
  });

  it('同一助手可多开、裸模型可聊且读记忆、家人白名单双端校验、改名锁定与软归档', async () => {
    const mock = await startMockUpstream();
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-m7-test-master-key-32bytes!',
      jwtSecret: 'nbot-m7-test-jwt-secret-32bytes!',
    });

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_m7',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;
      const ownerId: string = ownerRes.json().data.user.id;
      const ownerAuth = { authorization: `Bearer ${ownerToken}` };

      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: ownerAuth,
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partnerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invRes.json().data.code,
          displayName: '伴侣',
          username: 'partner_m7',
          password: 'Family#2026',
          deviceType: 'web',
        },
      });
      const partnerToken: string = partnerRes.json().data.accessToken;
      const partnerAuth = { authorization: `Bearer ${partnerToken}` };

      // 1. 服务商：两个对话模型 + 一个生图模型；聊天模型对家人开放，看图模型不开放
      const providerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: ownerAuth,
        payload: {
          name: 'M7 测试源',
          kind: 'openai_compat',
          baseUrl: mock.baseUrl,
          apiKey: 'sk-m7-test-key',
          models: ['chat-main', 'vision-model', 'no-vision-model', 'gpt-image-1'],
          modelCaps: {
            'vision-model': { vision: 'yes', imageGen: false },
            'no-vision-model': { vision: 'no', imageGen: false },
          },
          familyModels: ['chat-main'],
          enabled: true,
        },
      });
      expect(providerRes.statusCode).toBe(201);
      const providerId: string = providerRes.json().data.id;
      expect(providerRes.json().data.familyModels).toEqual(['chat-main']);
      expect(JSON.stringify(providerRes.json())).not.toContain('sk-m7-test-key');

      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: ownerAuth,
        payload: { purpose: 'chat_default', providerId, modelName: 'chat-main' },
      });
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: ownerAuth,
        payload: {
          purpose: 'memory_extract',
          providerId,
          modelName: 'extract-free',
        },
      });

      const botRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: ownerAuth,
        payload: {
          name: '家庭生活助理',
          roleDesc: '日常起居',
          avatarColor: 'teal',
          systemPrompt: '你是温暖贴心的家庭生活助理。',
          visibility: 'family_shared',
        },
      });
      const sharedBotId: string = botRes.json().data.id;

      // 2. 新建会话选择器：主人能看到两个对话模型，生图模型不出现；家人只看到开放模型
      const ownerOptions = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversation-options',
        headers: ownerAuth,
      });
      expect(ownerOptions.statusCode).toBe(200);
      expect(
        ownerOptions.json().data.models.map((m: { modelName: string }) => m.modelName)
      ).toEqual(['chat-main', 'vision-model', 'no-vision-model']);

      const partnerOptions = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversation-options',
        headers: partnerAuth,
      });
      expect(
        partnerOptions.json().data.models.map((m: { modelName: string }) => m.modelName)
      ).toEqual(['chat-main']);
      expect(partnerOptions.json().data.bots).toHaveLength(1);

      const bareGroup = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: {
          kind: 'group',
          title: '混入裸模型的群',
          botIds: [sharedBotId],
          providerId,
          modelName: 'chat-main',
        },
      });
      expect(bareGroup.statusCode).toBe(400);

      // 3. 同一助手可以开多条独立会话，不再复用同一 ID
      const dm1Res = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: { kind: 'dm', botIds: [sharedBotId] },
      });
      const dm1: { id: string; title: string } = dm1Res.json().data;
      const dm2Res = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: { kind: 'dm', botIds: [sharedBotId] },
      });
      const dm2: { id: string } = dm2Res.json().data;
      expect(dm1.id).not.toBe(dm2.id);
      expect(dm1.title).toBe('新会话');

      // 4. 裸模型会话：主人可建；家人只能建白名单内的模型
      const bareRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: { kind: 'dm', providerId, modelName: 'chat-main' },
      });
      expect(bareRes.statusCode).toBe(201);
      const bareDm = bareRes.json().data;
      expect(bareDm.providerId).toBe(providerId);
      expect(bareDm.modelName).toBe('chat-main');

      const partnerBareVision = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: partnerAuth,
        payload: { kind: 'dm', providerId, modelName: 'vision-model' },
      });
      expect(partnerBareVision.statusCode).toBe(403);

      const partnerBareRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: partnerAuth,
        payload: { kind: 'dm', providerId, modelName: 'chat-main' },
      });
      expect(partnerBareRes.statusCode).toBe(201);
      const partnerBareDmId: string = partnerBareRes.json().data.id;

      // 5. 裸模型读私密 + 家庭共享记忆，但不注入任何助手人设
      await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: ownerAuth,
        payload: {
          tier: 'shared',
          content: '全家周三吃素',
        },
      });
      await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: ownerAuth,
        payload: {
          tier: 'private',
          ownerUserId: ownerId,
          content: '主人喜欢喝乌龙茶',
        },
      });
      await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: ownerAuth,
        payload: {
          tier: 'bot',
          botId: sharedBotId,
          content: '助手专属暗号：海盐柠檬',
        },
      });

      const sendBare = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${bareDm.id}/messages`,
        headers: ownerAuth,
        payload: { content: '今天晚饭吃什么', clientMsgId: 'bare-msg-1' },
      });
      expect(sendBare.statusCode).toBe(201);
      const provisionalTitle = await bundle.dbContext.query<{ title: string }>(
        `SELECT title FROM conversations WHERE id = $1`,
        [bareDm.id]
      );
      expect(provisionalTitle[0]?.title).toBe('今天晚饭吃什么');
      await bundle.activeDmStreams.waitForIdle(bareDm.id);
      await bundle.memoryExtractor.waitForIdle();
      await bundle.conversationTitleService.waitForIdle();

      const barePayload = [...mock.payloads]
        .reverse()
        .find((p) => p.model === 'chat-main');
      expect(barePayload).toBeDefined();
      const bareMessages = barePayload!.messages as Array<{
        role: string;
        content: unknown;
      }>;
      const bareSystem = String(bareMessages[0]?.content ?? '');
      expect(bareSystem).toContain('全家周三吃素');
      expect(bareSystem).toContain('主人喜欢喝乌龙茶');
      expect(bareSystem).not.toContain('温暖贴心的家庭生活助理');
      expect(bareSystem).not.toContain('海盐柠檬');

      const titleRow = await bundle.dbContext.query<{ title: string }>(
        `SELECT title FROM conversations WHERE id = $1`,
        [bareDm.id]
      );
      expect(titleRow[0]?.title).toBe('周末聚餐推荐');

      // 6. 手动改名后锁定：在自动标题生成前改名，后台标题服务也不能覆盖
      const lockedDmRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: { kind: 'dm', providerId, modelName: 'chat-main' },
      });
      const lockedDmId: string = lockedDmRes.json().data.id;
      const renamed = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${lockedDmId}`,
        headers: ownerAuth,
        payload: { title: '我改的名字' },
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().data.titleSource).toBe('manual');
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${lockedDmId}/messages`,
        headers: ownerAuth,
        payload: { content: '再聊一句', clientMsgId: 'locked-msg-1' },
      });
      await bundle.activeDmStreams.waitForIdle(lockedDmId);
      await bundle.memoryExtractor.waitForIdle();
      await bundle.conversationTitleService.waitForIdle();
      const locked = await bundle.dbContext.query<{
        title: string;
        title_generated_at: Date | string | null;
      }>(
        `SELECT title, title_generated_at FROM conversations WHERE id = $1`,
        [lockedDmId]
      );
      expect(locked[0]?.title).toBe('我改的名字');
      expect(locked[0]?.title_generated_at).toBeNull();

      // 7. 主人撤销家人开放后，家人再发消息被明确拒绝
      await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/settings/providers/${providerId}`,
        headers: ownerAuth,
        payload: { familyModels: [] },
      });
      const revokedSend = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${partnerBareDmId}/messages`,
        headers: partnerAuth,
        payload: { content: '还能聊吗', clientMsgId: 'revoked-1' },
      });
      expect(revokedSend.statusCode).toBe(403);
      expect(revokedSend.json().error.userMessage).toContain('不再对家人开放');

      // 7.1 家人单聊里的助手被改成 owner_only 后，家人改名也不能拿回助手信息
      const sharedBot2Res = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: ownerAuth,
        payload: {
          name: '稍后转私密的助手',
          roleDesc: '',
          avatarColor: 'amber',
          systemPrompt: '你是家庭助手。',
          visibility: 'family_shared',
        },
      });
      const sharedBot2Id: string = sharedBot2Res.json().data.id;
      const partnerDmRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: partnerAuth,
        payload: { kind: 'dm', botIds: [sharedBot2Id] },
      });
      const partnerDmId: string = partnerDmRes.json().data.id;
      await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/bots/${sharedBot2Id}`,
        headers: ownerAuth,
        payload: { visibility: 'owner_only' },
      });
      const familyRename = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${partnerDmId}`,
        headers: partnerAuth,
        payload: { title: '想偷看私密助手' },
      });
      expect(familyRename.statusCode).toBe(403);
      expect(familyRename.json().error.userMessage).toContain('仅主人可见');
      expect(JSON.stringify(familyRename.json())).not.toContain('稍后转私密的助手');

      // 8. 裸模型发图按识图能力拦截：untested 拦截，yes 放行
      const imageBlockedConv = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: { kind: 'dm', providerId, modelName: 'chat-main' },
      });
      const imageBlocked = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${imageBlockedConv.json().data.id}/messages`,
        headers: ownerAuth,
        payload: {
          content: '看看这张',
          clientMsgId: 'bare-img-1',
          images: [{ mime: 'image/png', dataBase64: TINY_PNG }],
        },
      });
      expect(imageBlocked.statusCode).toBe(400);
      expect(imageBlocked.json().error.userMessage).toContain('还没确认');

      const noVisionConv = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: { kind: 'dm', providerId, modelName: 'no-vision-model' },
      });
      const noVisionBlocked = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${noVisionConv.json().data.id}/messages`,
        headers: ownerAuth,
        payload: {
          content: '看看这张',
          clientMsgId: 'bare-img-no',
          images: [{ mime: 'image/png', dataBase64: TINY_PNG }],
        },
      });
      expect(noVisionBlocked.statusCode).toBe(400);
      expect(noVisionBlocked.json().error.userMessage).toContain('不能识别图片');

      const visionConv = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: { kind: 'dm', providerId, modelName: 'vision-model' },
      });
      const visionSent = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${visionConv.json().data.id}/messages`,
        headers: ownerAuth,
        payload: {
          content: '看看这张',
          clientMsgId: 'bare-img-2',
          images: [{ mime: 'image/png', dataBase64: TINY_PNG }],
        },
      });
      expect(visionSent.statusCode).toBe(201);
      await bundle.activeDmStreams.waitForIdle(visionConv.json().data.id);

      // 9. 软归档：列表不再出现，历史消息接口拒绝访问
      const archived = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/conversations/${dm1.id}`,
        headers: ownerAuth,
      });
      expect(archived.statusCode).toBe(200);
      const listAfter = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      expect(
        listAfter
          .json()
          .data.items.some((c: { id: string }) => c.id === dm1.id)
      ).toBe(false);
      const archivedMessages = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${dm1.id}/messages`,
        headers: ownerAuth,
      });
      expect(archivedMessages.statusCode).toBe(403);
      expect(archivedMessages.json().error.code).toBe(ErrorCode.FORBIDDEN);

      const restored = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dm1.id}/restore`,
        headers: ownerAuth,
      });
      expect(restored.statusCode).toBe(200);
      const listRestored = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      expect(
        listRestored
          .json()
          .data.items.some((c: { id: string }) => c.id === dm1.id)
      ).toBe(true);

      // 10. 服务商删除后，裸模型会话不能恢复成不可用的僵尸会话
      const tempProviderRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: ownerAuth,
        payload: {
          name: '临时服务商',
          kind: 'openai_compat',
          baseUrl: mock.baseUrl,
          apiKey: 'sk-temp-provider-key',
          models: ['temp-model'],
        },
      });
      const tempProviderId: string = tempProviderRes.json().data.id;
      const tempBareRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: {
          kind: 'dm',
          providerId: tempProviderId,
          modelName: 'temp-model',
        },
      });
      const tempBareId: string = tempBareRes.json().data.id;
      await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/settings/providers/${tempProviderId}`,
        headers: ownerAuth,
        payload: { enabled: false },
      });
      const disabledSend = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${tempBareId}/messages`,
        headers: ownerAuth,
        payload: { content: '停用后还能发吗', clientMsgId: 'disabled-1' },
      });
      expect(disabledSend.statusCode).toBe(503);
      expect(disabledSend.json().error.userMessage).toContain('服务商已停用');
      await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/settings/providers/${tempProviderId}`,
        headers: ownerAuth,
        payload: { enabled: true },
      });
      const tempDelete = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/settings/providers/${tempProviderId}`,
        headers: ownerAuth,
      });
      expect(tempDelete.statusCode).toBe(200);
      const zombieRestore = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${tempBareId}/restore`,
        headers: ownerAuth,
      });
      expect(zombieRestore.statusCode).toBe(409);
      expect(zombieRestore.json().error.userMessage).toContain('无法恢复');
    } finally {
      await bundle.close();
      await mock.close();
    }
  });
});
