/**
 * NBot 云端中枢应用工厂（apps/server）
 * 职责：构建 Fastify 5 实例，挂载安全日志脱敏、CORS、WebSocket、文件上传、统一 404/异常处理与健康检查路由。
 */
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import {
  CHAT_READ_ERROR_CODES,
  ChatReadBindingSchema,
  createError,
  createSuccess,
  ErrorCode,
  redactSensitiveText,
  WORKER_DEVICE_ERROR_CODES,
  type ChatReadTarget,
  type HealthData,
} from '@nbot/shared';
import {
  createDbContext,
  getSearchIndexStatus,
  SEARCH_INDEX_ERROR_REASON,
  type DbContext,
} from './db/index.js';
import { AppError } from './lib/errors.js';
import { createAuthGuards, type AuthGuards } from './plugins/auth.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerWorkerDeviceRoutes } from './routes/workerDevices.js';
import { WorkerDeviceConnections } from './services/workerDeviceConnections.js';
import { runWorkerDeviceLegacyMigration } from './services/workerDeviceMigration.js';
import type { WorkerDevicePairingRuntime } from './services/workerDevicePairing.js';
import { registerBackupRoutes } from './routes/backups.js';
import { registerBotRoutes } from './routes/bots.js';
import { registerCodeRoutes, type CodeRoutesOptions } from './routes/code.js';
import { retryCodeDispatchStops, withCodeSessionDispatch, type CodeStopResult } from './services/codeDispatchState.js';
import { registerCodeMcpRoute } from './routes/codeMcp.js';
import { registerUsageRoutes } from './routes/usage.js';
import { registerCodeApprovalRoutes } from './routes/codeApprovals.js';
import { registerCodeAttentionRoutes } from './routes/codeAttention.js';
import { CodeAttentionService } from './services/codeAttention.js';
import { registerCodeWorkflowRoutes } from './routes/codeWorkflows.js';
import {
  ActiveDmStreams,
  registerConversationRoutes,
  type ChatRuntimeHooks,
} from './routes/conversations.js';
import { registerFamilyRoutes } from './routes/family.js';
import { registerMemoryRoutes } from './routes/memories.js';
import { registerProfileRoutes } from './routes/profiles.js';
import { registerSearchRoutes } from './routes/searchSettings.js';
import { registerProviderRoutes } from './routes/settingsProviders.js';
import { registerVoiceRoutes } from './routes/voice.js';
import {
  resolveSigningSecret,
  type UserPurgeHook,
} from './services/authService.js';
import { BackupNotifier } from './services/backupNotifier.js';
import { BackupService } from './services/backupService.js';
import { cleanupStaleRestoreStaging } from './services/backupRestoreArchive.js';
import {
  BackupRestoreMaintenance,
  checkPendingRestoreOnStartup,
  registerMaintenanceHttpGuard,
} from './services/backupRestoreMaintenance.js';
import { RestoreStageError, type RestoreFaultHooks } from './db/backupRestoreConnection.js';
import { DEFAULT_MIGRATIONS_DIR } from './db/index.js';
import { ChatPdfDraftService } from './services/chatPdfDrafts.js';
import { BotScheduleRunner } from './services/botScheduleService.js';
import { CodeSendDispatcher } from './services/codeSendDispatcher.js';
import { recoverPendingSessions, recoverSession } from './services/codeRecovery.js';
import { SubagentOrchestrator } from './services/subagentOrchestrator.js';
import { FamilyDateReminderRunner } from './services/familyDateReminderService.js';
import { registerBotScheduleRoutes } from './routes/botSchedules.js';
import { registerChatSkillRoutes } from './routes/chatSkills.js';
import { registerChatMcpRoutes } from './routes/chatMcp.js';
import { registerChatMcpServerRoutes } from './routes/chatMcpServers.js';
import { GroupOrchestrator } from './services/groupOrchestrator.js';
import { buildMemoryContext } from './services/memoryContext.js';
import { MemoryExtractor } from './services/memoryExtractor.js';
import { ConversationTitleService } from './services/conversationTitle.js';
import { ClientHub, registerClientWsRoute } from './ws/clientHub.js';
import { WorkerHub, type ChatReadConnectionSnapshot } from './ws/workerHub.js';

export interface AppRuntimeConfig {
  /** 应用主加密密钥（未显式传入则由 crypto 工具读 APP_MASTER_KEY） */
  masterKey?: string;
  /** JWT 签名密钥 */
  jwtSecret?: string;
  /** 本地 Worker 反向连接认证令牌 */
  workerToken?: string;
  /** 异地备份独立加密主密钥 */
  backupKey?: string;
}

export interface CreateAppOptions extends AppRuntimeConfig {
  /** 可选：注入已有数据库上下文（便于测试复用） */
  dbContext?: DbContext;
  /** 可选：数据库连接串 */
  databaseUrl?: string;
  /** 可选：是否关闭请求日志（测试模式默认静默） */
  logger?: boolean;
  /** 可选：测试注入的日志输出流，用于断言请求级日志与脱敏结果 */
  loggerStream?: NodeJS.WritableStream;
  /** 可选：是否自动执行数据库迁移（默认 true） */
  autoMigrate?: boolean;
  /** 可选：Worker 心跳超时毫秒（默认 45000，测试可调小） */
  workerHeartbeatTimeoutMs?: number;
  /** 可选：Worker 断线宽限毫秒（默认 90000，测试可调小） */
  workerGraceMs?: number;
  /** 仅隔离测试注入的设备连接票时钟（默认 Date.now），用于验证 60 秒过期边界 */
  workerDeviceClock?: () => number;
  /** 可选：异地备份网络超时毫秒（测试加速用） */
  backupStorageTimeoutMs?: number;
  /** 可选：是否启用备份定时巡检（默认 true） */
  enableBackupScheduler?: boolean;
  /** 可选：显式覆盖 CORS_ORIGIN（便于测试跨端白名单与原生壳放行） */
  corsOrigin?: string;
  /** 可选：恢复总预算毫秒（默认 10 分钟，每次接纳固定）。 */
  restoreBudgetMs?: number;
  /** 可选：恢复提交凭证控制连接核验时限毫秒。 */
  restoreVerifyTimeoutMs?: number;
  /** 可选：自定义迁移目录（隔离测试注入恢复故障）。 */
  migrationsDir?: string;
  /** 仅隔离测试注入的受控恢复故障开关。 */
  restoreFaults?: RestoreFaultHooks;
}

export interface ServerBundle {
  app: FastifyInstance;
  dbContext: DbContext;
  config: AppRuntimeConfig;
  clientHub: ClientHub;
  workerHub: WorkerHub;
  guards: AuthGuards;
  purgeHooks: UserPurgeHook[];
  activeDmStreams: ActiveDmStreams;
  chatHooks: ChatRuntimeHooks;
  memoryExtractor: MemoryExtractor;
  conversationTitleService: ConversationTitleService;
  groupOrchestrator: GroupOrchestrator;
  backupNotifier: BackupNotifier;
  backupService: BackupService;
  botScheduleRunner: BotScheduleRunner;
  familyDateReminderRunner: FamilyDateReminderRunner;
  codeSendDispatcher: CodeSendDispatcher;
  subagentOrchestrator: SubagentOrchestrator;
  close(): Promise<void>;
}

/**
 * 构建完整云端中枢实例与数据库上下文。
 */
export async function createApp(
  options: CreateAppOptions = {}
): Promise<ServerBundle> {
  const ownsDb = !options.dbContext;
  const dbContext =
    options.dbContext ??
    (await createDbContext({ databaseUrl: options.databaseUrl }));

  const runtimeConfig: AppRuntimeConfig = {
    masterKey: process.env.APP_MASTER_KEY ?? options.masterKey,
    jwtSecret: process.env.JWT_SECRET ?? options.jwtSecret,
    workerToken: process.env.WORKER_TOKEN ?? options.workerToken,
    backupKey: process.env.BACKUP_ENCRYPTION_KEY ?? options.backupKey,
  };
  // 显式注入的配置优先于环境变量（便于多实例测试隔离）
  if (options.masterKey !== undefined) {
    runtimeConfig.masterKey = options.masterKey;
  }
  if (options.jwtSecret !== undefined) {
    runtimeConfig.jwtSecret = options.jwtSecret;
  }
  if (options.workerToken !== undefined) {
    runtimeConfig.workerToken = options.workerToken;
  }
  if (options.backupKey !== undefined) {
    runtimeConfig.backupKey = options.backupKey;
  }

  const app = Fastify({
    // 聊天图片以 base64 放在 JSON 里，默认 1MB 不够用
    bodyLimit: 8 * 1024 * 1024,
    logger:
      options.logger === false
        ? false
        : {
            level: process.env.LOG_LEVEL ?? 'info',
            // 自动擦除日志中的令牌、密钥、Webhook 与口令字段，落实凭据零泄漏红线
            redact: [
              'req.headers.authorization',
              'req.headers["x-worker-token"]',
              '*.apiKey',
              '*.api_key',
              '*.password',
              '*.secret',
              '*.token',
              '*.accessToken',
              '*.refreshToken',
              '*.webhook',
              '*.endpoint',
              '*.masterKey',
              '*.backupKey',
              '*.accessKey',
              '*.secretKey',
              '*.dataBase64',
            ],
            serializers: {
              req(req) {
                return {
                  method: req.method,
                  // 脱敏 URL 中的 token/secret/api_key 查询参数，严禁有效令牌写入日志
                  url: redactSensitiveText(req.url ?? ''),
                };
              },
              err(err: Error) {
                return {
                  type: err.name,
                  message: redactSensitiveText(err.message ?? ''),
                  stack: redactSensitiveText(err.stack ?? ''),
                };
              },
            },
            ...(options.loggerStream ? { stream: options.loggerStream } : {}),
          },
  });

  // Capacitor 7 安卓壳与 Tauri 2 桌面壳本地静态包固定 Origin，配置 CORS_ORIGIN 时自动合并放行，避免原生双端登录被跨域拦截
  const NATIVE_SHELL_ORIGINS = [
    'https://localhost',
    'capacitor://localhost',
    'http://tauri.localhost',
    'https://tauri.localhost',
    'tauri://localhost',
  ];
  const rawCorsOrigin = options.corsOrigin ?? process.env.CORS_ORIGIN;
  const corsOrigin = rawCorsOrigin
    ? Array.from(
        new Set([
          ...rawCorsOrigin
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          ...NATIVE_SHELL_ORIGINS,
        ])
      )
    : true;

  await app.register(cors, {
    origin: corsOrigin,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
  });

  await app.register(websocket);
  await app.register(multipart, {
    limits: {
      // 语音上传与单文件限制 10MB
      fileSize: 10 * 1024 * 1024,
    },
  });

  // 全局异常处理器：对外始终输出统一 ApiError 结构，确保家人端绝不出现英文堆栈
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply
        .status(err.statusCode)
        .send(createError(err.code, err.message, err.userMessage));
    }

    if (err instanceof ZodError) {
      const detail = err.issues
        .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
        .join('; ');
      // 若首条校验消息本身为面向用户的中文提示则直接展示，提升表单排错友好度
      const firstMsg = err.issues[0]?.message ?? '';
      const friendlyMsg = /[\u4e00-\u9fa5]/.test(firstMsg)
        ? firstMsg
        : '提交的信息格式有误，请检查后重试';
      return reply
        .status(400)
        .send(createError(ErrorCode.VALIDATION_ERROR, detail, friendlyMsg));
    }

    const fastifyErr = err as {
      code?: string;
      statusCode?: number;
      message?: string;
    };
    if (fastifyErr.code === 'FST_REQ_FILE_TOO_LARGE') {
      return reply
        .status(413)
        .send(
          createError(
            ErrorCode.VALIDATION_ERROR,
            fastifyErr.message ?? 'Uploaded file exceeds 10MB limit',
            '录音文件过大（超过 10MB），请缩短录音后重试'
          )
        );
    }
    const statusCode =
      typeof fastifyErr.statusCode === 'number' && fastifyErr.statusCode >= 400
        ? fastifyErr.statusCode
        : 500;
    const rawMsg = fastifyErr.message ?? 'Unexpected server error';

    app.log.error({ err }, '未捕获接口异常');
    return reply
      .status(statusCode)
      .send(
        createError(
          ErrorCode.INTERNAL_ERROR,
          rawMsg,
          '服务暂时开小差了，请稍后再试'
        )
      );
  });

  // 统一 404 处理器：未知路由也严格遵循 ApiError 契约与中文人话兜底
  app.setNotFoundHandler((request, reply) => {
    return reply
      .status(404)
      .send(
        createError(
          ErrorCode.NOT_FOUND,
          `Route ${request.method} ${request.url} not found`,
          '请求的资源不存在'
        )
      );
  });

  // 启动时先清理上次崩溃遗留的私有恢复暂存，再核验未结清的恢复凭证并决定是否运行迁移、对账与后台调度。
  try {
    await cleanupStaleRestoreStaging();
  } catch {
    app.log.warn('恢复暂存目录启动清理失败，本次继续启动并保留既有目录待后续清理');
  }
  const restoreMigrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const startupPendingRestore = await checkPendingRestoreOnStartup({
    dbContext,
    databaseUrl: options.databaseUrl ?? process.env.DATABASE_URL,
    migrationsDir: restoreMigrationsDir,
    verifyTimeoutMs: options.restoreVerifyTimeoutMs,
    faults: options.restoreFaults,
  });
  const maintenance = new BackupRestoreMaintenance();
  if (startupPendingRestore.state === 'pending' && startupPendingRestore.runId) {
    maintenance.setStartupPendingVerification(startupPendingRestore.runId);
  }
  const signingSecret = resolveSigningSecret(
    runtimeConfig.jwtSecret,
    dbContext.driver
  );
  registerMaintenanceHttpGuard(app, maintenance, signingSecret);

  // 健康检查路由（公开）：恢复维护期间不查询业务表，保证等待期间仍可存活探测。
  app.get('/api/v1/health', async (request) => {
    const searchIndex = maintenance.isBlocked
      ? { ready: false, degraded: true, reason: '备份恢复维护中，搜索索引状态暂不可用' }
      : await getSearchIndexStatus(dbContext, request.log);
    if (searchIndex.reason === SEARCH_INDEX_ERROR_REASON) {
      // 只给调用方受控提示 + 可追踪编号，原始数据库错误已脱敏写入日志
      searchIndex.reason = `${SEARCH_INDEX_ERROR_REASON}（追踪号 ${request.id}）`;
    }
    const payload: HealthData = {
      status: 'ok',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
      searchIndex,
    };
    return createSuccess(payload);
  });

  // M1：挂载鉴权守卫、账号与家庭成员管理路由以及 /ws/client 实时同步通道
  const clientHub = new ClientHub(maintenance);
  const workerDeviceConnections = new WorkerDeviceConnections({
    ...(options.workerDeviceClock ? { now: options.workerDeviceClock } : {}),
  });
  // S9：WorkerHub 在路由之后构建；用 holder 把运行中的设备许可/撤销能力注入早先注册的守卫与路由。
  const workerHubHolder: { current: WorkerHub | null } = { current: null };
  const workerDeviceRuntime: WorkerDevicePairingRuntime = {
    isDeviceConnectionUsable: (installId, live) =>
      workerHubHolder.current?.isDeviceConnectionUsable(installId, live) ?? false,
    isDeviceCanDispatch: (installId, live) =>
      workerHubHolder.current?.isDeviceCanDispatch(installId, live) ?? false,
    devicePermitSequence: (installId, connectionId) =>
      workerHubHolder.current?.devicePermitSequence(installId, connectionId) ?? null,
    beforeDeviceRevoke: (installId) => {
      workerHubHolder.current?.beforeDeviceRevoke(installId);
    },
    abortDeviceRevoke: (installId) => {
      workerHubHolder.current?.abortDeviceRevoke(installId);
    },
    completeDeviceRevoke: async (input) => {
      await workerHubHolder.current?.completeDeviceRevoke(input);
    },
  };
  const guards = createAuthGuards(dbContext, signingSecret, {
    onAuthorizationInvalidated: async (event) => {
      const hub = workerHubHolder.current;
      if (!hub) return;
      if (event.scope === 'owner') {
        clientHub.revokeUserSockets(event.ownerId, '账号角色或登录状态已变化，请重新登录');
        await hub.invalidateDeviceAuthorization({
          ownerId: event.ownerId,
          reason: event.reason,
        });
      } else if (event.sid) {
        clientHub.revokeSessionSockets(event.sid, '登录会话已失效，请重新登录');
        await hub.invalidateDeviceAuthorization({
          ownerId: event.ownerId,
          sid: event.sid,
          reason: event.reason,
        });
      }
    },
  });
  const codeAttention = new CodeAttentionService(dbContext, clientHub, (sessionId, work) => withCodeSessionDispatch(dbContext, sessionId, work));
  app.addHook('preClose', async () => { await codeAttention.close(); });
  registerCodeAttentionRoutes(app, guards, codeAttention);
  const purgeHooks: UserPurgeHook[] = [];
  const pdfDrafts = new ChatPdfDraftService(dbContext, runtimeConfig.masterKey);
  app.addHook('preClose', () => pdfDrafts.close());

  registerAuthRoutes(app, dbContext, guards, signingSecret, {
    onSessionRevoked: async ({ userId, sid, reason }) => {
      clientHub.revokeSessionSockets(sid, '已退出登录');
      await workerHubHolder.current?.invalidateDeviceAuthorization({
        ownerId: userId,
        sid,
        reason,
      });
    },
  });
  registerWorkerDeviceRoutes(
    app,
    dbContext,
    guards,
    workerDeviceConnections,
    workerDeviceRuntime
  );
  registerFamilyRoutes(app, dbContext, guards, clientHub, purgeHooks, pdfDrafts, {
    onUserAuthorizationInvalidated: async ({ ownerId, reason }) => {
      await workerHubHolder.current?.invalidateDeviceAuthorization({ ownerId, reason });
    },
  });
  registerClientWsRoute(app, dbContext, clientHub, signingSecret, maintenance);

  // M2~M4：挂载加密模型源/路由、多助手可见性隔离、单聊流式、群聊串行编排与免费语音转文字
  const activeDmStreams = new ActiveDmStreams();
  const chatHooks: ChatRuntimeHooks = {};

  const memoryExtractor = new MemoryExtractor({
    dbContext,
    clientHub,
    logger: app.log,
    masterKey: runtimeConfig.masterKey,
  });

  const conversationTitleService = new ConversationTitleService({
    dbContext,
    clientHub,
    logger: app.log,
    masterKey: runtimeConfig.masterKey,
  });

  const groupOrchestrator = new GroupOrchestrator({
    dbContext,
    clientHub,
    logger: app.log,
    memoryExtractor,
    masterKey: runtimeConfig.masterKey,
  });

  chatHooks.buildMemoryPrompt = async ({
    conversation,
    senderUserId,
    targetBot,
  }) => {
    const ctx = await buildMemoryContext(dbContext, {
      conversation,
      senderUserId,
      targetBot,
    });
    return ctx.promptText;
  };
  chatHooks.afterTurnCompleted = (job) => {
    // 恢复维护或已切换代际的迟到回调不得再排入后台写任务。
    if (maintenance.isBlocked || !maintenance.isAccepting) return;
    memoryExtractor.enqueue(job);
    // 只有单聊自动起短标题；群聊标题由用户自己填
    if (job.conversation.kind === 'dm') {
      conversationTitleService.enqueue({
        conversation: job.conversation,
      });
    }
  };
  chatHooks.handleGroupMessage = (params) =>
    groupOrchestrator.handleGroupMessage(params);
  chatHooks.stopGroupCollab = async (conversationId) => {
    await groupOrchestrator.stopConversation(conversationId);
  };
  chatHooks.getGroupCollabState = (conversationId) =>
    groupOrchestrator.getActiveState(conversationId);

  registerProviderRoutes(
    app,
    dbContext,
    guards,
    runtimeConfig.masterKey,
    (providerId) => activeDmStreams.abortByProviderForFamily(providerId),
    clientHub
  );
  registerSearchRoutes(app, dbContext, guards, runtimeConfig.masterKey);
  registerBotRoutes(app, dbContext, guards, clientHub, activeDmStreams, (botId) => {
    groupOrchestrator.abortByBotForFamily(botId);
  });
  registerConversationRoutes(
    app,
    dbContext,
    guards,
    clientHub,
    activeDmStreams,
    chatHooks,
    pdfDrafts,
    runtimeConfig.masterKey
  );
  registerChatSkillRoutes(app, dbContext, guards);
  registerChatMcpRoutes(app, guards);
  registerChatMcpServerRoutes(app, dbContext, guards, runtimeConfig.masterKey);
  registerVoiceRoutes(app, dbContext, guards, runtimeConfig.masterKey);

  registerMemoryRoutes(app, dbContext, guards, clientHub);
  registerProfileRoutes(app, dbContext, guards);

  // M5 S9 & S10：挂载 /ws/worker 反向长连网关、Code 核心路由、工作流路由、永久暂停审批与备用外部提醒
  const workerHub = new WorkerHub({
    dbContext,
    clientHub,
    logger: app.log,
    workerToken: runtimeConfig.workerToken,
    heartbeatTimeoutMs: options.workerHeartbeatTimeoutMs,
    graceMs: options.workerGraceMs,
    maintenance,
    deviceConnections: workerDeviceConnections,
  });
  workerHubHolder.current = workerHub;
  workerHub.registerRoute(app);
  /**
   * S8（DR-03）：解析并锁定普通聊天 `/read` 的目标。
   * 顺序：主人身份与绑定归属 → 主人可寻址登记目标（有效桌面绑定 + CLI 稳定节点，含离线候选）
   * → 显式 targetNodeId/installId 或该聊天已确认的绑定 → 唯一候选单机入口 → 在线就绪校验。
   * 显式目标或既有绑定失效一律拒绝，绝不回退到其他电脑或全局活跃节点。
   */
  chatHooks.resolveReadTarget = async ({
    conversationId,
    userId,
    targetNodeId,
    installId,
  }): Promise<ChatReadTarget> => {
    const label = (hostname: string | null): string =>
      hostname ? `「${hostname}」` : '目标电脑';
    const ensureOnline = (target: ChatReadTarget): ChatReadTarget => {
      const connection = workerHub.captureChatReadConnection(target.nodeId);
      if (
        !connection ||
        connection.channel !== target.channel ||
        (target.channel === 'desktop' &&
          connection.installId !== target.installId)
      ) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Target worker is offline for chat read',
          userMessage: `${label(target.hostname)}当前离线，请先在那台电脑上线后再读取本机文件`,
        });
      }
      return target;
    };
    const invalidTarget = (message: string): AppError =>
      new AppError({
        statusCode: 409,
        code: CHAT_READ_ERROR_CODES.TARGET_INVALID,
        message,
        userMessage: '所选电脑已失效或不属于当前会话可访问的电脑，请重新选择电脑后再读取本机文件',
      });

    // 1) 显式安装号：按当前 Hub、主人与设备绑定解析；失效即拒绝，不降级为单机推断。
    if (installId) {
      const [binding] = await dbContext.query<{
        owner_id: string;
        node_id: string | null;
        hostname: string;
        phase: string;
        bound_at: Date | string | null;
      }>(
        `SELECT owner_id::text AS owner_id, node_id::text AS node_id, hostname, phase, bound_at
           FROM worker_device_bindings
          WHERE install_id = $1::uuid`,
        [installId]
      );
      if (!binding || binding.owner_id !== userId) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: 'Worker device binding not found',
          userMessage: '未找到这台电脑的配对记录',
        });
      }
      if (binding.phase !== 'active' || !binding.bound_at || !binding.node_id) {
        throw new AppError({
          statusCode: 409,
          code:
            binding.phase === 'revoked'
              ? WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED
              : ErrorCode.WORKER_OFFLINE,
          message: 'Target desktop device is not active',
          userMessage:
            binding.phase === 'revoked'
              ? '这台电脑的配对已停用，请重新配对后再读取本机文件'
              : '这台电脑尚未完成配对确认，请先在那台电脑上线后再读取本机文件',
        });
      }
      if (targetNodeId && targetNodeId !== binding.node_id) {
        throw new AppError({
          statusCode: 409,
          code: CHAT_READ_ERROR_CODES.TARGET_INVALID,
          message: 'installId and targetNodeId refer to different targets',
          userMessage: '所选电脑与安装标识不一致，请重新选择电脑',
        });
      }
      return ensureOnline({
        nodeId: binding.node_id,
        installId,
        channel: 'desktop',
        hostname: binding.hostname,
      });
    }

    // 2) 主人可寻址的登记目标（含离线）：有效桌面绑定 + CLI 单槽稳定节点。
    const deviceRows = await dbContext.query<{
      install_id: string;
      node_id: string;
      hostname: string;
    }>(
      `SELECT install_id::text AS install_id, node_id::text AS node_id, hostname
         FROM worker_device_bindings
        WHERE owner_id = $1::uuid AND phase = 'active'
          AND node_id IS NOT NULL AND bound_at IS NOT NULL
        ORDER BY bound_at ASC NULLS LAST, install_id ASC`,
      [userId]
    );
    const candidates: ChatReadTarget[] = deviceRows.map((row) => ({
      nodeId: row.node_id,
      installId: row.install_id,
      channel: 'desktop' as const,
      hostname: row.hostname,
    }));
    const cliNodeId = workerHub.getCliRegisteredNodeId();
    if (
      cliNodeId &&
      !candidates.some((candidate) => candidate.nodeId === cliNodeId)
    ) {
      const [cliRow] = await dbContext.query<{ hostname: string }>(
        `SELECT hostname FROM worker_nodes WHERE id = $1::uuid`,
        [cliNodeId]
      );
      candidates.push({
        nodeId: cliNodeId,
        installId: null,
        channel: 'cli',
        hostname: cliRow?.hostname ?? null,
      });
    }

    // 3) 显式节点标识：必须属于会话可访问目标，否则拒绝且零回退。
    if (targetNodeId) {
      const match = candidates.find(
        (candidate) => candidate.nodeId === targetNodeId
      );
      if (!match) throw invalidTarget('targetNodeId is not an accessible owner target');
      return ensureOnline(match);
    }

    // 4) 无显式目标：优先沿用该聊天已确认的绑定；绑定失效绝不降级为单机推断。
    const [confirmedRow] = await dbContext.query<{ read_target: unknown }>(
      `SELECT meta_json->'readTarget' AS read_target
         FROM chat_messages
        WHERE conversation_id = $1::uuid AND sender_type = 'user'
          AND jsonb_typeof(meta_json->'readTarget') = 'object'
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [conversationId]
    );
    if (confirmedRow) {
      const parsed = ChatReadBindingSchema.safeParse(confirmedRow.read_target);
      if (!parsed.success) {
        throw invalidTarget('Confirmed chat read binding is malformed');
      }
      const binding = parsed.data;
      const match = candidates.find(
        (candidate) =>
          candidate.nodeId === binding.targetNodeId &&
          candidate.installId === binding.installId
      );
      if (match) return ensureOnline(match);
      if (binding.installId) {
        const [row] = await dbContext.query<{
          owner_id: string;
          phase: string;
        }>(
          `SELECT owner_id::text AS owner_id, phase
             FROM worker_device_bindings WHERE install_id = $1::uuid`,
          [binding.installId]
        );
        if (row && row.owner_id === userId && row.phase === 'revoked') {
          throw new AppError({
            statusCode: 409,
            code: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED,
            message: 'Confirmed chat read target device was revoked',
            userMessage:
              '该聊天之前选定的电脑已停用，请重新选择电脑后再读取本机文件',
          });
        }
        if (row && row.owner_id === userId && row.phase === 'pending') {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Confirmed chat read target device is pending confirmation',
            userMessage:
              '该聊天之前选定的电脑尚未完成配对确认，请重新选择电脑后再读取本机文件',
          });
        }
      }
      throw new AppError({
        statusCode: 409,
        code: CHAT_READ_ERROR_CODES.TARGET_INVALID,
        message: 'Confirmed chat read target is no longer accessible',
        userMessage: '该聊天之前选定的电脑已失效，请重新选择电脑后再读取本机文件',
      });
    }

    // 5) 无既有绑定：仅在恰好一个可寻址登记目标时沿用单机入口。
    if (candidates.length > 1) {
      throw new AppError({
        statusCode: 409,
        code: CHAT_READ_ERROR_CODES.TARGET_REQUIRED,
        message: 'Multiple registered worker targets; chat read target is required',
        userMessage: '检测到多台已登记的电脑，请先选择要从哪台电脑读取文件',
      });
    }
    if (candidates.length === 0) {
      throw new AppError({
        statusCode: 409,
        code: CHAT_READ_ERROR_CODES.TARGET_NOT_CONFIGURED,
        message: 'No registered worker target available for chat read',
        userMessage: '还没有配置可读取文件的电脑，请先让一台电脑上线并授权目录',
      });
    }
    return ensureOnline(candidates[0]!);
  };
  /**
   * S8（DR-03）：按已锁定目标读取本机文件，并返回送入模型前的二次复核入口。
   * 发帧与回包绑定目标连接代（connectionId/loginGeneration/authorizationGeneration）与目录授权；
   * 失效或变更只给通俗提示，绝不把文件内容送入模型。
   */
  chatHooks.readLocalFile = async ({ path, target, ownerId }) => {
    if (!target) {
      return {
        ok: false as const,
        error: '未确定要读取文件的电脑，请重新发送读取请求',
      };
    }
    let snapshot: ChatReadConnectionSnapshot | null = null;
    // 桌面目标每次复核都回查绑定行：归属、有效阶段、节点、版本与主人必须保持原样。
    const bindingMatches = async (
      expectedRevision: number | null
    ): Promise<boolean> => {
      if (target.channel !== 'desktop') return true;
      if (!target.installId) return false;
      try {
        const [binding] = await dbContext.query<{
          owner_id: string;
          node_id: string | null;
          phase: string;
          bound_at: Date | string | null;
          revision: number;
        }>(
          `SELECT owner_id::text AS owner_id, node_id::text AS node_id, phase, bound_at, revision
             FROM worker_device_bindings WHERE install_id = $1::uuid`,
          [target.installId]
        );
        if (
          !binding ||
          binding.phase !== 'active' ||
          !binding.bound_at ||
          !binding.node_id ||
          binding.node_id !== target.nodeId ||
          (ownerId && binding.owner_id !== ownerId)
        ) {
          return false;
        }
        return expectedRevision === null || binding.revision === expectedRevision;
      } catch {
        return false;
      }
    };
    const verifyTarget = async (): Promise<boolean> => {
      try {
        if (!snapshot) return false;
        const current = snapshot;
        if (!(await bindingMatches(current.revision))) return false;
        return workerHub.verifyChatReadSnapshot(current, target);
      } catch {
        // 复核异常一律按失效处理：内容不得进入模型。
        return false;
      }
    };
    try {
      // 发帧前再核对目标归属仍有效，失效时零 RPC 直接返回通俗提示。
      if (!(await bindingMatches(null))) {
        return {
          ok: false as const,
          error: '所选电脑的配对状态已变化，本次读取已取消',
        };
      }
      const read = await workerHub.readChatFileForTarget<{
        path: string;
        content: string;
        truncated: boolean;
      }>(target, 'chat.read_file', { path });
      snapshot = read.snapshot;
      if (!(await verifyTarget())) {
        return {
          ok: false as const,
          error: '目标电脑连接或目录授权已变化，本次读取已取消',
        };
      }
      return {
        ok: true as const,
        path: read.data.path,
        content: read.data.content,
        truncated: read.data.truncated,
        verifyTarget,
      };
    } catch (error) {
      if (error instanceof AppError) {
        return { ok: false as const, error: error.userMessage };
      }
      const raw = error instanceof Error ? error.message : String(error);
      const friendly = raw.split('|').slice(1).join('|').trim();
      return {
        ok: false as const,
        error: friendly || '读取本机文件失败，请检查路径或本机授权目录',
      };
    }
  };
  const codeRoutesOptions: CodeRoutesOptions = {};
  let subagentOrchestratorRef: SubagentOrchestrator | null = null;
  const codeSendDispatcher = new CodeSendDispatcher({
    db: dbContext,
    workerHub,
    clientHub,
    logger: app.log,
    maintenance,
    canDispatch: () => workerHub.isQueueDispatchReady(),
    retryWorkerReconcile: () => workerHub.retryWorkerReconcile(),
    beforeSweep: async () => {
      await workerHub.retryProjectRevocations();
      await retryCodeDispatchStops(dbContext, workerHub);
      await workerHub.retryNodeDispatchStops();
      await workerHub.replayPendingCodeTerminals();
    },
    onDispatchInterrupted: async (sessionId, clientMsgId) => {
      await subagentOrchestratorRef?.onSessionDispatchInterrupted(sessionId, clientMsgId);
    },
    mcp: {
      secret: runtimeConfig.masterKey ?? '',
      enabled: Boolean(runtimeConfig.masterKey),
    },
    onQueueChanged: (sessionId) => {
      void subagentOrchestratorRef?.onQueueChanged(sessionId).catch(() => undefined);
    },
  });
  const subagentOrchestrator = new SubagentOrchestrator({
    db: dbContext,
    workerHub,
    clientHub,
    logger: app.log,
    maintenance,
    mcp: {
      secret: runtimeConfig.masterKey ?? '',
      enabled: Boolean(runtimeConfig.masterKey),
    },
    requestDispatch: async (sessionId) => {
      await codeSendDispatcher.dispatchNext(sessionId);
    },
    onSessionAborted: async (sessionId, approvalIds, questionIds) => {
      await codeRoutesOptions.onSessionAborted?.(sessionId, approvalIds, questionIds);
    },
  });
  subagentOrchestratorRef = subagentOrchestrator;
  workerHub.hooks.onTurnTerminal = async (
    sessionId,
    kind,
    clientMsgId,
    terminalRunId,
    terminalSeq
  ) => {
    await subagentOrchestrator.onTurnTerminal(
      sessionId,
      kind,
      clientMsgId,
      terminalRunId,
      terminalSeq
    );
  };
  workerHub.hooks.onCodeTerminalProcessed = async (sessionId) => {
    await codeSendDispatcher.dispatchNext(sessionId);
  };
  const recoverAfterStop = async (sessionId: string) => {
    const dto = await recoverSession({
      db: dbContext,
      workerHub,
      clientHub,
      mcp: {
        secret: runtimeConfig.masterKey ?? '',
        enabled: Boolean(runtimeConfig.masterKey),
      },
      onRecovered: async (recoveredSessionId) => {
        await subagentOrchestrator.onQueueChanged(recoveredSessionId);
        await codeSendDispatcher.dispatchNext(recoveredSessionId);
      },
    }, sessionId);
    if (dto.status === 'recovered') return;
    await codeSendDispatcher.dispatchNext(sessionId);
  };
  workerHub.hooks.onCodeStopConfirmed = recoverAfterStop;
  workerHub.hooks.onCodeDispatchInterrupted = async (sessionId) => {
    await subagentOrchestrator.onSessionDispatchInterrupted(sessionId);
  };
  workerHub.hooks.onContextBlockedSubagent = async (runId) => {
    await subagentOrchestrator.onBlockedProofRun(runId);
  };
  workerHub.hooks.onWorkerOnline = async () => {
    await retryCodeDispatchStops(dbContext, workerHub);
    await workerHub.retryNodeDispatchStops();
    await workerHub.replayPendingCodeTerminals();
    // R1/S-B07：Worker 上线必须先完成恢复门禁对账，再派发队列，避免旧会话先跑后恢复
    await recoverPendingSessions({
      db: dbContext,
      workerHub,
      clientHub,
      mcp: {
        secret: runtimeConfig.masterKey ?? '',
        enabled: Boolean(runtimeConfig.masterKey),
      },
      onRecovered: async (sessionId) => {
        await subagentOrchestrator.onQueueChanged(sessionId);
        await codeSendDispatcher.dispatchNext(sessionId);
      },
    }).catch((err) => {
      app.log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        '原生会话恢复对账失败'
      );
    });
    // R8：先核对父子任务与旧唤醒，再扫描其他空闲会话。
    await subagentOrchestrator.reconcile(false);
  };
  workerHub.hooks.onWorkerNodeOnline = async (nodeId) => {
    // S7：设备节点登记后只对该原节点做恢复门禁对账，不因 B 上线去恢复 A 的会话。
    await recoverPendingSessions({
      db: dbContext,
      workerHub,
      clientHub,
      mcp: {
        secret: runtimeConfig.masterKey ?? '',
        enabled: Boolean(runtimeConfig.masterKey),
      },
      onRecovered: async (sessionId) => {
        await subagentOrchestrator.onQueueChanged(sessionId);
        await codeSendDispatcher.dispatchNext(sessionId);
      },
    }, 5, [nodeId]).catch((err) => {
      app.log.warn(
        { nodeId, err: err instanceof Error ? err.message : String(err) },
        '设备节点原生会话恢复对账失败'
      );
    });
  };
  workerHub.hooks.onWorkerDispatchReady = async () => {
    if (maintenance.isBlocked || !maintenance.isAccepting) return;
    await Promise.all([codeSendDispatcher.dispatchAllIdle(), subagentOrchestrator.dispatchQueuedChildren()]);
  };
  app.addHook('onClose', async () => {
    codeSendDispatcher.stop();
    subagentOrchestrator.stop();
  });
  Object.assign(codeRoutesOptions, {
    dispatcher: codeSendDispatcher,
    isRunDispatchReady: () => workerHub.isRunDispatchReady(),
    subagentOrchestrator,
    mcp: {
      secret: runtimeConfig.masterKey ?? '',
      enabled: Boolean(runtimeConfig.masterKey),
    },
    onQueueCanceled: (stop: CodeStopResult) => {
      for (const item of stop.canceledQueue) clientHub.broadcastToRole('owner', 'code.queue.updated', {
        sessionId: stop.sessionId, itemId: item.id, clientMsgId: item.client_msg_id,
        status: 'canceled', runId: item.run_id, error: item.error,
      });
    },
  } satisfies CodeRoutesOptions);
  const backupNotifier = new BackupNotifier({
    dbContext,
    logger: app.log,
    masterKey: runtimeConfig.masterKey,
  });
  registerCodeApprovalRoutes(
    app,
    dbContext,
    guards,
    clientHub,
    workerHub,
    backupNotifier,
    codeRoutesOptions,
    runtimeConfig.masterKey
  );
  workerHub.hooks.onWorkerOffline = async (nodeId) => {
    await subagentOrchestrator.onWorkerOffline(nodeId);
  };
  registerCodeRoutes(app, dbContext, guards, workerHub, codeRoutesOptions);
  registerCodeMcpRoute(app, subagentOrchestrator, runtimeConfig.masterKey);
  registerUsageRoutes(app, dbContext, guards);
  registerCodeWorkflowRoutes(app, dbContext, guards, workerHub);

  // M6 S12：挂载 PostgreSQL 每日加密异地备份与校验恢复服务（全部路由严格仅主人可用）
  const backupService = new BackupService({
    dbContext,
    clientHub,
    logger: app.log,
    masterKey: runtimeConfig.masterKey,
    backupKey: runtimeConfig.backupKey,
    databaseUrl: options.databaseUrl ?? process.env.DATABASE_URL,
    storageTimeoutMs: options.backupStorageTimeoutMs,
    enableScheduler: options.enableBackupScheduler,
    maintenance,
    migrationsDir: restoreMigrationsDir,
    restoreBudgetMs: options.restoreBudgetMs,
    restoreVerifyTimeoutMs: options.restoreVerifyTimeoutMs,
    restoreFaults: options.restoreFaults,
  });
  registerBackupRoutes(app, guards, backupService, signingSecret);

  const botScheduleRunner = new BotScheduleRunner({
    db: dbContext,
    clientHub,
    masterKey: runtimeConfig.masterKey,
    logger: app.log,
    enableScheduler: options.enableBackupScheduler,
    maintenance,
  });
  registerBotScheduleRoutes(app, guards, botScheduleRunner);

  const familyDateReminderRunner = new FamilyDateReminderRunner({
    db: dbContext,
    clientHub,
    logger: app.log,
    enableScheduler: options.enableBackupScheduler,
    maintenance,
  });

  const waitWithDeadline = <T>(task: Promise<T>, deadlineAt: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        reject(new RestoreStageError('drain', 'MAINTENANCE_DRAIN_TIMEOUT'));
        return;
      }
      const timer = setTimeout(() => {
        reject(new RestoreStageError('drain', 'MAINTENANCE_DRAIN_TIMEOUT'));
      }, remaining);
      timer.unref?.();
      task.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });

  let businessActivated = false;
  const activateBusiness = async (): Promise<void> => {
    if (businessActivated) return;
    if (maintenance.isBlocked) return;
    if (options.autoMigrate !== false) {
      await dbContext.runMigrations();
    }
    // S13：无论是否本轮自动迁移，开放派发器前都要完成遗留输入分类与防回退封口。
    await runWorkerDeviceLegacyMigration(dbContext);
    await codeAttention.start(() => app.log.warn('Code 收件箱定期对账失败'));
    await pdfDrafts.start(() => app.log.warn('聊天 PDF 草稿定期清理失败'));
    codeSendDispatcher.start();
    subagentOrchestrator.start();
    void subagentOrchestrator.reconcile().catch((err) => {
      app.log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        '子智能体重启对账失败'
      );
    });
    businessActivated = true;
  };

  maintenance.registerHooks({
    pause: async ({ deadlineAt }) => {
      // 先关闭实时入口并置位各后台暂停标记，再排空已接纳请求与在途任务。
      const backgroundPauses = Promise.all([
        codeSendDispatcher.pauseAndDrain(),
        subagentOrchestrator.pauseAndDrain(),
        botScheduleRunner.pauseAndDrain(),
        familyDateReminderRunner.pauseAndDrain(),
        codeAttention.pauseAndDrain(),
        pdfDrafts.pauseAndDrain(),
        workerHub.pauseForMaintenance(),
      ]);
      clientHub.pauseForMaintenance();
      await waitWithDeadline(backgroundPauses, deadlineAt);
      await maintenance.waitForHttpIdle(deadlineAt);

      // 复用现有取消/等待接线排空在途单聊流与群聊协作编排。
      const convRows = await waitWithDeadline(
        dbContext.query<{ id: string }>('SELECT id FROM conversations'),
        deadlineAt
      );
      const groupRows = await waitWithDeadline(
        dbContext.query<{ conversation_id: string }>(
          `SELECT DISTINCT conversation_id FROM group_collab_runs WHERE status = 'running'`
        ),
        deadlineAt
      );
      for (const row of convRows) activeDmStreams.abort(row.id);
      if (groupRows.length) {
        await waitWithDeadline(
          Promise.allSettled(groupRows.map((row) =>
            chatHooks.stopGroupCollab?.(row.conversation_id) ?? Promise.resolve()
          )),
          deadlineAt
        );
      }
      const streamingWaits: Promise<unknown>[] = [];
      for (const row of convRows) {
        streamingWaits.push(activeDmStreams.waitForIdle(row.id));
        streamingWaits.push(groupOrchestrator.waitForIdle(row.id));
      }
      for (const row of groupRows) {
        streamingWaits.push(groupOrchestrator.waitForIdle(row.conversation_id));
      }
      await waitWithDeadline(Promise.allSettled(streamingWaits), deadlineAt);

      // 排空记忆提炼、标题生成、备用提醒与平台内尚在执行业务事务。
      await waitWithDeadline(
        Promise.all([
          memoryExtractor.waitForIdle(),
          conversationTitleService.waitForIdle(),
          backupNotifier.waitForIdle(),
          dbContext.waitForTransactionsIdle(),
        ]),
        deadlineAt
      );
    },
    resume: () => {
      codeSendDispatcher.resumeAfterRestore();
      subagentOrchestrator.resumeAfterRestore();
      botScheduleRunner.resumeAfterRestore();
      familyDateReminderRunner.resumeAfterRestore();
      codeAttention.resumeAfterRestore();
      pdfDrafts.resumeAfterRestore();
    },
    onResolved: async () => {
      await activateBusiness();
    },
  });

  if (!maintenance.isBlocked) {
    await activateBusiness();
  }

  // 成员移除选择 purge 时同步删除该成员专属单聊会话及全部个人私密记忆
  purgeHooks.push(async (tx, userId) => {
    await tx.query(
      `DELETE FROM memories WHERE tier = 'private' AND owner_user_id = $1`,
      [userId]
    );
    await tx.query(
      `DELETE FROM conversations
       WHERE kind = 'dm' AND id IN (
         SELECT conversation_id FROM conversation_members
         WHERE member_type = 'user' AND user_id = $1
       )`,
      [userId]
    );
  });

  return {
    app,
    dbContext,
    config: runtimeConfig,
    clientHub,
    workerHub,
    guards,
    purgeHooks,
    activeDmStreams,
    chatHooks,
    memoryExtractor,
    conversationTitleService,
    groupOrchestrator,
    backupNotifier,
    backupService,
    botScheduleRunner,
    familyDateReminderRunner,
    codeSendDispatcher,
    subagentOrchestrator,
    async close() {
      codeSendDispatcher.stop();
      botScheduleRunner.close();
      familyDateReminderRunner.close();
      backupService.close();
      backupNotifier.close();
      workerHub.close();
      groupOrchestrator.abortAll();
      memoryExtractor.close();
      conversationTitleService.close();
      activeDmStreams.abortAll();
      clientHub.closeAll();
      await app.close();
      if (ownsDb) {
        await dbContext.close();
      }
    },
  };
}
