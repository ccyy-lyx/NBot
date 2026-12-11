/**
 * 家庭设置页历史记录：默认只返回当前有效成员与可用邀请码；
 * includeRemoved/includeHistory 才返回历史，且 hasHistory 供前端决定是否显示低调入口。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type ServerBundle } from '../src/app.js';

let bundle: ServerBundle | null = null;

afterEach(async () => {
  if (bundle) {
    await bundle.close();
    bundle = null;
  }
});

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

describe('家庭设置页历史记录接口', () => {
  it('默认隐藏已移除成员与失效邀请码，include 参数才返回历史', async () => {
    const app = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-family-history-master-32bytes!!',
      jwtSecret: 'nbot-family-history-jwt-32bytes!!!',
      workerToken: 'nbot-family-history-worker-token!',
    });
    bundle = app;

    const ownerRes = await app.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup-owner',
      payload: {
        username: 'owner_history',
        displayName: '主人',
        password: 'Password#2026',
      },
    });
    const ownerToken = ownerRes.json().data.accessToken as string;

    // 初始没有历史
    const emptyMembers = await app.app.inject({
      method: 'GET',
      url: '/api/v1/family/members',
      headers: auth(ownerToken),
    });
    expect(emptyMembers.statusCode).toBe(200);
    expect(emptyMembers.json().data.hasHistory).toBe(false);
    expect(
      emptyMembers.json().data.items.some(
        (item: { status?: string }) => item.status === 'removed'
      )
    ).toBe(false);

    const emptyInvites = await app.app.inject({
      method: 'GET',
      url: '/api/v1/family/invites',
      headers: auth(ownerToken),
    });
    expect(emptyInvites.statusCode).toBe(200);
    expect(emptyInvites.json().data.hasHistory).toBe(false);

    // 邀请家人加入，使邀请码 1 变为已用完
    const invite1 = await app.app.inject({
      method: 'POST',
      url: '/api/v1/family/invites',
      headers: auth(ownerToken),
      payload: { expiresHours: 24, maxUses: 1 },
    });
    const join = await app.app.inject({
      method: 'POST',
      url: '/api/v1/auth/join-invite',
      payload: {
        inviteCode: invite1.json().data.code as string,
        displayName: '家人甲',
        username: 'family_history',
        password: 'FamilyPass#2026',
        deviceType: 'android',
      },
    });
    expect(join.statusCode).toBe(201);
    const familyId = join.json().data.user.id as string;

    // 邀请码 2 作废；邀请码 3 保持有效
    const invite2 = await app.app.inject({
      method: 'POST',
      url: '/api/v1/family/invites',
      headers: auth(ownerToken),
      payload: { expiresHours: 24, maxUses: 1 },
    });
    await app.app.inject({
      method: 'DELETE',
      url: `/api/v1/family/invites/${invite2.json().data.id as string}`,
      headers: auth(ownerToken),
    });
    const invite3 = await app.app.inject({
      method: 'POST',
      url: '/api/v1/family/invites',
      headers: auth(ownerToken),
      payload: { expiresHours: 24, maxUses: 1 },
    });
    const validCode = invite3.json().data.code as string;

    // 默认只看到有效邀请码，但 hasHistory=true
    const validInvites = await app.app.inject({
      method: 'GET',
      url: '/api/v1/family/invites',
      headers: auth(ownerToken),
    });
    expect(validInvites.json().data.hasHistory).toBe(true);
    expect(
      validInvites.json().data.items.map(
        (item: { code: string }) => item.code
      )
    ).toEqual([validCode]);

    const allInvites = await app.app.inject({
      method: 'GET',
      url: '/api/v1/family/invites?includeHistory=1',
      headers: auth(ownerToken),
    });
    expect(allInvites.json().data.items).toHaveLength(3);
    expect(
      allInvites.json().data.items.map(
        (item: { code: string }) => item.code
      )
    ).toEqual(
      expect.arrayContaining([
        invite1.json().data.code,
        invite2.json().data.code,
        validCode,
      ])
    );

    // 移除家人甲（归档），默认成员列表不再显示，hasHistory=true
    const removed = await app.app.inject({
      method: 'DELETE',
      url: `/api/v1/family/members/${familyId}`,
      headers: auth(ownerToken),
      payload: { dataPolicy: 'archive' },
    });
    expect(removed.statusCode).toBe(200);

    const activeMembers = await app.app.inject({
      method: 'GET',
      url: '/api/v1/family/members',
      headers: auth(ownerToken),
    });
    expect(activeMembers.json().data.hasHistory).toBe(true);
    expect(
      activeMembers.json().data.items.some(
        (item: { id: string }) => item.id === familyId
      )
    ).toBe(false);

    const allMembers = await app.app.inject({
      method: 'GET',
      url: '/api/v1/family/members?includeRemoved=1',
      headers: auth(ownerToken),
    });
    const removedMember = allMembers
      .json()
      .data.items.find((item: { id: string }) => item.id === familyId);
    expect(removedMember?.status).toBe('removed');
  }, 30000);
});
