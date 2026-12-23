import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signEd25519,
} from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  ErrorCode,
  WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
  WORKER_PERMIT_FRAMES,
  WorkerDeviceChallengeGrantSchema,
  WorkerDeviceIssueRespSchema,
  WorkerDeviceRegisteredSchema,
  WorkerDeviceTicketRespSchema,
  buildWorkerDeviceSigningMessage,
  decodeWorkerDeviceSigningBytes,
  encodeWorkerDeviceSigningBytes,
  type WorkerDeviceSigningContext,
} from '@nbot/shared';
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

  it('S9 角色降级与按 sid 退出：真实断设备连接、冻结旧会话，其他登录 sid 与邻机不受影响', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      workerToken: `s9-worker-${randomBytes(8).toString('hex')}`,
      enableBackupScheduler: false,
      workerGraceMs: 120,
    });
    try {
      const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = address.replace(/^http/, 'ws');
      const request = async (
        method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
        url: string,
        payload?: unknown,
        token?: string
      ) => {
        const res = await bundle.app.inject({
          method,
          url,
          ...(payload === undefined ? {} : { payload: payload as object }),
          headers: token ? { authorization: `Bearer ${token}` } : undefined,
        });
        return { statusCode: res.statusCode, json: () => res.json(), body: res.body };
      };
      const usernameA = `owner_a_${randomUUID().slice(0, 6)}`;
      const passwordA = 'OwnerPass#1';
      const setup = await request('POST', '/api/v1/auth/setup-owner', {
        username: usernameA,
        displayName: '主人甲',
        password: passwordA,
        deviceType: 'web',
      });
      expect(setup.statusCode).toBe(201);
      const ownerAId = setup.json().data.user.id as string;
      const ownerAToken = setup.json().data.accessToken as string;
      const loginDesktop = async (username: string, password: string) => {
        const res = await request('POST', '/api/v1/auth/login', {
          username,
          password,
          deviceType: 'desktop',
          deviceLabel: '验收桌面',
        });
        expect(res.statusCode).toBe(200);
        const token = res.json().data.accessToken as string;
        const refreshToken = res.json().data.refreshToken as string;
        const me = await request('GET', '/api/v1/auth/me', undefined, token);
        expect(me.statusCode).toBe(200);
        return { token, refreshToken, sid: me.json().data.sid as string };
      };
      const aDesktop = await loginDesktop(usernameA, passwordA);

      interface ConnectedDevice {
        installId: string;
        receiptStoreId: string;
        nodeId: string;
        ws: WebSocket;
        frames: Array<{ type?: string; payload?: Record<string, unknown> }>;
        closed: Promise<{ code: number; reason: string }>;
      }
      const pairAndConnect = async (token: string): Promise<ConnectedDevice> => {
        const pair = generateKeyPairSync('ed25519');
        const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
        const raw = Buffer.from(spki.subarray(spki.length - 32));
        const hostname = `验收机-${randomUUID().slice(0, 6)}`;
        const challenge = await request(
          'POST',
          '/api/v1/code/worker-devices/challenges',
          {
            purpose: 'initial',
            clientRequestId: randomUUID(),
            attemptId: randomUUID(),
            installationPublicKey: raw.toString('base64url'),
            hostname,
          },
          token
        );
        expect(challenge.statusCode).toBe(200);
        const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
        const text = decodeWorkerDeviceSigningBytes(grant.signingBytes);
        const ctx: WorkerDeviceSigningContext = JSON.parse(text);
        expect(buildWorkerDeviceSigningMessage(ctx)).toBe(text);
        expect(encodeWorkerDeviceSigningBytes(ctx)).toBe(grant.signingBytes);
        const issue = await request(
          'POST',
          `/api/v1/code/worker-devices/${grant.installId}/issue`,
          {
            expectedRevision: 0,
            attemptId: grant.attemptId,
            intent: 'initial',
            hostname,
            installationProof: {
              challengeId: grant.challengeId,
              signature: signEd25519(
                null,
                Buffer.from(grant.signingBytes, 'base64url'),
                pair.privateKey
              ).toString('base64url'),
            },
          },
          token
        );
        expect(issue.statusCode).toBe(201);
        const issued = WorkerDeviceIssueRespSchema.parse(issue.json().data);
        const ticketRes = await request(
          'POST',
          `/api/v1/code/worker-devices/${issued.installId}/ticket`,
          { expectedRevision: issued.revision, credential: issued.credential },
          token
        );
        expect(ticketRes.statusCode).toBe(200);
        const ticket = WorkerDeviceTicketRespSchema.parse(ticketRes.json().data);
        const ws = new WebSocket(`${wsBase}/ws/worker`, {
          headers: { 'x-worker-device-ticket': ticket.ticket },
        });
        const frames: ConnectedDevice['frames'] = [];
        let resolveClosed!: (value: { code: number; reason: string }) => void;
        const closed = new Promise<{ code: number; reason: string }>((resolve) => {
          resolveClosed = resolve;
        });
        ws.on('message', (data) => {
          try {
            const parsed = JSON.parse(String(data)) as {
              type?: string;
              payload?: Record<string, unknown>;
              method?: string;
              reqId?: string;
            };
            frames.push(parsed);
            // 设备票连接完成真实执行许可确认后才允许直发与任务执行。
            if (parsed.type === WORKER_PERMIT_FRAMES.challenge && parsed.payload && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: WORKER_PERMIT_FRAMES.request,
                payload: {
                  connectionId: parsed.payload.connectionId,
                  sequence: parsed.payload.sequence,
                  challengeId: parsed.payload.challengeId,
                },
              }));
            } else if (parsed.type === WORKER_PERMIT_FRAMES.granted && parsed.payload && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: WORKER_PERMIT_FRAMES.confirm,
                payload: {
                  connectionId: parsed.payload.connectionId,
                  sequence: parsed.payload.sequence,
                  challengeId: parsed.payload.challengeId,
                },
              }));
            }
            if (parsed.type === 'rpc.request' && parsed.method && typeof parsed.reqId === 'string') {
              ws.send(
                JSON.stringify({
                  type: 'rpc.response',
                  reqId: parsed.reqId,
                  ok: true,
                  data: {
                    authorizedDirs: [],
                    authorizationApplied: true,
                    status: 'recovered',
                  },
                })
              );
            }
          } catch {
            // 忽略
          }
        });
        ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }));
        ws.on('error', () => undefined);
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', reject);
        });
        const receiptStoreId = randomUUID();
        ws.send(
          JSON.stringify({
            type: 'worker.hello',
            payload: {
              installId: issued.installId,
              nodeKey: `auth-s9-${issued.installId.slice(0, 8)}`,
              hostname,
              platform: 'win32',
              agents: { codex: { ready: true, version: 'mock-s9' } },
              authorizedDirs: [],
              authorizationSync: 3,
              dispatchProtocol: 1,
              receiptStoreId,
              contextProtocol: 1,
              executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
            },
          })
        );
        const registeredFrame = await vi.waitFor(
          () => {
            const frame = frames.find((item) => item.type === 'worker.registered');
            expect(frame).toBeDefined();
            return frame!;
          },
          { timeout: 5000, interval: 20 }
        );
        const registered = WorkerDeviceRegisteredSchema.parse(registeredFrame.payload);
        await vi.waitFor(
          () => {
            expect(bundle.workerHub.captureCodeDispatchConnectionForNode(registered.workerNodeId)).not.toBeNull();
          },
          { timeout: 5000, interval: 20 }
        );
        return {
          installId: issued.installId,
          receiptStoreId,
          nodeId: registered.workerNodeId,
          ws,
          frames,
          closed,
        };
      };
      const startWork = async (
        token: string,
        device: ConnectedDevice,
        clientMsgId: string,
        runId: string
      ) => {
        const project = await request(
          'POST',
          '/api/v1/code/projects',
          {
            name: `auth-s9-${clientMsgId}`,
            absPath: `/tmp/auth-s9/${clientMsgId}`,
            installId: device.installId,
          },
          token
        );
        expect(project.statusCode).toBe(201);
        const session = await request(
          'POST',
          '/api/v1/code/sessions',
          { projectId: project.json().data.id, agentId: 'codex' },
          token
        );
        expect(session.statusCode).toBe(201);
        const sessionId = session.json().data.id as string;
        const content = `原始正文-${clientMsgId}`;
        const sent = await request(
          'POST',
          `/api/v1/code/sessions/${sessionId}/messages`,
          { content, clientMsgId },
          token
        );
        expect(sent.statusCode).toBe(201);
        let dispatchSeq = '';
        await vi.waitFor(
          () => {
            const frame = device.frames.find(
              (item) =>
                item.type === 'code.run_turn' && item.payload?.clientMsgId === clientMsgId
            );
            expect(frame).toBeDefined();
            dispatchSeq = String(frame!.payload!.dispatchSeq);
          },
          { timeout: 5000, interval: 20 }
        );
        device.ws.send(
          JSON.stringify({
            type: 'code.queue_ack',
            payload: {
              sessionId,
              clientMsgId,
              runId,
              dispatchSeq,
              receiptStoreId: device.receiptStoreId,
            },
          })
        );
        await vi.waitFor(
          async () => {
            const rows = await bundle.dbContext.query<{ dispatch_run_id: string | null }>(
              `SELECT dispatch_run_id FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
              [sessionId, clientMsgId]
            );
            expect(rows[0]?.dispatch_run_id).toBe(runId);
          },
          { timeout: 5000, interval: 20 }
        );
        return { sessionId, clientMsgId, content, runId };
      };

      const deviceA = await pairAndConnect(aDesktop.token);
      const workA = await startWork(aDesktop.token, deviceA, 'sid-work-a', 'run-sid-a');
      const invite = await request(
        'POST',
        '/api/v1/family/invites',
        { expiresHours: 24, maxUses: 1 },
        ownerAToken
      );
      expect(invite.statusCode).toBe(201);
      const join = await request('POST', '/api/v1/auth/join-invite', {
        inviteCode: invite.json().data.code,
        username: `family_b_${randomUUID().slice(0, 6)}`,
        displayName: '家人乙',
        password: 'FamilyPass#2',
        deviceType: 'web',
      });
      expect(join.statusCode).toBe(201);
      const familyToken = join.json().data.accessToken as string;

      // 同一主人两个桌面登录各自持不同 sid；退出 sid1 只冻结并断开设备 A，
      // 设备 B 及其运行中旧轮保持在线运行；随后模拟中枢降级角色并观察主体级收口。
      const aDesktop2 = await loginDesktop(usernameA, passwordA);
      expect(aDesktop.token.length).toBeGreaterThan(0);
      expect(aDesktop2.sid).not.toBe(aDesktop.sid);
      const deviceB = await pairAndConnect(aDesktop2.token);
      const workB = await startWork(aDesktop2.token, deviceB, 'sid-work-b', 'run-sid-b');

      const logout1 = await request('POST', '/api/v1/auth/logout', {
        refreshToken: aDesktop.refreshToken,
      });
      expect(logout1.statusCode).toBe(200);
      await expect(deviceA.closed).resolves.toMatchObject({ code: 4001 });
      await vi.waitFor(
        async () => {
          const [session] = await bundle.dbContext.query<{
            status: string;
            stop_epoch: string;
            ack_epoch: string;
            stop_run_id: string | null;
            close_reason: string | null;
            content: string;
          }>(
            `SELECT s.status, s.dispatch_stop_epoch::text AS stop_epoch,
                    COALESCE(s.dispatch_stop_ack_epoch, 0)::text AS ack_epoch,
                    s.dispatch_stop_run_id AS stop_run_id,
                    m.dispatch_close_reason AS close_reason, m.content
               FROM code_sessions s JOIN code_messages m ON m.code_session_id = s.id
              WHERE s.id = $1::uuid AND m.client_msg_id = $2`,
            [workA.sessionId, workA.clientMsgId]
          );
          expect(session).toMatchObject({
            status: 'interrupted_offline',
            stop_epoch: '1',
            ack_epoch: '0',
            stop_run_id: 'run-sid-a',
            close_reason: 'interrupted',
            content: workA.content,
          });
        },
        { timeout: 5000, interval: 20 }
      );
      expect(deviceB.ws.readyState).toBe(WebSocket.OPEN);
      const [sessionBWhileOnline] = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1::uuid`,
        [workB.sessionId]
      );
      expect(sessionBWhileOnline?.status).toBe('running');
      const statusB = await request(
        'GET',
        `/api/v1/code/worker-devices/${deviceB.installId}`,
        undefined,
        aDesktop2.token
      );
      expect(statusB.statusCode).toBe(200);
      expect(statusB.json().data).toMatchObject({ online: true, canDispatch: true });
      expect((await request('GET', '/api/v1/auth/me', undefined, aDesktop.token)).statusCode).toBe(401);
      expect((await request('GET', '/api/v1/auth/me', undefined, aDesktop2.token)).statusCode).toBe(200);
      expect((await request('POST', '/api/v1/auth/refresh', { refreshToken: aDesktop.refreshToken })).statusCode).toBe(401);

      // 角色降级：中枢角色事务提交（角色变更、令牌换代、旧会话吊销）；旧身份迟到派发触发主体级失效。
      await bundle.dbContext.withTransaction(async (tx) => {
        await tx.query(
          `UPDATE users SET role = 'family', token_version = token_version + 1, updated_at = NOW() WHERE id = $1::uuid`,
          [ownerAId]
        );
        await tx.query(
          `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1::uuid AND revoked_at IS NULL`,
          [ownerAId]
        );
      });
      const deviceBFrameCountBefore = deviceB.frames.length;
      const lateSend = await request(
        'POST',
        `/api/v1/code/sessions/${workB.sessionId}/messages`,
        { content: '降级后迟到正文', clientMsgId: 'role-late-1' },
        aDesktop2.token
      );
      expect(lateSend.statusCode).toBe(401);
      await expect(deviceB.closed).resolves.toMatchObject({ code: 4001 });
      await vi.waitFor(
        async () => {
          const [session] = await bundle.dbContext.query<{
            status: string;
            stop_epoch: string;
            ack_epoch: string;
            stop_run_id: string | null;
            close_reason: string | null;
            content: string;
          }>(
            `SELECT s.status, s.dispatch_stop_epoch::text AS stop_epoch,
                    COALESCE(s.dispatch_stop_ack_epoch, 0)::text AS ack_epoch,
                    s.dispatch_stop_run_id AS stop_run_id,
                    m.dispatch_close_reason AS close_reason, m.content
               FROM code_sessions s JOIN code_messages m ON m.code_session_id = s.id
              WHERE s.id = $1::uuid AND m.client_msg_id = $2`,
            [workB.sessionId, workB.clientMsgId]
          );
          expect(session).toMatchObject({
            status: 'interrupted_offline',
            stop_epoch: '1',
            ack_epoch: '0',
            stop_run_id: 'run-sid-b',
            close_reason: 'interrupted',
            content: workB.content,
          });
        },
        { timeout: 5000, interval: 20 }
      );
      const newFrames = deviceB.frames
        .slice(deviceBFrameCountBefore)
        .filter((frame) => frame.type === 'code.run_turn' || frame.type === 'code.dispatch');
      expect(newFrames).toEqual([]);
      const lateMessageRows = await bundle.dbContext.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
        [workB.sessionId, 'role-late-1']
      );
      expect(lateMessageRows[0]?.cnt).toBe('0');
      expect(
        (
          await bundle.dbContext.query<{ role: string }>(
            'SELECT role FROM users WHERE id = $1::uuid',
            [ownerAId]
          )
        )[0]?.role
      ).toBe('family');
      const ownerAAfterDemote = await request(
        'GET',
        '/api/v1/family/members',
        undefined,
        aDesktop2.token
      );
      expect(ownerAAfterDemote.statusCode).toBe(401);
      const aDesktopRefresh = await request('POST', '/api/v1/auth/refresh', {
        refreshToken: aDesktop2.refreshToken,
      });
      expect(aDesktopRefresh.statusCode).toBe(401);
      const familyMe = await request('GET', '/api/v1/auth/me', undefined, familyToken);
      expect(familyMe.statusCode).toBe(200);
      expect(familyMe.json().data.user.role).toBe('family');
    } finally {
      await bundle.close();
    }
  });
});
