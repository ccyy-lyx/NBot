import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('会话置顶（M8 S2）', () => {
  it('置顶按用户隔离、刷新后保留，且不影响其他家庭成员', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-menu-master-key-32bytes',
      jwtSecret: 'nbot-menu-jwt-secret-32bytes',
      enableBackupScheduler: false,
    });

    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_menu',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerAuth = {
        authorization: `Bearer ${owner.json().data.accessToken}`,
      };

      const invite = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: ownerAuth,
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invite.json().data.code,
          displayName: '伴侣',
          username: 'partner_menu',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      const partnerId: string = partner.json().data.user.id;
      const partnerAuth = {
        authorization: `Bearer ${partner.json().data.accessToken}`,
      };

      const bot = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: ownerAuth,
        payload: {
          name: '家庭医生',
          roleDesc: '',
          avatarColor: 'teal',
          systemPrompt: '你是家庭医生',
          visibility: 'family_shared',
          providerId: null,
          modelName: null,
        },
      });
      const botId: string = bot.json().data.id;

      const group = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: {
          kind: 'group',
          title: '家庭群',
          botIds: [botId],
          memberUserIds: [partnerId],
        },
      });
      const groupId: string = group.json().data.id;

      const dm = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: ownerAuth,
        payload: { kind: 'dm', title: '和家庭医生的单聊', botIds: [botId] },
      });
      const dmId: string = dm.json().data.id;

      // 主人置顶群聊
      const pinned = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${groupId}/pin`,
        headers: ownerAuth,
        payload: { pinned: true },
      });
      expect(pinned.statusCode).toBe(200);
      expect(pinned.json().data.pinnedAt).toBeTruthy();

      const ownerList = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      const ownerGroup = ownerList
        .json()
        .data.items.find((item: { id: string }) => item.id === groupId);
      expect(ownerGroup.pinnedAt).toBeTruthy();
      expect(ownerList.json().data.items[0].id).toBe(groupId);

      // 家人看到同一个群，但不会被主人的置顶影响
      const familyList = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: partnerAuth,
      });
      const familyGroup = familyList
        .json()
        .data.items.find((item: { id: string }) => item.id === groupId);
      expect(familyGroup.pinnedAt).toBeNull();

      // 家人自己置顶后只影响家人自己的列表
      const familyPinned = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${groupId}/pin`,
        headers: partnerAuth,
        payload: { pinned: true },
      });
      expect(familyPinned.statusCode).toBe(200);

      const familyList2 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: partnerAuth,
      });
      expect(
        familyList2
          .json()
          .data.items.find((item: { id: string }) => item.id === groupId)
          .pinnedAt
      ).toBeTruthy();

      const ownerList2 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      expect(
        ownerList2
          .json()
          .data.items.find((item: { id: string }) => item.id === groupId)
          .pinnedAt
      ).toBe(ownerGroup.pinnedAt);

      // 非成员不能置顶别人的单聊
      const forbidden = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${dmId}/pin`,
        headers: partnerAuth,
        payload: { pinned: true },
      });
      expect(forbidden.statusCode).toBe(403);

      // 重命名不会把置顶弄丢（列表接口仍返回 pinnedAt）
      const renamed = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${groupId}`,
        headers: ownerAuth,
        payload: { title: '家庭群改名' },
      });
      expect(renamed.statusCode).toBe(200);

      const ownerList3 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      expect(
        ownerList3
          .json()
          .data.items.find((item: { id: string }) => item.id === groupId)
          .pinnedAt
      ).toBeTruthy();

      // 取消置顶只清主人自己的记录，家人仍保持置顶
      const unpinned = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${groupId}/pin`,
        headers: ownerAuth,
        payload: { pinned: false },
      });
      expect(unpinned.statusCode).toBe(200);
      expect(unpinned.json().data.pinnedAt).toBeNull();

      const ownerList4 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      expect(
        ownerList4
          .json()
          .data.items.find((item: { id: string }) => item.id === groupId)
          .pinnedAt
      ).toBeNull();

      const familyList3 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: partnerAuth,
      });
      expect(
        familyList3
          .json()
          .data.items.find((item: { id: string }) => item.id === groupId)
          .pinnedAt
      ).toBeTruthy();
    } finally {
      await bundle.close();
    }
  });
});
