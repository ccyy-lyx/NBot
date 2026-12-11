import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('内置机器人头像', () => {
  it('创建/编辑助手会持久化头像编号，并在会话成员摘要中回传', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-avatar-master-key-32bytes',
      jwtSecret: 'nbot-avatar-jwt-secret-32bytes',
      enableBackupScheduler: false,
    });

    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_avatar',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${owner.json().data.accessToken}`,
      };

      const created = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: auth,
        payload: {
          name: '程序员助手',
          roleDesc: '写代码',
          avatarColor: 'teal',
          avatarId: 'bot_02',
          systemPrompt: '你是程序员助手',
          visibility: 'family_shared',
          providerId: null,
          modelName: null,
        },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().data.avatarId).toBe('bot_02');
      const botId: string = created.json().data.id;

      const list = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/bots',
        headers: auth,
      });
      expect(
        list
          .json()
          .data.items.find((item: { id: string }) => item.id === botId)
          ?.avatarId
      ).toBe('bot_02');

      const patched = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/bots/${botId}`,
        headers: auth,
        payload: { avatarId: 'bot_24' },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json().data.avatarId).toBe('bot_24');

      const dm = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: auth,
        payload: { kind: 'dm', title: '程序员助手', botIds: [botId] },
      });
      expect(dm.statusCode).toBe(201);
      const dmId: string = dm.json().data.id;

      const conversations = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: auth,
      });
      const dmItem = conversations
        .json()
        .data.items.find((item: { id: string }) => item.id === dmId);
      const botMember = dmItem.members.find(
        (member: { memberType: string }) => member.memberType === 'bot'
      );
      expect(botMember.avatarId).toBe('bot_24');
    } finally {
      await bundle.close();
    }
  });

  it('拒绝不存在的头像编号', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-avatar-invalid-master-key-32',
      jwtSecret: 'nbot-avatar-invalid-jwt-secret-32',
      enableBackupScheduler: false,
    });

    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_avatar_bad',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${owner.json().data.accessToken}`,
      };

      const created = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: auth,
        payload: {
          name: '非法头像助手',
          roleDesc: '',
          avatarColor: 'teal',
          avatarId: 'bot_31',
          systemPrompt: '测试',
          visibility: 'family_shared',
          providerId: null,
          modelName: null,
        },
      });
      expect(created.statusCode).toBe(400);
    } finally {
      await bundle.close();
    }
  });
});
