/**
 * 家庭成员公开基础档案路由（apps/server）
 * 职责：维护家庭成员的称呼、饮食忌口、偏好、生日/纪念日与生活习惯，供家庭群聊与单聊共享参考。
 */
import type { FastifyInstance } from 'fastify';
import {
  createSuccess,
  ErrorCode,
  MemberProfilePatchReqSchema,
  UuidSchema,
  type MemberProfileDto,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';

interface ProfileJoinedRow {
  user_id: string;
  display_name: string;
  nickname: string;
  dietary_notes: string;
  preferences: string;
  important_dates: Array<{ label: string; date: string }>;
  habits: string;
  updated_at: Date | string;
}

function toProfileDto(row: ProfileJoinedRow): MemberProfileDto {
  return {
    userId: row.user_id,
    displayName: row.display_name,
    nickname: row.nickname,
    dietaryNotes: row.dietary_notes,
    preferences: row.preferences,
    importantDates: Array.isArray(row.important_dates)
      ? row.important_dates
      : [],
    habits: row.habits,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

export function registerProfileRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards
): void {
  // 列出全部在册家庭成员的公开基础档案
  app.get(
    '/api/v1/profiles',
    { preHandler: [guards.requireAuth] },
    async () => {
      const rows = await dbContext.query<ProfileJoinedRow & Record<string, unknown>>(
        `SELECT p.user_id, u.display_name, p.nickname, p.dietary_notes, p.preferences, p.important_dates, p.habits, p.updated_at
         FROM member_profiles p
         JOIN users u ON u.id = p.user_id
         WHERE u.status = 'active'
         ORDER BY CASE WHEN u.role = 'owner' THEN 0 ELSE 1 END, u.created_at ASC`
      );
      return createSuccess({ items: rows.map(toProfileDto) });
    }
  );

  // 更新指定家庭成员的公开基础档案（称呼、忌口、偏好、生日等）
  app.patch(
    '/api/v1/profiles/:userId',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const { userId } = request.params as { userId: string };
      UuidSchema.parse(userId);
      const body = MemberProfilePatchReqSchema.parse(request.body);

      const curRows = await dbContext.query<ProfileJoinedRow & Record<string, unknown>>(
        `SELECT p.user_id, u.display_name, p.nickname, p.dietary_notes, p.preferences, p.important_dates, p.habits, p.updated_at
         FROM member_profiles p
         JOIN users u ON u.id = p.user_id
         WHERE p.user_id = $1 AND u.status = 'active'`,
        [userId]
      );
      const cur = curRows[0];
      if (!cur) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Member profile ${userId} not found`,
          userMessage: '未找到该家庭成员的档案',
        });
      }

      await dbContext.query(
        `UPDATE member_profiles
         SET nickname = $1,
             dietary_notes = $2,
             preferences = $3,
             important_dates = $4::jsonb,
             habits = $5,
             updated_at = NOW()
         WHERE user_id = $6`,
        [
          body.nickname ?? cur.nickname,
          body.dietaryNotes ?? cur.dietary_notes,
          body.preferences ?? cur.preferences,
          JSON.stringify(body.importantDates ?? cur.important_dates ?? []),
          body.habits ?? cur.habits,
          userId,
        ]
      );

      const updated = await dbContext.query<ProfileJoinedRow & Record<string, unknown>>(
        `SELECT p.user_id, u.display_name, p.nickname, p.dietary_notes, p.preferences, p.important_dates, p.habits, p.updated_at
         FROM member_profiles p
         JOIN users u ON u.id = p.user_id
         WHERE p.user_id = $1`,
        [userId]
      );
      return createSuccess(toProfileDto(updated[0]));
    }
  );
}
