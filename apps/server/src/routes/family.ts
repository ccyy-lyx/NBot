/**
 * 家庭成员与邀请码管理路由（apps/server，全部 [主人] 专属）
 * 职责：生成/查看/作废家庭邀请码、查看成员列表、停用或移除成员（二选一 archive 归档 / purge 清空）并秒级踢断在线端。
 */
import type { FastifyInstance } from 'fastify';
import type { ChatPdfDraftService } from '../services/chatPdfDrafts.js';
import {
  CreateInviteReqSchema,
  createSuccess,
  ErrorCode,
  RemoveMemberReqSchema,
  UuidSchema,
  type InviteSummary,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import {
  generateInviteCode,
  toUserSummary,
  type UserPurgeHook,
  type UserRow,
} from '../services/authService.js';
import type { ClientHub } from '../ws/clientHub.js';

export interface FamilyRouteOptions {
  /** S9：成员角色变化/停用/移除后同步冻结该账号名下旧设备连接与活动会话。 */
  onUserAuthorizationInvalidated?: (input: {
    ownerId: string;
    reason: string;
  }) => Promise<void> | void;
}

interface InviteDbRow {
  id: string;
  code: string;
  max_uses: number;
  used_count: number;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  created_at: Date | string;
}

function toInviteSummary(row: InviteDbRow): InviteSummary {
  return {
    id: row.id,
    code: row.code,
    qrPayload: `nbot://join?code=${row.code}`,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    expiresAt:
      row.expires_at instanceof Date
        ? row.expires_at.toISOString()
        : String(row.expires_at),
    revokedAt: row.revoked_at
      ? row.revoked_at instanceof Date
        ? row.revoked_at.toISOString()
        : String(row.revoked_at)
      : null,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  };
}

export function registerFamilyRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  clientHub: ClientHub,
  purgeHooks: UserPurgeHook[],
  pdfDrafts: ChatPdfDraftService,
  options?: FamilyRouteOptions
): void {
  // 列出家庭邀请码（仅主人）：默认只返回当前可用；includeHistory=1 才返回历史记录
  app.get(
    '/api/v1/family/invites',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const query = request.query as { includeHistory?: string };
      const includeHistory = query.includeHistory === '1';
      const rows = await dbContext.query<InviteDbRow & Record<string, unknown>>(
        `SELECT id, code, max_uses, used_count, expires_at, revoked_at, created_at
         FROM family_invites
         ${
           includeHistory
             ? ''
             : 'WHERE revoked_at IS NULL AND used_count < max_uses AND expires_at > NOW()'
         }
         ORDER BY created_at DESC`
      );
      const historyRows = await dbContext.query<{ exists: boolean }>(
        `SELECT EXISTS(
           SELECT 1 FROM family_invites
           WHERE revoked_at IS NOT NULL
              OR used_count >= max_uses
              OR expires_at <= NOW()
         ) AS exists`
      );
      return createSuccess({
        items: rows.map(toInviteSummary),
        hasHistory: historyRows[0]?.exists === true,
      });
    }
  );

  // 生成一次性或带有效期的家庭邀请码（仅主人）
  app.post(
    '/api/v1/family/invites',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = CreateInviteReqSchema.parse(request.body ?? {});
      const code = generateInviteCode();
      const expiresAt = new Date(
        Date.now() + body.expiresHours * 3600 * 1000
      ).toISOString();

      const rows = await dbContext.query<InviteDbRow & Record<string, unknown>>(
        `INSERT INTO family_invites (code, created_by, max_uses, expires_at)
         VALUES ($1, $2, $3, $4)
         RETURNING id, code, max_uses, used_count, expires_at, revoked_at, created_at`,
        [code, request.authUser!.id, body.maxUses, expiresAt]
      );
      return reply.status(201).send(createSuccess(toInviteSummary(rows[0])));
    }
  );

  // 作废指定邀请码（仅主人）
  app.delete(
    '/api/v1/family/invites/:inviteId',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { inviteId } = request.params as { inviteId: string };
      UuidSchema.parse(inviteId);
      const rows = await dbContext.query<InviteDbRow & Record<string, unknown>>(
        `UPDATE family_invites
         SET revoked_at = NOW()
         WHERE id = $1 AND revoked_at IS NULL
         RETURNING id, code, max_uses, used_count, expires_at, revoked_at, created_at`,
        [inviteId]
      );
      if (rows.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Invite ${inviteId} not found or already revoked`,
          userMessage: '邀请码不存在或已作废',
        });
      }
      return createSuccess(toInviteSummary(rows[0]));
    }
  );

  // 查看家庭成员列表（仅主人；默认隐藏已移除；includeRemoved=1 才返回历史记录；严禁返回 password_hash）
  app.get(
    '/api/v1/family/members',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const query = request.query as { includeRemoved?: string };
      const includeRemoved = query.includeRemoved === '1';
      const rows = await dbContext.query<UserRow & Record<string, unknown>>(
        `SELECT id, username, display_name, NULL::text AS password_hash, role, status, token_version, avatar_color, created_at
         FROM users
         ${includeRemoved ? '' : "WHERE status <> 'removed'"}
         ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END, created_at ASC`
      );
      const historyRows = await dbContext.query<{ exists: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM users WHERE status = 'removed') AS exists`
      );
      return createSuccess({
        items: rows.map(toUserSummary),
        hasHistory: historyRows[0]?.exists === true,
      });
    }
  );

  // 一键停用成员并踢断其全部在线设备（仅主人）
  app.post(
    '/api/v1/family/members/:userId/disable',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { userId } = request.params as { userId: string };
      UuidSchema.parse(userId);

      const target = await dbContext.withTransaction(async (tx) => {
        const rows = await tx.query<UserRow & Record<string, unknown>>(
          `SELECT id, username, display_name, password_hash, role, status, token_version, avatar_color, created_at
           FROM users WHERE id = $1 FOR UPDATE`,
          [userId]
        );
        const user = rows[0];
        if (!user) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `User ${userId} not found`,
            userMessage: '未找到该家庭成员',
          });
        }
        if (user.role === 'owner') {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Cannot disable owner account',
            userMessage: '不能停用主人管理员账号',
          });
        }
        if (user.status === 'removed') {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.CONFLICT,
            message: 'Cannot disable an already removed member',
            userMessage: '该成员已被移除，无法再改为停用状态',
          });
        }

        await tx.query(
          `UPDATE users SET status = 'disabled', token_version = token_version + 1, updated_at = NOW() WHERE id = $1`,
          [userId]
        );
        await tx.query(
          `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
          [userId]
        );
        await tx.query('DELETE FROM chat_pdf_drafts WHERE uploader_user_id = $1', [userId]);
        return user;
      });

      pdfDrafts.abortUser(target.id);
      clientHub.revokeUserSockets(target.id, '账号已被主人停用，已下线');
      try {
        await options?.onUserAuthorizationInvalidated?.({
          ownerId: target.id,
          reason: 'account_disabled',
        });
      } catch (error) {
        app.log.warn(
          { userId: target.id, err: error instanceof Error ? error.message : String(error) },
          '停用成员后设备授权失效清理失败'
        );
      }
      return createSuccess({ userId: target.id, status: 'disabled' });
    }
  );

  // 移除成员（仅主人）：支持 archive 归档保留 或 purge 永久清空，并毫秒级吊销全端令牌
  app.delete(
    '/api/v1/family/members/:userId',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { userId } = request.params as { userId: string };
      UuidSchema.parse(userId);
      const body = RemoveMemberReqSchema.parse(request.body);

      await dbContext.withTransaction(async (tx) => {
        const rows = await tx.query<UserRow & Record<string, unknown>>(
          `SELECT id, role, status FROM users WHERE id = $1 FOR UPDATE`,
          [userId]
        );
        const user = rows[0];
        if (!user) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `User ${userId} not found`,
            userMessage: '未找到该家庭成员',
          });
        }
        if (user.role === 'owner') {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Cannot remove owner account',
            userMessage: '不能移除主人管理员账号',
          });
        }

        // 原子更新状态、递增 token_version 令所有 JWT 秒级失效并吊销刷新会话
        await tx.query(
          `UPDATE users SET status = 'removed', token_version = token_version + 1, updated_at = NOW() WHERE id = $1`,
          [userId]
        );
        await tx.query(
          `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
          [userId]
        );
        await tx.query('DELETE FROM chat_pdf_drafts WHERE uploader_user_id = $1', [userId]);

        if (body.dataPolicy === 'purge') {
          // 永久清空成员档案与已注册的聊天/私密记忆数据
          await tx.query(`DELETE FROM member_profiles WHERE user_id = $1`, [
            userId,
          ]);
          for (const hook of purgeHooks) {
            await hook(tx, userId);
          }
        }
      });

      // 事务提交后立刻向目标成员所有活跃 WebSocket 推 session.revoked 并断连
      pdfDrafts.abortUser(userId);
      clientHub.revokeUserSockets(userId, '账号已被主人移除，已下线');
      try {
        await options?.onUserAuthorizationInvalidated?.({
          ownerId: userId,
          reason: 'account_removed',
        });
      } catch (error) {
        app.log.warn(
          { userId, err: error instanceof Error ? error.message : String(error) },
          '移除成员后设备授权失效清理失败'
        );
      }

      return createSuccess({
        userId,
        status: 'removed',
        dataPolicy: body.dataPolicy,
      });
    }
  );
}
