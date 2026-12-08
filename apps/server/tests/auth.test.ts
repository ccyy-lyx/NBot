import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ErrorCode } from '@nbot/shared';
import { createApp } from '../src/app.js';

/** 辅助方法：建立真实 WebSocket 连接，支持首帧 auth 认证或 Bearer 请求头认证 */
function openWs(
  url: string,
  options: { firstFrameToken?: string; headers?: Record<string, string> } = {}
): Promise<{
  ws: WebSocket;
  events: Array<{ type: string; payload: Record<string, unknown> }>;
  closed: Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: options.headers });
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    let resolveClosed!: (v: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((r) => {
      resolveClosed = r;
    });

    ws.on('message', (data) => {
      try {
        events.push(JSON.parse(String(data)));
      } catch {
        // 忽略非 JSON
      }
    });
    ws.on('close', (code, reason) => {
      resolveClosed({ code, reason: reason.toString('utf8') });
    });
    ws.once('open', () => {
      if (options.firstFrameToken) {
        ws.send(JSON.stringify({ type: 'auth', token: options.firstFrameToken }));
      }
      resolve({ ws, events, closed });
    });
    ws.once('error', reject);
  });
}

describe('S1 账号鉴权、邀请码加入、成员秒级移除与 WebSocket 隔离验证', () => {
  const testMasterKey = 'nbot-s1-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-s1-test-jwt-secret-32bytes!';

  // 场景：主人初始化、一次性邀请码、越权 403、首帧 WS 认证与秒级踢断、archive 与 purge 双策略
  it('主人初始化 -> 一次性邀请码加入 -> 二次失效 -> 越权 403 -> 首帧 WS 秒级断连与吊销', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
    });

    try {
      const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = address.replace(/^http/, 'ws');

      // 0. 首启状态应为未初始化主人
      const statusBefore = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/auth/status',
      });
      expect(statusBefore.json().data.hasOwner).toBe(false);

      // 1. 并发初始化主人：数据库单主人唯一索引保证仅 1 个成功、另 1 个返 409 CONFLICT
      const [setupA, setupB] = await Promise.all([
        bundle.app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup-owner',
          payload: {
            username: 'owner_home',
            displayName: '主人',
            password: 'StrongPassword#2026',
            deviceType: 'web',
          },
        }),
        bundle.app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup-owner',
          payload: {
            username: 'owner_race',
            displayName: '竞态主人',
            password: 'StrongPassword#2026',
            deviceType: 'web',
          },
        }),
      ]);
      const statuses = [setupA.statusCode, setupB.statusCode].sort();
      expect(statuses).toEqual([201, 409]);

      const winner = setupA.statusCode === 201 ? setupA.json() : setupB.json();
      expect(winner.ok).toBe(true);
      expect(winner.data.user.role).toBe('owner');
      expect(winner.data.user.password_hash).toBeUndefined();
      const ownerToken: string = winner.data.accessToken;
      const ownerId: string = winner.data.user.id;
      const ownerUsername: string = winner.data.user.username;

      // 主人口令登录与主动退出吊销 refreshToken
      const loginRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          username: ownerUsername,
          password: 'StrongPassword#2026',
          deviceType: 'desktop',
        },
      });
      expect(loginRes.statusCode).toBe(200);
      expect(loginRes.json().data.user.id).toBe(ownerId);
      const desktopRefresh: string = loginRes.json().data.refreshToken;

      const logoutRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        payload: { refreshToken: desktopRefresh },
      });
      expect(logoutRes.statusCode).toBe(200);
      const refreshAfterLogout = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: desktopRefresh },
      });
      expect(refreshAfterLogout.statusCode).toBe(401);

      // 2. 主人生成一次性家庭邀请码（maxUses = 1），并发抢码仅允许 1 人成功
      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 1 },
      });
      expect(invRes.statusCode).toBe(201);
      const inviteCode: string = invRes.json().data.code;
      expect(invRes.json().data.qrPayload).toContain(inviteCode);

      const [joinA, joinB] = await Promise.all([
        bundle.app.inject({
          method: 'POST',
          url: '/api/v1/auth/join-invite',
          payload: {
            inviteCode,
            displayName: '伴侣',
            username: 'partner_a',
            password: 'FamilyPass#1',
            deviceType: 'android',
          },
        }),
        bundle.app.inject({
          method: 'POST',
          url: '/api/v1/auth/join-invite',
          payload: {
            inviteCode,
            displayName: '并发重复者',
            username: 'partner_b',
            password: 'FamilyPass#2',
            deviceType: 'web',
          },
        }),
      ]);
      expect([joinA.statusCode, joinB.statusCode].sort()).toEqual([201, 400]);

      const partnerAuth = (joinA.statusCode === 201 ? joinA : joinB).json().data;
      const partnerToken: string = partnerAuth.accessToken;
      const partnerId: string = partnerAuth.user.id;
      const partnerPassword =
        partnerAuth.user.username === 'partner_a' ? 'FamilyPass#1' : 'FamilyPass#2';

      // 注册时设置的账号口令可以在退出后再次登录，响应里不能带出口令
      const partnerLogin = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          username: partnerAuth.user.username,
          password: partnerPassword,
        },
      });
      expect(partnerLogin.statusCode).toBe(200);
      expect(partnerLogin.json().data.user.id).toBe(partnerId);
      expect(JSON.stringify(partnerLogin.json())).not.toContain(partnerPassword);

      const dupInv = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const dupCode: string = dupInv.json().data.code;
      const dupJoin = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: dupCode,
          displayName: '重名',
          username: partnerAuth.user.username,
          password: 'FamilyPass#9',
          deviceType: 'web',
        },
      });
      expect(dupJoin.statusCode).toBe(409);
      expect(dupJoin.json().error.userMessage).toContain('已被占用');
      const invitesAfterDup = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      const dupRow = invitesAfterDup.json().data.items.find(
        (item: { code: string }) => item.code === dupCode
      );
      expect(dupRow.usedCount).toBe(0);

      // 自动创建 member_profiles 空档案
      const profileRows = await bundle.dbContext.query<{ nickname: string }>(
        'SELECT nickname FROM member_profiles WHERE user_id = $1',
        [partnerId]
      );
      expect(profileRows).toHaveLength(1);

      // 3. 成员列表永不暴露 password_hash，伴侣越权请求返回 403「无访问权限」
      const membersRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/family/members',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(membersRes.statusCode).toBe(200);
      for (const item of membersRes.json().data.items) {
        expect(item.password_hash).toBeUndefined();
      }

      const forbiddenRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/family/members',
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(forbiddenRes.statusCode).toBe(403);
      expect(forbiddenRes.json().error.code).toBe(ErrorCode.FORBIDDEN);
      expect(forbiddenRes.json().error.userMessage).toBe('无访问权限');

      // 4. 伴侣采用安全首帧 auth（无 URL query 令牌）连接 /ws/client，并支持心跳 pong
      const partnerWs = await openWs(`${wsBase}/ws/client`, {
        firstFrameToken: partnerToken,
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(partnerWs.events.some((e) => e.type === 'ws.connected')).toBe(true);
      partnerWs.ws.send(JSON.stringify({ type: 'ping' }));
      await new Promise((r) => setTimeout(r, 40));
      expect(partnerWs.events.some((e) => e.type === 'pong')).toBe(true);

      // 5. 禁止移除 owner 本身（返回 400）
      const rmOwnerRes = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/family/members/${ownerId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { dataPolicy: 'archive' },
      });
      expect(rmOwnerRes.statusCode).toBe(400);

      // 6. 主人移除伴侣（archive 模式）：WS 立刻收到 session.revoked 并 4001 断开，原 Token 返 401 AUTH_REVOKED
      const rmPartnerRes = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/family/members/${partnerId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { dataPolicy: 'archive' },
      });
      expect(rmPartnerRes.statusCode).toBe(200);
      expect(rmPartnerRes.json().data.dataPolicy).toBe('archive');

      const closeInfo = await partnerWs.closed;
      expect(closeInfo.code).toBe(4001);
      expect(partnerWs.events.some((e) => e.type === 'session.revoked')).toBe(
        true
      );

      const meAfterRevoke = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${partnerToken}` },
      });
      expect(meAfterRevoke.statusCode).toBe(401);
      expect(meAfterRevoke.json().error.code).toBe(ErrorCode.AUTH_REVOKED);

      // 已移除成员严禁再被 disable 倒退为 disabled
      const disableRemoved = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/family/members/${partnerId}/disable`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(disableRemoved.statusCode).toBe(409);

      // 7. 验证作废邀请码、过期邀请码、停用踢断与 purge 彻底清空策略
      const revInvRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 2 },
      });
      const revInv = revInvRes.json().data;
      const doRevoke = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/family/invites/${revInv.id}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(doRevoke.statusCode).toBe(200);
      const joinRevoked = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: revInv.code,
          displayName: '作废测试',
          username: 'revoked_user',
          password: 'Family#2026',
          deviceType: 'web',
        },
      });
      expect(joinRevoked.statusCode).toBe(400);
      expect(joinRevoked.json().error.code).toBe(ErrorCode.INVITE_INVALID);

      // 写入一条已过期邀请码验证过期拦截
      await bundle.dbContext.query(
        `INSERT INTO family_invites (code, created_by, max_uses, expires_at)
         VALUES ('EXPIRED1', $1, 1, NOW() - INTERVAL '1 hour')`,
        [ownerId]
      );
      const joinExpired = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: 'EXPIRED1',
          displayName: '过期测试',
          username: 'expired_user',
          password: 'Family#2026',
          deviceType: 'web',
        },
      });
      expect(joinExpired.statusCode).toBe(400);
      expect(joinExpired.json().error.code).toBe(ErrorCode.INVITE_INVALID);

      // 停用成员触发秒级踢断，随后可执行 purge 彻底清空
      const inv2Res = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 12, maxUses: 1 },
      });
      const join2Res = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: inv2Res.json().data.code,
          displayName: '妈妈',
          username: 'mom_user',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      const momId: string = join2Res.json().data.user.id;
      const momToken: string = join2Res.json().data.accessToken;
      const momWs = await openWs(`${wsBase}/ws/client`, {
        firstFrameToken: momToken,
      });
      await new Promise((r) => setTimeout(r, 60));

      const disableRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/family/members/${momId}/disable`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(disableRes.statusCode).toBe(200);
      expect((await momWs.closed).code).toBe(4001);

      const purgedIds: string[] = [];
      bundle.purgeHooks.push(async (_tx, uid) => {
        purgedIds.push(uid);
      });

      const purgeRes = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/family/members/${momId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { dataPolicy: 'purge' },
      });
      expect(purgeRes.statusCode).toBe(200);
      expect(purgedIds).toEqual([momId]);

      const momProfiles = await bundle.dbContext.query<{ user_id: string }>(
        'SELECT user_id FROM member_profiles WHERE user_id = $1',
        [momId]
      );
      expect(momProfiles).toHaveLength(0);
    } finally {
      await bundle.close();
    }
  });
});
