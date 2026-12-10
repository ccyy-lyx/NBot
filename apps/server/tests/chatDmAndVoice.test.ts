import http from 'node:http';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ErrorCode } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { streamLlmReply } from '../src/services/llmClient.js';

/** 启动本地 Mock LLM 与 Mock ASR HTTP 服务，真实走完加密解密、HTTP 请求与 SSE 流解析 */
function startMockUpstream() {
  let asrMode: 'ok' | 'rate_limit' | 'unauthorized' | 'server_error' = 'ok';
  let streamMode: 'normal' | 'slow' | 'hang_after_headers' = 'normal';
  let lastAuthHeader = '';

  const server = http.createServer(async (req, res) => {
    lastAuthHeader = String(req.headers.authorization ?? '');
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }

    if (req.url?.includes('/audio/transcriptions')) {
      if (asrMode === 'rate_limit') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate limit exceeded' }));
        return;
      }
      if (asrMode === 'unauthorized') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid api key' }));
        return;
      }
      if (asrMode === 'server_error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream exploded' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: '帮我们推荐周末带妈妈聚餐的菜系' }));
      return;
    }

    if (req.url?.includes('/chat/completions')) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      if (streamMode === 'hang_after_headers') {
        // 故意只返回响应头不写正文，验证首包数据超时保护
        res.flushHeaders();
        req.once('close', () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }

      const pieces =
        streamMode === 'slow'
          ? ['第一段', '第二段', '第三段长文本', '第四段完整结尾']
          : ['推荐淮扬菜', '，清淡滋补且避开海鲜。'];
      for (const piece of pieces) {
        if (streamMode === 'slow') {
          await new Promise((r) => setTimeout(r, 150));
        }
        if (res.writableEnded || res.destroyed) return;
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`
        );
      }
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise<{
    baseUrl: string;
    getLastAuthHeader: () => string;
    setAsrMode: (
      m: 'ok' | 'rate_limit' | 'unauthorized' | 'server_error'
    ) => void;
    setStreamMode: (m: 'normal' | 'slow' | 'hang_after_headers') => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        getLastAuthHeader: () => lastAuthHeader,
        setAsrMode: (m) => {
          asrMode = m;
        },
        setStreamMode: (m) => {
          streamMode = m;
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

function buildMultipartVoice(
  durationMs: number,
  audioContent = 'fake-webm-bytes'
) {
  const boundary = '----NBotVoiceBoundary98765';
  const body = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="durationMs"',
    '',
    String(durationMs),
    `--${boundary}`,
    'Content-Disposition: form-data; name="audio"; filename="voice.webm"',
    'Content-Type: audio/webm',
    '',
    audioContent,
    `--${boundary}--`,
    '',
  ].join('\r\n');
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.from(body, 'utf8'),
  };
}

describe('S3 模型源脱敏加密、助手可见性隔离、单聊流式/停止与免费语音转字验证', () => {
  const testMasterKey = 'nbot-s3-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-s3-test-jwt-secret-32bytes!';

  // 场景：完整覆盖 S3 契约与边界（脱敏加密、编辑留空保密文、助手可见性隔离/群成员过滤/在途流切断、幂等防双击、/stop 真实中止、语音兜底）
  it('模型源加密/编辑留空保密文、助手隔离与在途流中止、幂等单聊流式/停止与语音转字全通过', async () => {
    const mock = await startMockUpstream();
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
          username: 'owner_s3',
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
          username: 'partner',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      const partnerToken: string = partnerRes.json().data.accessToken;
      const partnerId: string = partnerRes.json().data.user.id;

      // 1. 新增模型源 -> 仅返掩码 -> 编辑留空 apiKey 保持原密文不变且后续上游鉴权仍带原密钥
      const rawKey = 'sk-test-secret-provider-9f2a';
      const provRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: '硅基流动测试源',
          kind: 'openai_compat',
          baseUrl: mock.baseUrl,
          apiKey: rawKey,
          models: ['Qwen/Qwen2.5-72B', 'FunAudioLLM/SenseVoiceSmall'],
        },
      });
      expect(provRes.statusCode).toBe(201);
      const providerId: string = provRes.json().data.id;

      const patchProv = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/settings/providers/${providerId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { name: '硅基流动（已改名）', apiKey: '' },
      });
      expect(patchProv.statusCode).toBe(200);
      expect(patchProv.json().data.apiKeyMask).toBe('sk-****9f2a');
      expect(patchProv.body).not.toContain(rawKey);

      const listProvRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(listProvRes.statusCode).toBe(200);
      expect(listProvRes.body).not.toContain(rawKey);

      const familyProvRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(familyProvRes.statusCode).toBe(403);

      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          purpose: 'chat_default',
          providerId,
          modelName: 'Qwen/Qwen2.5-72B',
        },
      });
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/routes',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          purpose: 'asr_voice',
          providerId,
          modelName: 'FunAudioLLM/SenseVoiceSmall',
        },
      });

      // 2. 创建开放助手与仅主人可见助手；验证家人 /bots 过滤且隐藏 systemPrompt
      const sharedBotRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: '家庭生活助理',
          roleDesc: '负责家庭生活与聚餐推荐',
          avatarColor: 'teal',
          systemPrompt: '内部指令：你是温暖贴心的家庭生活助理。',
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
          roleDesc: '仅主人使用的架构助手',
          avatarColor: 'purple',
          systemPrompt: '你是主人的私人技术助手。',
          visibility: 'owner_only',
        },
      });
      const privateBotId: string = privateBotRes.json().data.id;

      const partnerBotsRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/bots',
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(partnerBotsRes.statusCode).toBe(200);
      expect(partnerBotsRes.json().data.items).toHaveLength(1);
      expect(partnerBotsRes.json().data.items[0].id).toBe(sharedBotId);
      expect(partnerBotsRes.json().data.items[0].systemPrompt).toBe('');

      const tryPrivateDm = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          kind: 'dm',
          title: '偷连私密助手',
          botIds: [privateBotId],
        },
      });
      expect(tryPrivateDm.statusCode).toBe(403);

      // 建立家庭群（含伴侣与开放助手）用于稍后验证可见性切回 owner_only 时群成员过滤与 @ 拦截
      const familyGroupRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'group',
          title: '周末家庭群',
          memberUserIds: [partnerId],
          botIds: [sharedBotId],
        },
      });
      expect(familyGroupRes.statusCode).toBe(201);
      const familyGroupId: string = familyGroupRes.json().data.id;

      // 3. 伴侣建立 WS 监听与单聊：验证空白拦截、幂等、原密钥解密生效、流式推送与 /stop 真实中止
      const wsEvents: Array<{ type: string; payload: Record<string, unknown> }> =
        [];
      const ws = new WebSocket(`${wsBase}/ws/client`);
      const waitForEvent = (type: string) =>
        new Promise<void>((resolve, reject) => {
          if (wsEvents.some((e) => e.type === type)) {
            resolve();
            return;
          }
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for WS event: ${type}`)),
            3000
          );
          const onMsg = (d: WebSocket.RawData) => {
            const parsed = JSON.parse(String(d)) as { type: string };
            if (parsed.type === type) {
              clearTimeout(timer);
              ws.off('message', onMsg);
              resolve();
            }
          };
          ws.on('message', onMsg);
        });

      ws.on('message', (d) => wsEvents.push(JSON.parse(String(d))));
      await new Promise<void>((resolve) => {
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'auth', token: partnerToken }));
          resolve();
        });
      });
      await waitForEvent('ws.connected');

      const dmRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          kind: 'dm',
          title: '家庭生活助理',
          botIds: [sharedBotId],
        },
      });
      expect(dmRes.statusCode).toBe(201);
      const dmId: string = dmRes.json().data.id;

      const blankRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { content: '   ', clientMsgId: 'blank-1' },
      });
      expect(blankRes.statusCode).toBe(400);
      expect(blankRes.json().error.code).toBe(ErrorCode.EMPTY_CONTENT);

      const send1 = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          content: '周末带妈妈去吃什么？',
          clientMsgId: 'dup-check-001',
        },
      });
      expect(send1.statusCode).toBe(201);
      const send2 = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          content: '周末带妈妈去吃什么？',
          clientMsgId: 'dup-check-001',
        },
      });
      expect(send2.statusCode).toBe(200);
      expect(send2.json().data.deduplicated).toBe(true);

      await bundle.activeDmStreams.waitForIdle(dmId);
      await waitForEvent('chat.done');
      // 证明留空编辑后底层密文完整保留，上游收到的仍是原 API Key
      expect(mock.getLastAuthHeader()).toBe(`Bearer ${rawKey}`);

      const msgsAfterDm = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      const allMsgs = msgsAfterDm.json().data.items;
      expect(
        allMsgs.filter((m: { senderType: string }) => m.senderType === 'user')
      ).toHaveLength(1);
      expect(
        allMsgs.filter((m: { senderType: string }) => m.senderType === 'bot')
      ).toHaveLength(1);
      expect(allMsgs[1].content).toContain('淮扬菜');
      expect(wsEvents.some((e) => e.type === 'chat.delta')).toBe(true);

      // 测试慢流中途点击 /stop：真实中止生成（dmAborted === true）且未落盘「第四段完整结尾」
      mock.setStreamMode('slow');
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { content: '详细介绍一下菜谱', clientMsgId: 'stop-test-001' },
      });
      await new Promise((r) => setTimeout(r, 80));
      const stopRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/stop`,
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(stopRes.statusCode).toBe(200);
      expect(stopRes.json().data.dmAborted).toBe(true);
      await waitForEvent('chat.stopped');
      await bundle.activeDmStreams.waitForIdle(dmId);

      const msgsAfterStop = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(msgsAfterStop.body).not.toContain('第四段完整结尾');

      // 4. 伴侣在途流期间，主人将助手切回 owner_only：在途流被切断、群成员列表过滤该助手、群 @ 与单聊发消息均 403
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { content: '继续说', clientMsgId: 'vis-race-001' },
      });
      const visPatch = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/bots/${sharedBotId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { visibility: 'owner_only' },
      });
      expect(visPatch.statusCode).toBe(200);
      await waitForEvent('bot.visibility_changed');
      await bundle.activeDmStreams.waitForIdle(dmId);
      mock.setStreamMode('normal');

      // 伴侣查询会话列表：单聊被隐藏，且家庭群 members 中彻底剔除已切为 owner_only 的助手
      const partnerConvs = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      const convList = partnerConvs.json().data.items as Array<{
        id: string;
        members: Array<{ memberType: string; id: string }>;
      }>;
      expect(convList.some((c) => c.id === dmId)).toBe(false);
      const groupForPartner = convList.find((c) => c.id === familyGroupId);
      expect(groupForPartner).toBeDefined();
      expect(
        groupForPartner!.members.some(
          (m) => m.memberType === 'bot' && m.id === sharedBotId
        )
      ).toBe(false);

      // 伴侣在家庭群尝试 @ 该私密助手返回 403
      const mentionBlocked = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${familyGroupId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          content: '@家庭生活助理 帮我看看',
          mentionBotIds: [sharedBotId],
          clientMsgId: 'mention-blocked-1',
        },
      });
      expect(mentionBlocked.statusCode).toBe(403);

      // 伴侣尝试向原单聊继续发消息返回 403
      const sendAfterHidden = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/messages`,
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { content: '还能发吗', clientMsgId: 'blocked-001' },
      });
      expect(sendAfterHidden.statusCode).toBe(403);

      // 5. 免费语音转文字：正常仅返文字不写聊天表、500ms 短录音返「未听清，请重试」、429 故障返中文兜底
      const beforeMsgCnt = await bundle.dbContext.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM chat_messages'
      );
      const voiceOk = buildMultipartVoice(2500);
      const asrOkRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/voice/transcribe',
        headers: {
          authorization: `Bearer ${partnerToken}`,
          ...voiceOk.headers,
        },
        payload: voiceOk.payload,
      });
      expect(asrOkRes.statusCode).toBe(200);
      expect(asrOkRes.json().data.text).toBe('帮我们推荐周末带妈妈聚餐的菜系');
      const afterMsgCnt = await bundle.dbContext.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM chat_messages'
      );
      expect(afterMsgCnt[0]?.cnt).toBe(beforeMsgCnt[0]?.cnt);

      const voiceShort = buildMultipartVoice(500);
      const asrShortRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/voice/transcribe',
        headers: {
          authorization: `Bearer ${partnerToken}`,
          ...voiceShort.headers,
        },
        payload: voiceShort.payload,
      });
      expect(asrShortRes.statusCode).toBe(422);
      expect(asrShortRes.json().error.code).toBe(ErrorCode.VOICE_TOO_SHORT);
      expect(asrShortRes.json().error.userMessage).toBe('未听清，请重试');

      mock.setAsrMode('rate_limit');
      const voiceFail = buildMultipartVoice(2000);
      const asrFailRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/voice/transcribe',
        headers: {
          authorization: `Bearer ${partnerToken}`,
          ...voiceFail.headers,
        },
        payload: voiceFail.payload,
      });
      expect(asrFailRes.statusCode).toBe(503);
      expect(asrFailRes.json().error.code).toBe(ErrorCode.ASR_UNAVAILABLE);
      expect(asrFailRes.json().error.userMessage).toBe(
        '语音识别额度或频率受限，请稍后再试'
      );

      mock.setAsrMode('unauthorized');
      const voiceUnauthorized = buildMultipartVoice(2000);
      const asrUnauthorizedRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/voice/transcribe',
        headers: {
          authorization: `Bearer ${partnerToken}`,
          ...voiceUnauthorized.headers,
        },
        payload: voiceUnauthorized.payload,
      });
      expect(asrUnauthorizedRes.statusCode).toBe(503);
      expect(asrUnauthorizedRes.json().error.code).toBe(
        ErrorCode.ASR_UNAVAILABLE
      );
      expect(asrUnauthorizedRes.json().error.userMessage).toBe(
        '语音识别密钥无效或无权限，请检查服务商配置'
      );

      mock.setAsrMode('server_error');
      const voiceServerError = buildMultipartVoice(2000);
      const asrServerErrorRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/voice/transcribe',
        headers: {
          authorization: `Bearer ${partnerToken}`,
          ...voiceServerError.headers,
        },
        payload: voiceServerError.payload,
      });
      expect(asrServerErrorRes.statusCode).toBe(503);
      expect(asrServerErrorRes.json().error.code).toBe(
        ErrorCode.ASR_UNAVAILABLE
      );
      expect(asrServerErrorRes.json().error.userMessage).toBe(
        '语音服务暂时不可用（上游异常），请稍后重试'
      );
      mock.setAsrMode('ok');

      // 6. 验证首包数据超时保护：上游仅回响应头后卡死仍按设定超时抛出 503 LLM_UNAVAILABLE
      mock.setStreamMode('hang_after_headers');
      await expect(
        streamLlmReply({
          target: {
            providerId,
            providerName: '挂起测试源',
            kind: 'openai_compat',
            baseUrl: mock.baseUrl,
            apiKey: rawKey,
            modelName: 'test-model',
          },
          messages: [{ role: 'user', content: 'hi' }],
          firstByteTimeoutMs: 120,
        })
      ).rejects.toMatchObject({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        userMessage: '助手暂时开小差了，请稍后再试',
      });

      ws.close();
    } finally {
      await bundle.close();
      await mock.close();
    }
  });
});
