import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

describe('会话置顶、归档与永久删除（M8 S2/S3）', () => {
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

      // 家人的单聊归档后应出现在自己的「已归档」列表，并能由本人恢复/永久删除
      const partnerDm = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: partnerAuth,
        payload: {
          kind: 'dm',
          title: '伴侣和家庭医生',
          botIds: [botId],
        },
      });
      const partnerDmId: string = partnerDm.json().data.id;
      const partnerDmArchived = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/conversations/${partnerDmId}`,
        headers: partnerAuth,
      });
      expect(partnerDmArchived.statusCode).toBe(200);

      const partnerArchivedList = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations/archived',
        headers: partnerAuth,
      });
      const partnerArchivedDm = partnerArchivedList
        .json()
        .data.items.find((item: { id: string }) => item.id === partnerDmId);
      expect(partnerArchivedDm.archivedAt).toBeTruthy();

      const partnerDmRestored = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${partnerDmId}/restore`,
        headers: partnerAuth,
      });
      expect(partnerDmRestored.statusCode).toBe(200);
      const partnerDmPurged = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${partnerDmId}/purge`,
        headers: partnerAuth,
        payload: { confirm: true },
      });
      expect(partnerDmPurged.statusCode).toBe(200);

      // 归档前重新置顶，验证归档/恢复会保留当前用户的置顶状态
      await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${groupId}/pin`,
        headers: ownerAuth,
        payload: { pinned: true },
      });

      // 给群聊建一条定时任务，并写入一条消息 + 一条群协作运行记录，后面验证永久删除级联
      const schedule = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/bots/${botId}/schedules`,
        headers: ownerAuth,
        payload: {
          conversationId: groupId,
          prompt: '每天提醒喝水',
          cronExpr: '0 8 * * *',
          enabled: true,
        },
      });
      expect(schedule.statusCode).toBe(201);

      const groupMessage = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${groupId}/messages`,
        headers: ownerAuth,
        payload: { content: '归档前的一条消息', clientMsgId: 'm8-menu-1' },
      });
      expect(groupMessage.statusCode).toBe(201);
      const groupMessageId: string = groupMessage.json().data.userMessage.id;
      await bundle.dbContext.query(
        `INSERT INTO group_collab_runs
           (conversation_id, trigger_msg_id, mode, current_round, max_rounds, queue_bot_ids, status)
         VALUES ($1, $2, 'B', 0, 5, '[]'::jsonb, 'running')`,
        [groupId, groupMessageId]
      );

      const archived = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/conversations/${groupId}`,
        headers: ownerAuth,
      });
      expect(archived.statusCode).toBe(200);

      // 归档后到点不应发送：直接监视 deliver，避免依赖真实模型调用
      const runnerWithDeliver = bundle.botScheduleRunner as unknown as {
        deliver: (row: unknown, now: Date) => Promise<boolean>;
      };
      const deliverSpy = vi
        .spyOn(runnerWithDeliver, 'deliver')
        .mockResolvedValue(true);
      const sentWhileArchived = await bundle.botScheduleRunner.runDue(
        new Date('2026-12-08T00:00:00.000Z')
      );
      expect(sentWhileArchived).toBe(0);
      expect(deliverSpy).not.toHaveBeenCalled();

      const ownerArchived = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations/archived',
        headers: ownerAuth,
      });
      const archivedGroup = ownerArchived
        .json()
        .data.items.find((item: { id: string }) => item.id === groupId);
      expect(archivedGroup.archivedAt).toBeTruthy();
      expect(archivedGroup.pinnedAt).toBeTruthy();

      // 家人的已归档列表不展示群聊（群聊仅主人可恢复）
      const familyArchived = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations/archived',
        headers: partnerAuth,
      });
      expect(familyArchived.json().data.items).toHaveLength(0);

      const familyRestore = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${groupId}/restore`,
        headers: partnerAuth,
      });
      expect(familyRestore.statusCode).toBe(403);

      const familyPurge = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${groupId}/purge`,
        headers: partnerAuth,
        payload: { confirm: true },
      });
      expect(familyPurge.statusCode).toBe(403);

      const restored = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${groupId}/restore`,
        headers: ownerAuth,
      });
      expect(restored.statusCode).toBe(200);
      expect(restored.json().data.pinnedAt).toBeTruthy();

      const ownerList5 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      expect(
        ownerList5
          .json()
          .data.items.find((item: { id: string }) => item.id === groupId)
          .pinnedAt
      ).toBeTruthy();

      // 恢复后到点应重新进入投递流程（deliver 被 mock，不依赖真实模型）
      const sentAfterRestore = await bundle.botScheduleRunner.runDue(
        new Date('2026-12-08T00:00:00.000Z')
      );
      expect(sentAfterRestore).toBe(1);
      expect(deliverSpy).toHaveBeenCalledTimes(1);
      deliverSpy.mockRestore();

      const purged = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${groupId}/purge`,
        headers: ownerAuth,
        payload: { confirm: true },
      });
      expect(purged.statusCode).toBe(200);
      expect(purged.json().data.deletedId).toBe(groupId);

      // 缺少 confirm 的永久删除必须被拒绝
      const missingConfirm = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/purge`,
        headers: ownerAuth,
        payload: {},
      });
      expect(missingConfirm.statusCode).toBe(400);

      // 永久删除必须级联清空消息、成员、置顶、定时任务与群协作运行记录
      const cascadeCounts = await bundle.dbContext.query<{
        conversations: number;
        messages: number;
        members: number;
        pins: number;
        schedules: number;
        collab: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM conversations WHERE id = $1) AS conversations,
           (SELECT COUNT(*)::int FROM chat_messages WHERE conversation_id = $1) AS messages,
           (SELECT COUNT(*)::int FROM conversation_members WHERE conversation_id = $1) AS members,
           (SELECT COUNT(*)::int FROM conversation_pins WHERE conversation_id = $1) AS pins,
           (SELECT COUNT(*)::int FROM bot_schedules WHERE conversation_id = $1) AS schedules,
           (SELECT COUNT(*)::int FROM group_collab_runs WHERE conversation_id = $1) AS collab`,
        [groupId]
      );
      expect(cascadeCounts[0]).toEqual({
        conversations: 0,
        messages: 0,
        members: 0,
        pins: 0,
        schedules: 0,
        collab: 0,
      });

      const ownerList6 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      expect(
        ownerList6
          .json()
          .data.items.some((item: { id: string }) => item.id === groupId)
      ).toBe(false);

      const ownerArchived2 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations/archived',
        headers: ownerAuth,
      });
      expect(
        ownerArchived2
          .json()
          .data.items.some((item: { id: string }) => item.id === groupId)
      ).toBe(false);

      // 定时任务随会话级联删除
      const schedulesAfter = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/bots/${botId}/schedules`,
        headers: ownerAuth,
      });
      expect(
        schedulesAfter
          .json()
          .data.items.some(
            (item: { conversationId: string }) => item.conversationId === groupId
          )
      ).toBe(false);

      // 单聊本人可永久删除自己的单聊
      const purgedDm = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${dmId}/purge`,
        headers: ownerAuth,
        payload: { confirm: true },
      });
      expect(purgedDm.statusCode).toBe(200);

      const ownerList7 = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/conversations',
        headers: ownerAuth,
      });
      expect(
        ownerList7
          .json()
          .data.items.some((item: { id: string }) => item.id === dmId)
      ).toBe(false);
    } finally {
      await bundle.close();
    }
  });
});
