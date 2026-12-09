import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { matchesCronShanghai } from '../src/services/botScheduleService.js';

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

describe('助手定时推送', () => {
  it('每天 8 点按北京时间命中，9 点不命中', () => {
    const eightAmShanghai = new Date('2026-12-08T00:00:00.000Z');
    expect(matchesCronShanghai('0 8 * * *', eightAmShanghai)).toBe(true);
    expect(matchesCronShanghai('0 9 * * *', eightAmShanghai)).toBe(false);
    expect(matchesCronShanghai('0 8 * * 1-5', eightAmShanghai)).toBe(true);
  });

  it('主人可把定时推送发到单聊，到点后写入助手消息；家人不能配置', async () => {
    const upstream = http.createServer((req, res) => {
      if (String(req.url).includes('/chat/completions')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '今天记得带伞。' } }] })}\n\ndata: [DONE]\n\n`
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const base = await listen(upstream);
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-schedule-master-key-32bytes',
      jwtSecret: 'nbot-schedule-jwt-secret-32bytes',
      enableBackupScheduler: false,
    });
    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: { username: 'owner_sched', displayName: '主人', password: 'Password#2026' },
      });
      const ownerToken: string = owner.json().data.accessToken;
      const auth = { authorization: `Bearer ${ownerToken}` };

      const invite = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: auth,
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invite.json().data.code,
          displayName: '伴侣',
          username: 'partner_sched',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      const partnerToken: string = partner.json().data.accessToken;

      const provider = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: auth,
        payload: {
          name: '测试源',
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          apiKey: 'sk-schedule-test',
          models: ['chat'],
          enabled: true,
        },
      });
      const bot = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: auth,
        payload: {
          name: '家庭情报官',
          roleDesc: '',
          avatarColor: 'teal',
          systemPrompt: '你是家庭情报官',
          visibility: 'family_shared',
          providerId: provider.json().data.id,
          modelName: 'chat',
        },
      });
      const botId: string = bot.json().data.id;
      const dm = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: auth,
        payload: { kind: 'dm', title: '家庭情报官', botIds: [botId] },
      });
      const group = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: auth,
        payload: { kind: 'group', title: '家庭群', botIds: [botId] },
      });
      const targets = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/bots/${botId}/schedules`,
        headers: auth,
      });
      expect(targets.statusCode).toBe(200);
      const kinds = targets.json().data.targets.map((item: { kind: string }) => item.kind).sort();
      expect(kinds).toEqual(['dm', 'group']);

      const forbidden = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/bots/${botId}/schedules`,
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(forbidden.statusCode).toBe(403);

      const created = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/bots/${botId}/schedules`,
        headers: auth,
        payload: {
          conversationId: dm.json().data.id,
          prompt: '提醒今天带伞',
          cronExpr: '0 8 * * *',
          enabled: true,
        },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().data.conversationKind).toBe('dm');

      const badTarget = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/bots/${botId}/schedules`,
        headers: auth,
        payload: {
          conversationId: '11111111-1111-4111-8111-111111111111',
          prompt: '不该成功',
          cronExpr: '0 8 * * *',
        },
      });
      expect(badTarget.statusCode).toBe(400);
      expect(badTarget.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);

      const sent = await bundle.botScheduleRunner.runDue(new Date('2026-12-08T00:00:00.000Z'));
      expect(sent).toBe(1);
      const messages = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${dm.json().data.id}/messages`,
        headers: auth,
      });
      const botMsg = messages.json().data.items.find((item: { senderType: string }) => item.senderType === 'bot');
      expect(botMsg.content).toContain('今天记得带伞');
      expect(botMsg.meta.scheduled).toBe(true);

      const again = await bundle.botScheduleRunner.runDue(new Date('2026-12-08T00:00:30.000Z'));
      expect(again).toBe(0);

      const groupTask = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/bots/${botId}/schedules`,
        headers: auth,
        payload: {
          conversationId: group.json().data.id,
          prompt: '群里也说一声',
          cronExpr: '0 20 * * *',
          enabled: true,
        },
      });
      expect(groupTask.statusCode).toBe(201);
      expect(groupTask.json().data.conversationKind).toBe('group');
    } finally {
      await bundle.close();
      await new Promise<void>((resolve) => {
        upstream.closeAllConnections();
        upstream.close(() => resolve());
      });
    }
  });
});
