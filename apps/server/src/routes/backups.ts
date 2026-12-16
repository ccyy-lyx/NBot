/**
 * 异地加密备份与一键恢复 HTTP 路由（apps/server，M6 S12）
 * 权限红线：全部 5 条接口严格仅允许 owner 访问，普通家人访问一律返回 403 FORBIDDEN。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  BackupConfigReqSchema,
  BackupRestoreReqSchema,
  createSuccess,
} from '@nbot/shared';
import type { AuthGuards } from '../plugins/auth.js';
import { AppError } from '../lib/errors.js';
import { verifyAccessToken } from '../services/authService.js';
import type { BackupService } from '../services/backupService.js';

export function registerBackupRoutes(
  app: FastifyInstance,
  guards: AuthGuards,
  backupService: BackupService,
  signingSecret?: string
): void {
  // 维护期间业务表可能正被恢复事务锁定；恢复记录查询与恢复入口在保持主人
  // 令牌签名/角色校验的前提下跳过业务库查询，避免等待被恢复表上的 DDL 锁。
  const requireOwnerForMaintenance = async (request: FastifyRequest): Promise<void> => {
    if (backupService.isMaintenanceActive() && signingSecret) {
      const header = request.headers.authorization;
      if (header?.startsWith('Bearer ')) {
        const token = header.slice('Bearer '.length).trim();
        if (token) {
          const payload = verifyAccessToken(token, signingSecret);
          if (payload.role !== 'owner') {
            throw new AppError({
              statusCode: 403,
              code: 'FORBIDDEN',
              message: 'Owner role required for backup maintenance endpoint',
              userMessage: '无访问权限',
            });
          }
          return;
        }
      }
    }
    await guards.requireOwner(request);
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

  // 3. 查询近期备份与恢复记录及最新未解决失败告警（仅主人）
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

  // 5. 从远端加密备份一键恢复（仅主人，强制 confirmed=true 且先验证 SHA-256 与 GCM 认证标签）
  app.post(
    '/api/v1/backups/restore',
    { preHandler: [requireOwnerForMaintenance] },
    async (request) => {
      const body = BackupRestoreReqSchema.parse(request.body);
      const run = await backupService.restoreBackup(body.objectKey);
      return createSuccess({ run });
    }
  );
}
