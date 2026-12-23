/**
 * 认证与账号接入路由（apps/server）
 * 职责：提供系统初始化状态查询、首启创建主人、口令登录、家庭邀请码加入、当前用户信息与刷新令牌续期。
 */
import type { FastifyInstance } from 'fastify';
import {
  createSuccess,
  ErrorCode,
  JoinInviteReqSchema,
  LoginReqSchema,
  RefreshTokenReqSchema,
  SetupOwnerReqSchema,
  type AuthResp,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { hashPassword, sha256Hex, verifyPassword } from '../lib/crypto.js';
import { AppError, authRevokedError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import {
  generateRefreshToken,
  signAccessToken,
  toUserSummary,
  type UserRow,
} from '../services/authService.js';
import {
  issueAttentionWatermarkForActor,
  readDataEpoch,
} from '../services/codeAttentionProtocol.js';
import {
  ATTENTION_COMPAT_ERRORS,
  ATTENTION_REFRESH_INTENT_MAX_USES,
  ATTENTION_REFRESH_INTENT_TTL_MS,
  ATTENTION_REFRESH_PROTOCOL,
  AttentionRefreshReqSchema,
} from '../services/codeAttentionCompatibility.js';

interface InviteRow {
  id: string;
  code: string;
  max_uses: number;
  used_count: number;
  expires_at: Date | string;
  revoked_at: Date | string | null;
}

export interface AuthRouteOptions {
  /** S9：退登事务提交后立即清理该会话对应的设备连接与旧登录代活动会话。 */
  onSessionRevoked?: (input: { userId: string; sid: string; reason: string }) => Promise<void> | void;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  signingSecret: string,
  options?: AuthRouteOptions
): void {
  // 公开接口：检查系统是否已完成主人首启初始化
  app.get('/api/v1/auth/status', async () => {
    const rows = await dbContext.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM users WHERE role = 'owner' AND status = 'active'`
    );
    const hasOwner = Number(rows[0]?.cnt ?? '0') > 0;
    return createSuccess({ hasOwner });
  });

  // 首启创建唯一主人管理员账号（原子校验防并发重复初始化）
  app.post('/api/v1/auth/setup-owner', async (request, reply) => {
    const body = SetupOwnerReqSchema.parse(request.body);
    const passwordHash = await hashPassword(body.password);
    const refresh = generateRefreshToken();

    let result: AuthResp;
    try {
      result = await dbContext.withTransaction<AuthResp>(async (tx) => {
        const existing = await tx.query<{ id: string }>(
          `SELECT id FROM users WHERE role = 'owner' LIMIT 1`
        );
        if (existing.length > 0) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.CONFLICT,
            message: 'Owner account already initialized',
            userMessage: '系统已完成主人账号初始化，请直接登录',
          });
        }

        const inserted = await tx.query<UserRow & Record<string, unknown>>(
          `INSERT INTO users (username, display_name, password_hash, role, status, token_version, avatar_color)
           VALUES ($1, $2, $3, 'owner', 'active', 1, 'slate')
           RETURNING id, username, display_name, password_hash, role, status, token_version, avatar_color, created_at`,
          [body.username, body.displayName, passwordHash]
        );
        const owner = inserted[0];

        // 同步创建成员基础公开档案
        await tx.query(
          `INSERT INTO member_profiles (user_id, nickname) VALUES ($1, $2)`,
          [owner.id, owner.display_name]
        );

        const [ownerSession] = await tx.query<{ id: string }>(
          `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash, data_epoch)
           VALUES ($1, $2, $3, $4, (SELECT data_epoch FROM backup_restore_data_epoch WHERE singleton))
           RETURNING id`,
          [owner.id, body.deviceType, body.deviceLabel, refresh.hash]
        );
        const accessToken = signAccessToken(
          {
            sub: owner.id,
            role: owner.role,
            tv: owner.token_version,
            sid: ownerSession!.id,
            ep: await readDataEpoch(tx),
          },
          signingSecret
        );

        return {
          accessToken,
          refreshToken: refresh.raw,
          user: toUserSummary(owner),
        };
      });
    } catch (err) {
      // 并发初始化命中单主人唯一索引（23505）时统一返回 409 CONFLICT
      const pgCode = (err as { code?: string })?.code;
      if (pgCode === '23505') {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.CONFLICT,
          message: 'Owner account already initialized (unique violation)',
          userMessage: '系统已完成主人账号初始化，请直接登录',
        });
      }
      throw err;
    }

    return reply.status(201).send(createSuccess(result));
  });

  // 账号口令登录
  app.post('/api/v1/auth/login', async (request) => {
    const body = LoginReqSchema.parse(request.body);

    const rows = await dbContext.query<UserRow & Record<string, unknown>>(
      `SELECT id, username, display_name, password_hash, role, status, token_version, avatar_color, created_at
       FROM users WHERE username = $1`,
      [body.username]
    );
    const user = rows[0];
    if (!user || !user.password_hash) {
      throw new AppError({
        statusCode: 401,
        code: ErrorCode.UNAUTHORIZED,
        message: 'Invalid username or password',
        userMessage: '用户名或密码不正确',
      });
    }

    if (user.status !== 'active') {
      throw authRevokedError('账号已被停用或移除');
    }

    const ok = await verifyPassword(body.password, user.password_hash);
    if (!ok) {
      throw new AppError({
        statusCode: 401,
        code: ErrorCode.UNAUTHORIZED,
        message: 'Invalid username or password',
        userMessage: '用户名或密码不正确',
      });
    }

    const refresh = generateRefreshToken();
    const [loginSession] = await dbContext.query<{ id: string }>(
      `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash, data_epoch)
       VALUES ($1, $2, $3, $4, (SELECT data_epoch FROM backup_restore_data_epoch WHERE singleton))
       RETURNING id`,
      [user.id, body.deviceType, body.deviceLabel, refresh.hash]
    );

    const accessToken = signAccessToken(
      {
        sub: user.id,
        role: user.role,
        tv: user.token_version,
        sid: loginSession!.id,
        ep: await readDataEpoch(dbContext),
      },
      signingSecret
    );

    const resp: AuthResp = {
      accessToken,
      refreshToken: refresh.raw,
      user: toUserSummary(user),
    };
    return createSuccess(resp);
  });

  // 家人凭邀请码注册自己的账号和口令（行级锁防并发超额复用）。注册成功后退出可走 /login。
  app.post('/api/v1/auth/join-invite', async (request, reply) => {
    const body = JoinInviteReqSchema.parse(request.body);
    const normalizedCode = body.inviteCode.toUpperCase();
    const passwordHash = await hashPassword(body.password);
    const refresh = generateRefreshToken();

    let result: AuthResp;
    try {
      result = await dbContext.withTransaction<AuthResp>(async (tx) => {
      const inviteRows = await tx.query<InviteRow & Record<string, unknown>>(
        `SELECT id, code, max_uses, used_count, expires_at, revoked_at
         FROM family_invites WHERE code = $1 FOR UPDATE`,
        [normalizedCode]
      );
      const invite = inviteRows[0];

      const now = Date.now();
      const expiresAtMs = invite ? new Date(invite.expires_at).getTime() : 0;
      if (
        !invite ||
        invite.revoked_at !== null ||
        expiresAtMs <= now ||
        invite.used_count >= invite.max_uses
      ) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.INVITE_INVALID,
          message: 'Invite code is invalid, expired, revoked, or exhausted',
          userMessage: '邀请码无效、已过期或已用完，请联系主人重新生成',
        });
      }

      // 扣减邀请码可用次数
      await tx.query(
        `UPDATE family_invites SET used_count = used_count + 1 WHERE id = $1`,
        [invite.id]
      );

      const taken = await tx.query<{ id: string }>(
        `SELECT id FROM users WHERE username = $1`,
        [body.username]
      );
      if (taken.length > 0) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.CONFLICT,
          message: `Username ${body.username} already taken`,
          userMessage: '这个登录账号已被占用，请换一个',
        });
      }

      // 家人自选登录账号，口令只存哈希；创建默认空档案
      const avatarPalette = ['purple', 'teal', 'amber', 'blue', 'mint'] as const;
      const avatarColor = avatarPalette[invite.used_count % avatarPalette.length];

      const userRows = await tx.query<UserRow & Record<string, unknown>>(
        `INSERT INTO users (username, display_name, password_hash, role, status, token_version, avatar_color)
         VALUES ($1, $2, $3, 'family', 'active', 1, $4)
         RETURNING id, username, display_name, password_hash, role, status, token_version, avatar_color, created_at`,
        [body.username, body.displayName, passwordHash, avatarColor]
      );
      const familyUser = userRows[0];

      await tx.query(
        `INSERT INTO member_profiles (user_id, nickname) VALUES ($1, $2)`,
        [familyUser.id, familyUser.display_name]
      );

      const [familySession] = await tx.query<{ id: string }>(
        `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash, data_epoch)
         VALUES ($1, $2, $3, $4, (SELECT data_epoch FROM backup_restore_data_epoch WHERE singleton))
         RETURNING id`,
        [familyUser.id, body.deviceType, body.deviceLabel, refresh.hash]
      );

      const accessToken = signAccessToken(
        {
          sub: familyUser.id,
          role: familyUser.role,
          tv: familyUser.token_version,
          sid: familySession!.id,
          ep: await readDataEpoch(tx),
        },
        signingSecret
      );

      return {
        accessToken,
        refreshToken: refresh.raw,
        user: toUserSummary(familyUser),
      };
    });
    } catch (err) {
      if (err instanceof AppError) throw err;
      const pgCode = (err as { code?: string })?.code;
      if (pgCode === '23505') {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.CONFLICT,
          message: 'Username already taken',
          userMessage: '这个登录账号已被占用，请换一个',
        });
      }
      throw err;
    }

    return reply.status(201).send(createSuccess(result));
  });

  // 刷新访问令牌（成员被停用/移除后同样立即拒绝）
  app.post('/api/v1/auth/refresh', async (request) => {
    const rawBody = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
      ? request.body as Record<string, unknown> : null;
    const explicitProtocol = Boolean(rawBody && ['refreshProtocol', 'sid', 'dataEpoch', 'intentId']
      .some((key) => Object.prototype.hasOwnProperty.call(rawBody, key)));
    if (explicitProtocol) {
      const parsed = AttentionRefreshReqSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Invalid attention refresh request',
          userMessage: '续期请求格式有误，请重新打开页面或重新登录',
        });
      }
      const body = parsed.data;
      const hash = sha256Hex(body.refreshToken);
      return dbContext.withTransaction(async (tx) => {
        // 原子锁定原刷新凭据对应的登录行，核验同登录、同数据代与有界原意图，避免并发重复续期。
        const rows = await tx.query<
          UserRow & { session_id: string; session_revoked: Date | string | null; session_epoch: string | null }
          & Record<string, unknown>
        >(
          `SELECT s.id AS session_id, s.revoked_at AS session_revoked, s.data_epoch::text AS session_epoch,
                  u.id, u.username, u.display_name, u.password_hash, u.role, u.status, u.token_version,
                  u.avatar_color, u.created_at
             FROM user_sessions s
             JOIN users u ON u.id = s.user_id
            WHERE s.refresh_hash = $1
            FOR UPDATE OF s`,
          [hash]
        );
        const row = rows[0];
        if (!row || row.session_revoked !== null || row.status !== 'active' || row.session_id !== body.sid) {
          throw authRevokedError('刷新令牌已失效或登录不匹配');
        }
        const [epochRow] = await tx.query<{ data_epoch: string }>(
          `SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton`
        );
        if (!epochRow?.data_epoch) {
          throw new AppError({
            statusCode: 503,
            code: ErrorCode.INTERNAL_ERROR,
            message: 'Attention data epoch control record is missing',
            userMessage: '收件箱状态暂不可用，请稍后重试',
          });
        }
        // 旧代/跨代会话统一 401：登录行必须持久绑定当前代，不能只凭请求自报代取得新凭据。
        if (row.session_epoch !== epochRow.data_epoch || body.dataEpoch !== epochRow.data_epoch) {
          throw authRevokedError('登录会话已跨数据代，请重新登录');
        }
        // 清理其他已过期意图；与本次 intentId 相同的过期记录保留，按约定返回失败而不是静默重绑。
        await tx.query(
          `DELETE FROM code_attention_refresh_intents
            WHERE expires_at <= clock_timestamp() AND intent_id <> $1::uuid`,
          [body.intentId]
        );
        const [intent] = await tx.query<{ uses: number }>(
          `INSERT INTO code_attention_refresh_intents
             (intent_id, user_id, session_id, data_epoch, uses, first_used_at, expires_at)
           VALUES ($1::uuid, $2, $3, $4::uuid, 1, clock_timestamp(),
                   clock_timestamp() + make_interval(secs => $5::double precision))
           ON CONFLICT (intent_id) DO UPDATE SET uses = code_attention_refresh_intents.uses + 1
             WHERE code_attention_refresh_intents.user_id = EXCLUDED.user_id
               AND code_attention_refresh_intents.session_id = EXCLUDED.session_id
               AND code_attention_refresh_intents.data_epoch = EXCLUDED.data_epoch
               AND code_attention_refresh_intents.expires_at > clock_timestamp()
               AND code_attention_refresh_intents.uses < $6
           RETURNING uses`,
          [
            body.intentId, row.id, row.session_id, epochRow.data_epoch,
            ATTENTION_REFRESH_INTENT_TTL_MS / 1000, ATTENTION_REFRESH_INTENT_MAX_USES,
          ]
        );
        if (!intent) {
          // 原意图已绑定其他登录/代、超过约定次数或已过期：不可自动重试，必须重新取得原操作证据。
          throw new AppError({
            statusCode: 409,
            code: ATTENTION_COMPAT_ERRORS.REFRESH_STALE,
            message: 'Attention refresh intent is stale or mismatched',
            userMessage: '原操作已失效，请重新打开页面后再试',
          });
        }
        await tx.query(
          `UPDATE user_sessions SET last_seen_at = NOW() WHERE id = $1`,
          [row.session_id]
        );
        // 只签发既有签名 JWT；原意图凭据留在服务端有界记录中，不进入令牌回显。
        const accessToken =
          signAccessToken(
            {
              sub: row.id,
              role: row.role,
              tv: row.token_version,
              sid: row.session_id,
              ep: epochRow.data_epoch,
            },
            signingSecret
          );
        return createSuccess({
          accessToken,
          refreshToken: body.refreshToken,
          user: toUserSummary(row),
          refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
          sid: body.sid,
          dataEpoch: epochRow.data_epoch,
          intentId: body.intentId,
        });
      });
    }

    const body = RefreshTokenReqSchema.parse(request.body);
    const hash = sha256Hex(body.refreshToken);

    const rows = await dbContext.query<
      UserRow & { session_id: string; session_revoked: string | null } & Record<
          string,
          unknown
        >
    >(
      `SELECT s.id AS session_id, s.revoked_at AS session_revoked,
              u.id, u.username, u.display_name, u.password_hash, u.role, u.status, u.token_version, u.avatar_color, u.created_at
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.refresh_hash = $1`,
      [hash]
    );

    const row = rows[0];
    if (!row || row.session_revoked !== null || row.status !== 'active') {
      throw authRevokedError('刷新令牌已失效或成员已被移除');
    }
    const [epochRow] = await dbContext.query<{ data_epoch: string; generation: string }>(
      `SELECT data_epoch::text AS data_epoch, generation::text AS generation
         FROM backup_restore_data_epoch WHERE singleton`
    );
    // 恢复控制记录推进换代后，旧协议刷新永久不再签发新代访问令牌，必须经显式登录重新取得当前代凭据。
    if (!epochRow?.data_epoch || BigInt(epochRow.generation) > 1n) {
      throw authRevokedError('恢复换代后旧协议刷新已停用，请重新登录');
    }

    await dbContext.query(
      `UPDATE user_sessions SET last_seen_at = NOW() WHERE id = $1`,
      [row.session_id]
    );

    const accessToken = signAccessToken(
      {
        sub: row.id,
        role: row.role,
        tv: row.token_version,
        sid: row.session_id,
        ep: epochRow.data_epoch,
      },
      signingSecret
    );

    return createSuccess({
      accessToken,
      refreshToken: body.refreshToken,
      user: toUserSummary(row),
    });
  });

  // 主动退出登录：吊销当前设备对应的 refreshToken 会话
  app.post('/api/v1/auth/logout', async (request) => {
    const body = RefreshTokenReqSchema.safeParse(request.body);
    if (body.success) {
      const hash = sha256Hex(body.data.refreshToken);
      const revokedRows = await dbContext.query<{ id: string; user_id: string }>(
        `UPDATE user_sessions SET revoked_at = NOW()
          WHERE refresh_hash = $1 AND revoked_at IS NULL
          RETURNING id::text AS id, user_id::text AS user_id`,
        [hash]
      );
      const revoked = revokedRows[0];
      if (revoked && options?.onSessionRevoked) {
        try {
          await options.onSessionRevoked({
            userId: revoked.user_id,
            sid: revoked.id,
            reason: 'logout',
          });
        } catch (error) {
          // 会话已吊销；设备清理失败在下次鉴权或重连复验时收敛，并记录脱敏原因。
          app.log.warn(
            { err: error instanceof Error ? error.message : String(error) },
            '退出登录后设备授权清理失败'
          );
        }
      }
    }
    return createSuccess({ loggedOut: true });
  });

  // 查询当前已登录成员信息
  app.get(
    '/api/v1/auth/me',
    { preHandler: [guards.requireAuth] },
    async (request, reply) => {
      const u = request.authUser!;
      reply.header('Cache-Control', 'no-store');
      // 旧包冷启动引导入口：缺 sid 或主人令牌未绑定数据代的旧访问令牌沿既有 401 与 /auth/refresh 换发同代凭据。
      if (!u.sid || (u.role === 'owner' && !u.tokenDataEpoch)) {
        throw new AppError({
          statusCode: 401,
          code: ErrorCode.UNAUTHORIZED,
          message: 'Legacy access token requires session upgrade',
          userMessage: '登录状态需要刷新，请重新登录',
        });
      }
      const user = {
        id: u.id,
        username: u.username,
        displayName: u.displayName,
        role: u.role,
        status: u.status,
        avatarColor: u.avatarColor,
        createdAt: u.createdAt,
      };
      // 桌面壳经 /auth/me 核对当前登录是否为桌面会话；设备配对接口同时按服务端记录再校验 device_type=desktop。
      const sessionRows = await dbContext.query<{ device_type: string }>(
        `SELECT device_type FROM user_sessions WHERE id = $1::uuid AND user_id = $2`,
        [u.sid, u.id]
      );
      const deviceType = sessionRows[0]?.device_type ?? null;
      if (u.role !== 'owner') {
        return createSuccess({ user, sid: u.sid, deviceType });
      }
      const watermark = await issueAttentionWatermarkForActor(dbContext, {
        subjectId: u.id,
        sid: u.sid,
        role: u.role,
        tokenVersion: u.tokenVersion,
      });
      return createSuccess({
        user,
        sid: u.sid,
        deviceType,
        dataEpoch: watermark.dataEpoch,
        permissionGeneration: watermark.permissionGeneration,
        watermark: watermark.watermark,
        watermarkSignature: watermark.watermarkSignature,
        watermarkSnapshotAt: watermark.watermarkSnapshotAt,
        watermarkValidUntil: watermark.watermarkValidUntil,
      });
    }
  );
}
