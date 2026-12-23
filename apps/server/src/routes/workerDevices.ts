/**
 * 桌面端内置 Worker 设备配对路由（apps/server）
 * 职责：挂载 /api/v1/code/worker-devices 下的列表/查询/挑战/取消/签发接口。
 * 鉴权口径：先鉴权再解析目标；家人与未登录拒绝，管理查询仅主人，签发/取消/取票仅当前主人桌面登录会话。
 * 响应关闭缓存，任何状态、重复请求与错误对象都不回显明文凭证。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createSuccess, ErrorCode, WorkerDeviceRevokeReqSchema } from '@nbot/shared';
import { z } from 'zod';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import { WorkerDeviceConnections } from '../services/workerDeviceConnections.js';
import {
  WorkerDeviceCancelInputSchema,
  WorkerDeviceChallengeInputSchema,
  WorkerDeviceIssueInputSchema,
  WorkerDeviceTicketProofInputSchema,
  WORKER_DEVICE_PAIRING_ERRORS,
  WorkerDevicePairingService,
  type WorkerDeviceActor,
  type WorkerDevicePairingRuntime,
} from '../services/workerDevicePairing.js';
import { WorkerDeviceStopEvidenceService } from '../services/workerDeviceStopEvidence.js';

const InstallIdParamsSchema = z.object({
  installId: z.string().uuid('无效的设备标识'),
});

/** 从已通过守卫的请求生成实时主体信息；不信任请求体中的 owner、role 或设备名 */
function actorFromRequest(request: FastifyRequest): WorkerDeviceActor {
  const user = request.authUser!;
  return {
    ownerId: user.id,
    sid: user.sid ?? '',
    dataEpoch: user.dataEpoch ?? '',
    permissionGeneration: user.permissionGeneration ?? null,
  };
}

export function registerWorkerDeviceRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  connections: WorkerDeviceConnections = new WorkerDeviceConnections(),
  runtime?: WorkerDevicePairingRuntime
): void {
  const service = new WorkerDevicePairingService(dbContext, connections, runtime);
  const stopEvidence = new WorkerDeviceStopEvidenceService(dbContext, connections);

  // 主人设备列表：含 pending 与 revoked 墓碑，仅返回本主人记录；未配对为空数组。
  app.get(
    '/api/v1/code/worker-devices',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const items = await service.listDevices(actorFromRequest(request));
      return createSuccess({ items });
    }
  );

  // 单台设备状态：未登记或属于其他主人时统一 404，支持回执丢失后对账。
  app.get(
    '/api/v1/code/worker-devices/:installId',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const params = InstallIdParamsSchema.parse(request.params);
      const device = await service.getDevice(
        actorFromRequest(request),
        params.installId
      );
      if (!device) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: 'Worker device not found',
          userMessage: '没有找到这台电脑的配对记录',
        });
      }
      return createSuccess(device);
    }
  );

  // 首次登记/同键找回/取消后唯一后继，以及 recoverPending、repair 的换发挑战。
  app.post(
    '/api/v1/code/worker-devices/challenges',
    { preHandler: [guards.requireOwnerDesktop] },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const input = WorkerDeviceChallengeInputSchema.parse(request.body);
      const decision = await service.createChallenge(
        actorFromRequest(request),
        input
      );
      return createSuccess(decision);
    }
  );

  // 主人按原请求键确认取消首次申请；与签发共用申请行锁，签发先提交则返回已签发裁决。
  app.post(
    '/api/v1/code/worker-devices/challenges/cancel',
    { preHandler: [guards.requireOwnerDesktop] },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const input = WorkerDeviceCancelInputSchema.parse(request.body);
      const decision = await service.cancelApplication(
        actorFromRequest(request),
        input
      );
      return createSuccess(decision);
    }
  );

  // 签发/换发设备凭证：明文凭证只在本次成功响应中出现一次；同 attempt 重复提交只回版本与阶段。
  app.post(
    '/api/v1/code/worker-devices/:installId/issue',
    { preHandler: [guards.requireOwnerDesktop] },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const params = InstallIdParamsSchema.parse(request.params);
      const input = WorkerDeviceIssueInputSchema.parse(request.body);
      const result = await service.issueCredential(
        actorFromRequest(request),
        params.installId,
        input
      );
      if (result.kind === 'already_issued') {
        return reply.status(409).send({
          ok: false as const,
          error: {
            code: WORKER_DEVICE_PAIRING_ERRORS.ALREADY_ISSUED,
            message: 'Credential was already issued for this attempt',
            userMessage: '这次配对已经签发过，不会重复返回凭证；请核对本机设备状态',
          },
          revision: result.revision,
          phase: result.phase,
        });
      }
      return reply.status(result.httpStatus).send(createSuccess(result.body));
    }
  );

  // 取票：仅当前主人桌面登录会话可提交设备凭证换 60 秒一次性连接票；响应不缓存、不回显凭证。
  app.post(
    '/api/v1/code/worker-devices/:installId/ticket',
    { preHandler: [guards.requireOwnerDesktop] },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const params = InstallIdParamsSchema.parse(request.params);
      const input = WorkerDeviceTicketProofInputSchema.parse(request.body);
      const result = await service.issueTicket(
        actorFromRequest(request),
        params.installId.toLowerCase(),
        input
      );
      return createSuccess(result);
    }
  );

  // S9 单机撤销：仅当前主人；同已撤代幂等，过期版本遇换发 409；提交后立即断指定安装/冻结会话。
  app.post(
    '/api/v1/code/worker-devices/:installId/revoke',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const params = InstallIdParamsSchema.parse(request.params);
      const input = WorkerDeviceRevokeReqSchema.parse(request.body);
      const status = await service.revokeDevice(
        actorFromRequest(request),
        params.installId.toLowerCase(),
        input
      );
      return createSuccess(status);
    }
  );

  // S9 停工证据两步通道：挑战 + 提交；只认当前主人桌面 sid 与原安装凭证/签名，不签票、不给执行许可。
  app.post(
    '/api/v1/code/worker-devices/:installId/stop-evidence',
    { preHandler: [guards.requireOwnerDesktop] },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const params = InstallIdParamsSchema.parse(request.params);
      const result = await stopEvidence.handle(
        actorFromRequest(request),
        params.installId.toLowerCase(),
        request.body
      );
      return createSuccess(result.kind === 'challenge' ? result.challenge : result.receipt);
    }
  );
}
