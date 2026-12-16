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
  createError,
  createSuccess,
  ErrorCode,
  redactSensitiveText,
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
import { WorkerHub } from './ws/workerHub.js';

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
  /** 可选：异地备份网络超时毫秒（测试加速用） */
  backupStorageTimeoutMs?: number;
  /** 可选：是否启用备份定时巡检（默认 true） */
  enableBackupScheduler?: boolean;
  /** 可选：显式覆盖 CORS_ORIGIN（便于测试跨端白名单与原生壳放行） */
  corsOrigin?: string;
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

  if (options.autoMigrate !== false) {
    await dbContext.runMigrations();
  }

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

  // 健康检查路由（公开）
  app.get('/api/v1/health', async (request) => {
    const searchIndex = await getSearchIndexStatus(dbContext, request.log);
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
  const signingSecret = resolveSigningSecret(
    runtimeConfig.jwtSecret,
    dbContext.driver
  );
  const guards = createAuthGuards(dbContext, signingSecret);
  const clientHub = new ClientHub();
  const codeAttention = new CodeAttentionService(dbContext, clientHub, (sessionId, work) => withCodeSessionDispatch(dbContext, sessionId, work));
  await codeAttention.start(() => app.log.warn('Code 收件箱定期对账失败'));
  app.addHook('preClose', () => codeAttention.close());
  registerCodeAttentionRoutes(app, guards, codeAttention);
  const purgeHooks: UserPurgeHook[] = [];
  const pdfDrafts = new ChatPdfDraftService(dbContext, runtimeConfig.masterKey);
  await pdfDrafts.start(() => app.log.warn('聊天 PDF 草稿定期清理失败'));
  app.addHook('preClose', () => pdfDrafts.close());

  registerAuthRoutes(app, dbContext, guards, signingSecret);
  registerFamilyRoutes(app, dbContext, guards, clientHub, purgeHooks, pdfDrafts);
  registerClientWsRoute(app, dbContext, clientHub, signingSecret);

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
  });
  workerHub.registerRoute(app);
  chatHooks.readLocalFile = async ({ path }) => {
    if (!workerHub.isOnline()) {
      return {
        ok: false as const,
        error: '主力电脑当前离线，暂时无法读取本机文件',
      };
    }
    try {
      const file = await workerHub.callWorkerRpc<{
        path: string;
        content: string;
        truncated: boolean;
      }>('chat.read_file', { path });
      return {
        ok: true as const,
        path: file.path,
        content: file.content,
        truncated: file.truncated,
      };
    } catch (error) {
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
    canDispatch: () => workerHub.isQueueDispatchReady(),
    retryWorkerReconcile: () => workerHub.retryWorkerReconcile(),
    beforeSweep: async () => {
      await workerHub.retryProjectRevocations();
      await retryCodeDispatchStops(dbContext, workerHub);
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
  workerHub.hooks.onWorkerDispatchReady = async () => {
    await Promise.all([codeSendDispatcher.dispatchAllIdle(), subagentOrchestrator.dispatchQueuedChildren()]);
  };
  codeSendDispatcher.start();
  subagentOrchestrator.start();
  void subagentOrchestrator.reconcile().catch((err) => {
    app.log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      '子智能体重启对账失败'
    );
  });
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
    withPdfRestoreCleanup: (restore) => pdfDrafts.withRestoreCleanup(restore),
  });
  registerBackupRoutes(app, guards, backupService);

  const botScheduleRunner = new BotScheduleRunner({
    db: dbContext,
    clientHub,
    masterKey: runtimeConfig.masterKey,
    logger: app.log,
    enableScheduler: options.enableBackupScheduler,
  });
  registerBotScheduleRoutes(app, guards, botScheduleRunner);

  const familyDateReminderRunner = new FamilyDateReminderRunner({
    db: dbContext,
    clientHub,
    logger: app.log,
    enableScheduler: options.enableBackupScheduler,
  });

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
