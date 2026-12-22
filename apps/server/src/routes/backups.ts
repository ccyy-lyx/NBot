/**
 * 异地加密备份与一键恢复 HTTP 路由（apps/server，M6 S12 / S11A）
 * 权限红线：全部接口严格仅允许 owner 访问，普通家人访问一律返回 403 FORBIDDEN。
 * 维护期间仅放行健康检查、恢复记录列表、恢复入口与按请求凭证的精确查询；
 * 后三者只验签并核对主人角色，不读取可能正在替换的业务表（精确查询再按绑定核对 sub/tv）。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  BackupConfigReqSchema,
  BackupRestoreReqSchema,
  ErrorCode,
  RestoreRequestStatusReqSchema,
  createSuccess,
} from '@nbot/shared';
import type { AuthGuards } from '../plugins/auth.js';
import { AppError, forbiddenError } from '../lib/errors.js';
import { verifyAccessToken } from '../services/authService.js';
import type { BackupService } from '../services/backupService.js';

interface OwnerTokenIdentity {
  sub: string;
  tokenVersion: number;
}

function unauthorizedError(): AppError {
  return new AppError({
    statusCode: 401,
    code: ErrorCode.UNAUTHORIZED,
    message: 'Missing or invalid Authorization Bearer header',
    userMessage: '请先登录账号',
  });
}

export function registerBackupRoutes(
  app: FastifyInstance,
  guards: AuthGuards,
  backupService: BackupService,
  signingSecret?: string
): void {
  const ownerIdentities = new WeakMap<FastifyRequest, OwnerTokenIdentity>();

  // 维护期间业务表可能正被恢复事务锁定；目录与恢复查询只验签并核对主人角色，
  // 不读取 users 等业务表。精确查询在服务层按当前主人 sub/tv 与持久绑定再次核对。
  const requireOwnerForMaintenance = async (request: FastifyRequest): Promise<void> => {
    if (backupService.isMaintenanceActive() && signingSecret) {
      const header = request.headers.authorization;
      if (!header?.startsWith('Bearer ')) throw unauthorizedError();
      const token = header.slice('Bearer '.length).trim();
      if (!token) throw unauthorizedError();
      const payload = verifyAccessToken(token, signingSecret);
      if (payload.role !== 'owner') {
        throw forbiddenError('Owner role required for backup maintenance endpoint');
      }
      ownerIdentities.set(request, { sub: payload.sub, tokenVersion: payload.tv });
      return;
    }
    await guards.requireOwner(request);
    const authUser = request.authUser;
    if (!authUser) throw unauthorizedError();
    ownerIdentities.set(request, {
      sub: authUser.id,
      tokenVersion: authUser.tokenVersion,
    });
  };

  // 1. 查询脱敏异地备份配置（仅主人）
  app.get(
    '/api/v1/settings/backup',
    { preHandler: [guards.requireOwner] },
    async () => {
      const cfg = await backupService.getConfigDto();
      return createSuccess(cfg);
    }
  );

  // 2. 保存或更新异地加密备份配置（仅主人，凭据 AES-256-GCM 加密存库，编辑留空保原密文）
  app.put(
    '/api/v1/settings/backup',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = BackupConfigReqSchema.parse(request.body);
      const saved = await backupService.saveConfig(body);
      return createSuccess(saved);
    }
  );

  // 3. 查询近期备份与恢复记录及最新未解决失败告警（仅主人；保留原列表并标记精确查询能力版本）
  app.get(
    '/api/v1/backups/runs',
    { preHandler: [requireOwnerForMaintenance] },
    async () => {
      const list = await backupService.listRuns(20);
      return createSuccess(list);
    }
  );

  // 4. 手动立即触发一次全量加密备份（仅主人）
  app.post(
    '/api/v1/backups/run',
    { preHandler: [guards.requireOwner] },
    async () => {
      const run = await backupService.runBackup('manual');
      return createSuccess({ run });
    }
  );

  // 5. 从远端加密备份一键恢复（仅主人，强制 confirmed=true；新客户端携带 requestId 返回请求绑定）
  app.post(
    '/api/v1/backups/restore',
    { preHandler: [requireOwnerForMaintenance] },
    async (request) => {
      const body = BackupRestoreReqSchema.parse(request.body);
      const identity = ownerIdentities.get(request);
      if (body.requestId && !identity) throw unauthorizedError();
      const run = await backupService.restoreBackup(body.objectKey, {
        requestId: body.requestId,
        owner: body.requestId && identity
          ? { sub: identity.sub, tokenVersion: identity.tokenVersion }
          : undefined,
      });
      if (body.requestId) {
        return createSuccess({ requestId: body.requestId, run });
      }
      return createSuccess({ run });
    }
  );

  // 6. 按当前主人与原请求凭证精确查询恢复状态（只读审计绑定，不创建恢复、不进入 URL）
  app.post(
    '/api/v1/backups/restore/status',
    {
      onRequest: async (_request, reply) => {
        reply.header('Cache-Control', 'no-store');
      },
      preHandler: [requireOwnerForMaintenance],
    },
    async (request) => {
      const body = RestoreRequestStatusReqSchema.parse(request.body);
      const identity = ownerIdentities.get(request);
      if (!identity) throw unauthorizedError();
      const status = await backupService.getRestoreRequestStatus(body.requestId, identity);
      return createSuccess({ request: status });
    }
  );
}
