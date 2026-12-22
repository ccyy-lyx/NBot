/**
 * 备份恢复维护门、提交凭证核验与 HTTP/实时入口的一代隔离。
 * 预检通过后先关闭业务接纳、排空在途任务，再在专用连接上完成单事务恢复；
 * 结果不明时保持业务门关闭，只允许健康检查与主人查询原恢复记录并按原 UUID 复验。
 */
import {
  createError,
  ErrorCode,
  type BackupRunDto,
  type BackupRunStatus,
  type BackupTriggerType,
} from '@nbot/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DbContext } from '../db/index.js';
import {
  createPostgresControlSession,
  RestoreStageError,
  type PostgresControlSession,
  type RestoreFaultHooks,
} from '../db/backupRestoreConnection.js';
import { listMigrationFiles } from '../db/index.js';
import { verifyAccessToken } from './authService.js';

/** 内部待核验标记前缀；沿用 backup_runs.error_detail 文本字段承载。 */
export const RESTORE_PENDING_MARKER_PREFIX = 'NBOT_RESTORE_PENDING_V1:';
/** 待核验期间对外固定中文提示。 */
export const RESTORE_PENDING_MESSAGE = '正在确认恢复结果';
/** 确认本次未提交后落库与响应使用的固定中文提示。 */
export const RESTORE_UNCOMMITTED_DETAIL = '恢复未完成，原有记录保留';
/** 维护期间业务请求被暂停的统一提示。 */
export const RESTORE_MAINTENANCE_MESSAGE = '正在恢复备份，系统已暂停服务，请稍后重试';
/** 预检失败固定提示。 */
export const RESTORE_VALIDATION_DETAIL = '备份校验未通过，已拒绝恢复，当前数据未改动';

export type MaintenancePhase = 'open' | 'restoring' | 'pending-verification';

export interface MaintenanceSnapshot {
  phase: MaintenancePhase;
  generation: number;
  pendingRunId: string | null;
  accepting: boolean;
  activeHttpRequests: number;
  lastTransitionAt: string;
}

export interface MaintenanceHooks {
  pause?: (context: { deadlineAt: number }) => Promise<void> | void;
  resume?: () => Promise<void> | void;
  onResolved?: () => Promise<void> | void;
}

/** 校验本次已验证摘要与长度并生成内部待核验标记。 */
export function buildRestorePendingMarker(digestHex: string, sizeBytes: number): string {
  if (!/^[0-9a-f]{64}$/.test(digestHex) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new RestoreStageError('credential', 'RESTORE_MARKER_INVALID');
  }
  return `${RESTORE_PENDING_MARKER_PREFIX}${digestHex}:${sizeBytes}`;
}

/** 解析内部待核验标记；非标记或格式异常返回 null。 */
export function parseRestorePendingMarker(
  value: string | null | undefined
): { digestHex: string; sizeBytes: number } | null {
  if (typeof value !== 'string' || !value.startsWith(RESTORE_PENDING_MARKER_PREFIX)) return null;
  const tail = value.slice(RESTORE_PENDING_MARKER_PREFIX.length);
  const [digestHex, sizeText, ...rest] = tail.split(':');
  if (rest.length > 0 || !digestHex || !/^[0-9a-f]{64}$/.test(digestHex) || !sizeText || !/^\d+$/.test(sizeText)) {
    return null;
  }
  const sizeBytes = Number(sizeText);
  if (!Number.isSafeInteger(sizeBytes)) return null;
  return { digestHex, sizeBytes };
}

/** 将审计行投影为对外 DTO：待核验只显示固定中文提示，内部标记不外泄。 */
export function projectBackupRunDto(
  row: {
    id: string;
    trigger_type: BackupTriggerType;
    status: BackupRunStatus;
    object_key: string | null;
    size_bytes: string | number | null;
    sha256_hex: string | null;
    error_detail: string | null;
    started_at: Date | string;
    finished_at: Date | string | null;
  }
): BackupRunDto {
  const toIso = (value: Date | string): string =>
    value instanceof Date ? value.toISOString() : String(value);
  const pending = typeof row.error_detail === 'string'
    && row.error_detail.startsWith(RESTORE_PENDING_MARKER_PREFIX);
  return {
    id: row.id,
    triggerType: row.trigger_type,
    // 未确证的恢复凭证保留处理中语义，不向前端提前显示成功或失败。
    status: pending ? 'running' : row.status,
    objectKey: row.object_key,
    sizeBytes:
      row.size_bytes === null || row.size_bytes === undefined
        ? null
        : Number(row.size_bytes),
    sha256Hex: row.sha256_hex,
    errorDetail: pending ? RESTORE_PENDING_MESSAGE : row.error_detail,
    startedAt: toIso(row.started_at),
    finishedAt: pending ? null : row.finished_at ? toIso(row.finished_at) : null,
  };
}

/**
 * 进程内维护门：管理业务入口代际、HTTP 在途计数与服务暂停/恢复。
 * 进入恢复或待核验时递增代际，旧 WS 帧和迟到回调因代际不符被丢弃。
 */
export class BackupRestoreMaintenance {
  private phase: MaintenancePhase = 'open';
  private generation = 0;
  private pendingRunId: string | null = null;
  private activeHttpRequests = 0;
  private httpWaiters: Array<() => void> = [];
  private pauseHooks: Array<NonNullable<MaintenanceHooks['pause']>> = [];
  private resumeHooks: Array<NonNullable<MaintenanceHooks['resume']>> = [];
  private resolvedHooks: Array<NonNullable<MaintenanceHooks['onResolved']>> = [];
  private lastTransitionAt = new Date().toISOString();

  public get isBlocked(): boolean {
    return this.phase !== 'open';
  }

  public get isPendingVerification(): boolean {
    return this.phase === 'pending-verification';
  }

  public get isRestoring(): boolean {
    return this.phase === 'restoring';
  }

  public get pendingVerificationRunId(): string | null {
    return this.pendingRunId;
  }

  public currentGeneration(): number {
    return this.generation;
  }

  public isAccepting(): boolean {
    return this.phase === 'open';
  }

  public isGenerationCurrent(generation: number): boolean {
    return this.phase === 'open' && generation === this.generation;
  }

  public registerHooks(hooks: MaintenanceHooks): void {
    if (hooks.pause) this.pauseHooks.push(hooks.pause);
    if (hooks.resume) this.resumeHooks.push(hooks.resume);
    if (hooks.onResolved) this.resolvedHooks.push(hooks.onResolved);
  }

  /** 登记已接纳的业务 HTTP 请求；返回幂等释放函数供响应/连接关闭时调用。 */
  beginHttpRequest(): () => void {
    this.activeHttpRequests += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeHttpRequests = Math.max(0, this.activeHttpRequests - 1);
      if (this.activeHttpRequests === 0) {
        const waiters = this.httpWaiters.splice(0);
        for (const resolve of waiters) resolve();
      }
    };
  }

  /** 等待维护前已接纳的业务 HTTP 请求完成，超时按工作截止失败。 */
  async waitForHttpIdle(deadlineAt: number): Promise<void> {
    const remaining = deadlineAt - Date.now();
    if (this.activeHttpRequests === 0) return;
    if (remaining <= 0) throw new RestoreStageError('drain', 'MAINTENANCE_DRAIN_TIMEOUT');
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new RestoreStageError('drain', 'MAINTENANCE_DRAIN_TIMEOUT'));
      }, remaining);
      timer.unref?.();
      this.httpWaiters.push(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** 关闭业务接纳、递增代际并排空已被接纳的工作；失败时恢复开放。 */
  async enterRestore(deadlineAt: number): Promise<void> {
    if (this.phase !== 'open') {
      throw new RestoreStageError('maintenance', 'RESTORE_ALREADY_ACTIVE');
    }
    this.phase = 'restoring';
    this.generation += 1;
    this.pendingRunId = null;
    this.touch();
    try {
      for (const hook of this.pauseHooks) {
        await hook({ deadlineAt });
      }
    } catch (error) {
      this.phase = 'open';
      this.pendingRunId = null;
      this.generation += 1;
      this.touch();
      await this.runResumeHooks();
      throw error;
    }
  }

  /** 启动时已有未结清待核验凭证：跳过迁移与后台调度并直接进入维护门。 */
  setStartupPendingVerification(runId: string): void {
    this.phase = 'pending-verification';
    this.pendingRunId = runId;
    this.generation += 1;
    this.touch();
  }

  /** 恢复事务结果不明：保持业务门关闭与原 UUID 待核验状态。 */
  markPendingVerification(runId: string): void {
    this.phase = 'pending-verification';
    this.pendingRunId = runId;
    this.touch();
  }

  /** 明确确认成功或确认未提交后开放业务，并递增代际丢弃旧回调。 */
  async completeRestore(): Promise<void> {
    if (this.phase === 'open') return;
    this.phase = 'open';
    this.pendingRunId = null;
    this.generation += 1;
    this.touch();
    await this.runResumeHooks();
  }

  /** 待核验凭证最终确证后开放业务并执行延后的启动迁移/对账/调度。 */
  async resolvePendingVerification(): Promise<void> {
    if (this.phase !== 'pending-verification') return;
    this.phase = 'open';
    this.pendingRunId = null;
    this.generation += 1;
    this.touch();
    await this.runResumeHooks();
    for (const hook of this.resolvedHooks) {
      await hook();
    }
  }

  public snapshot(): MaintenanceSnapshot {
    return {
      phase: this.phase,
      generation: this.generation,
      pendingRunId: this.pendingRunId,
      accepting: this.phase === 'open',
      activeHttpRequests: this.activeHttpRequests,
      lastTransitionAt: this.lastTransitionAt,
    };
  }

  private touch(): void {
    this.lastTransitionAt = new Date().toISOString();
  }

  private async runResumeHooks(): Promise<void> {
    for (const hook of this.resumeHooks) {
      try {
        await hook();
      } catch {
        // 恢复开放不被单个服务重挂异常阻塞；后续运行期错误由各服务日志闭环
      }
    }
  }
}

/** 维护期间仍可访问的只读/恢复入口；其余业务 HTTP 一律暂停。 */
export function isRestoreMaintenanceAllowedRoute(method: string, rawUrl: string): boolean {
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod === 'OPTIONS') return true;
  const pathname = (rawUrl.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
  if (normalizedMethod === 'GET' && pathname === '/api/v1/health') return true;
  if (normalizedMethod === 'GET' && pathname === '/api/v1/backups/runs') return true;
  if (normalizedMethod === 'POST' && pathname === '/api/v1/backups/restore') return true;
  // 精确查询只访问保留的 backup_runs，维护期间放行并在路由内验签、核对主人与令牌绑定。
  if (normalizedMethod === 'POST' && pathname === '/api/v1/backups/restore/status') return true;
  return false;
}

/** 仅主人可访问的业务路径；维护期间家人仍以 403 拒绝，不因维护门变成 503。 */
const OWNER_ONLY_MAINTENANCE_PATHS = [
  '/api/v1/code/attention',
  '/api/v1/backups/',
  '/api/v1/settings/backup',
];

/** 在 Fastify 应用上挂载维护门：暂停新业务请求并统计在途业务请求供排空。 */
export function registerMaintenanceHttpGuard(
  app: FastifyInstance,
  maintenance: BackupRestoreMaintenance,
  signingSecret?: string
): void {
  const releases = new WeakMap<FastifyRequest, () => void>();
  app.addHook('onRequest', async (request, reply) => {
    const pathname = (request.url.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
    if (pathname.startsWith('/ws/')) return;
    if (isRestoreMaintenanceAllowedRoute(request.method, request.url)) return;
    if (maintenance.isBlocked) {
      if (
        signingSecret &&
        OWNER_ONLY_MAINTENANCE_PATHS.some((prefix) => pathname === prefix || pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))
      ) {
        const header = request.headers.authorization;
        if (header?.startsWith('Bearer ')) {
          const token = header.slice('Bearer '.length).trim();
          try {
            const payload = verifyAccessToken(token, signingSecret);
            if (payload.role !== 'owner') {
              reply.code(403).send(
                createError(ErrorCode.FORBIDDEN, 'Owner role required during restore maintenance', '无访问权限')
              );
              return reply;
            }
          } catch {
            // 无效令牌仍按维护门统一拒绝，避免泄露内部鉴权细节
          }
        }
      }
      reply.code(503).send(
        createError(
          ErrorCode.INTERNAL_ERROR,
          'Restore maintenance is in progress',
          maintenance.isPendingVerification
            ? RESTORE_PENDING_MESSAGE
            : RESTORE_MAINTENANCE_MESSAGE
        )
      );
      return reply;
    }
    const release = maintenance.beginHttpRequest();
    releases.set(request, release);
    // HTTP 断开本身不算排空：只在业务处理器完成（onSend/onResponse）时释放，
    // 真实数据库事务与派发排空仍由 pause 钩子按提交/回滚/连接退出等待。
  });
  app.addHook('onSend', async (request, _reply, payload) => {
    releases.get(request)?.();
    releases.delete(request);
    return payload;
  });
  app.addHook('onResponse', async (request) => {
    releases.get(request)?.();
    releases.delete(request);
  });
}

export interface VerifyRestoreCredentialOptions {
  dbContext: DbContext;
  databaseUrl?: string;
  migrationsDir: string;
  runId: string;
  expectedDigestHex?: string;
  expectedSizeBytes?: number;
  verifyTimeoutMs?: number;
  faults?: RestoreFaultHooks;
}

export interface RestoreVerifyOutcome {
  state: 'saved' | 'uncommitted' | 'pending';
  reason?: string;
  controlPid?: number | null;
}

interface CredentialRow extends Record<string, unknown> {
  id: string;
  trigger_type: BackupTriggerType;
  status: BackupRunStatus;
  size_bytes: string | number | null;
  sha256_hex: string | null;
  error_detail: string | null;
}

type CredentialExecutor = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    params?: unknown[]
  ): Promise<T[]>;
};

async function verifyWithExecutor(
  executor: CredentialExecutor,
  options: VerifyRestoreCredentialOptions
): Promise<RestoreVerifyOutcome> {
  const rows = await executor.query<CredentialRow>(
    `SELECT id, trigger_type, status, size_bytes, sha256_hex, error_detail
       FROM backup_runs WHERE id = $1`,
    [options.runId]
  );
  const row = rows[0];
  if (!row) return { state: 'pending', reason: 'row_missing' };
  if (row.trigger_type !== 'restore') return { state: 'pending', reason: 'not_restore_row' };
  const marker = parseRestorePendingMarker(row.error_detail);
  if (!marker) {
    // 已绑定但仍是 running 且没有任何待核验标记：取得恢复独占锁后确认上次在写入前中断，只更新原审计行状态。
    if (row.status === 'running') {
      let bindingRows: Array<{
        request_id: string | null;
        request_owner_id: string | null;
        request_owner_token_version: number | null;
      }>;
      try {
        bindingRows = await executor.query(
          `SELECT request_id, request_owner_id, request_owner_token_version
             FROM backup_runs WHERE id = $1`,
          [options.runId]
        );
      } catch {
        // 旧库尚未应用 0053：保留原有 marker_missing 待核验分支。
        return { state: 'pending', reason: 'marker_missing' };
      }
      const binding = bindingRows[0];
      if (
        binding?.request_id &&
        binding.request_owner_id &&
        binding.request_owner_token_version !== null
      ) {
        const updated = await executor.query<{ id: string }>(
          `UPDATE backup_runs
              SET status = 'failed', error_detail = $2, finished_at = COALESCE(finished_at, NOW())
            WHERE id = $1 AND trigger_type = 'restore' AND status = 'running'
              AND request_id IS NOT NULL
              AND (error_detail IS NULL OR error_detail NOT LIKE $3)
            RETURNING id`,
          [options.runId, RESTORE_UNCOMMITTED_DETAIL, `${RESTORE_PENDING_MARKER_PREFIX}%`]
        );
        if (updated.length !== 1) return { state: 'pending', reason: 'concurrent_update' };
        return { state: 'uncommitted' };
      }
    }
    return { state: 'pending', reason: 'marker_missing' };
  }
  const expectedDigest = options.expectedDigestHex ?? marker.digestHex;
  const expectedSize = options.expectedSizeBytes ?? marker.sizeBytes;
  if (expectedDigest !== marker.digestHex || expectedSize !== marker.sizeBytes) {
    return { state: 'pending', reason: 'marker_expected_mismatch' };
  }
  if (row.sha256_hex !== marker.digestHex || Number(row.size_bytes) !== marker.sizeBytes) {
    return { state: 'pending', reason: 'credential_mismatch' };
  }

  if (row.status === 'running') {
    const updated = await executor.query<{ id: string }>(
      `UPDATE backup_runs
          SET status = 'failed', error_detail = $2, finished_at = COALESCE(finished_at, NOW())
        WHERE id = $1 AND trigger_type = 'restore' AND status = 'running' AND error_detail = $3
        RETURNING id`,
      [options.runId, RESTORE_UNCOMMITTED_DETAIL, row.error_detail]
    );
    if (updated.length !== 1) return { state: 'pending', reason: 'concurrent_update' };
    return { state: 'uncommitted' };
  }

  if (row.status === 'success') {
    const migrationRows = await executor.query<{ filename: string }>(
      `SELECT filename FROM _nbot_migrations ORDER BY filename`
    );
    const expectedFiles = await listMigrationFiles(options.migrationsDir);
    const actualFiles = migrationRows.map((item) => item.filename);
    if (
      actualFiles.length !== expectedFiles.length ||
      actualFiles.some((file, index) => file !== expectedFiles[index])
    ) {
      return { state: 'pending', reason: 'migrations_mismatch' };
    }
    const cleared = await executor.query<{ id: string }>(
      `UPDATE backup_runs SET error_detail = NULL
        WHERE id = $1 AND status = 'success' AND error_detail = $2
        RETURNING id`,
      [options.runId, row.error_detail]
    );
    if (cleared.length !== 1) return { state: 'pending', reason: 'marker_clear_failed' };
    return { state: 'saved' };
  }

  return { state: 'pending', reason: 'unexpected_status' };
}

/**
 * 复用审计行作为提交凭证的核验入口：总时限内用独立控制连接取得同一数据库独占锁，
 * 再按原 UUID 核对状态、摘要、长度与迁移清单；证据不足或控制连接不可用一律保留待核验。
 */
export async function verifyRestoreCredential(
  options: VerifyRestoreCredentialOptions
): Promise<RestoreVerifyOutcome> {
  const timeoutMs = Math.max(500, Math.floor(options.verifyTimeoutMs ?? 10_000));
  const deadlineAt = Date.now() + timeoutMs;
  const remaining = () => deadlineAt - Date.now();
  if (options.dbContext.driver === 'pglite') {
    try {
      return await verifyWithExecutor(options.dbContext, options);
    } catch {
      return { state: 'pending', reason: 'pglite_query_failed' };
    }
  }
  if (!options.databaseUrl) return { state: 'pending', reason: 'database_url_missing' };

  let session: PostgresControlSession | null = null;
  try {
    session = createPostgresControlSession(options.databaseUrl, {
      connectTimeoutMs: Math.max(100, Math.min(3000, remaining())),
      statementTimeoutMs: timeoutMs,
      faults: options.faults,
    });
  } catch {
    return { state: 'pending', reason: 'control_unavailable' };
  }
  let verifyTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    await session.connect();
    const lockWait = Math.max(1, Math.min(5000, remaining()));
    await session.acquireExclusiveLock(lockWait);
    const outcome = await Promise.race([
      verifyWithExecutor(session, options),
      new Promise<RestoreVerifyOutcome>((resolve) => {
        verifyTimer = setTimeout(
          () => resolve({ state: 'pending', reason: 'verify_timeout' }),
          Math.max(1, remaining())
        );
        verifyTimer.unref?.();
      }),
    ]);
    return { ...outcome, controlPid: session.pid };
  } catch (error) {
    if (error instanceof RestoreStageError && error.code === 'RESTORE_DB_LOCK_TIMEOUT') {
      return { state: 'pending', reason: 'lock_timeout' };
    }
    if (error instanceof RestoreStageError && error.code === 'RESTORE_CONTROL_UNAVAILABLE') {
      return { state: 'pending', reason: 'control_unavailable' };
    }
    return { state: 'pending', reason: 'control_error' };
  } finally {
    if (verifyTimer) clearTimeout(verifyTimer);
    try {
      await session.releaseAndClose();
    } catch {
      session.forceClose();
    }
  }
}

export interface StartupPendingRestoreCheck {
  state: 'none' | 'saved' | 'uncommitted' | 'pending';
  runId?: string;
}

/** 启动时在迁移、对账与后台调度之前核对未结清的恢复凭证。 */
export async function checkPendingRestoreOnStartup(options: {
  dbContext: DbContext;
  databaseUrl?: string;
  migrationsDir: string;
  verifyTimeoutMs?: number;
  faults?: RestoreFaultHooks;
}): Promise<StartupPendingRestoreCheck> {
  // 新库尚无 backup_runs 时 to_regclass 返回 NULL 正常初始化；查询错误不静默放开业务门。
  const tableRows = await options.dbContext.query<{ name: string | null }>(
    `SELECT to_regclass('public.backup_runs')::text AS name`
  );
  if (!tableRows[0]?.name) return { state: 'none' };
  const rows = await options.dbContext.query<CredentialRow>(
    `SELECT id, trigger_type, status, size_bytes, sha256_hex, error_detail
       FROM backup_runs
      WHERE trigger_type = 'restore'
        AND status IN ('running', 'success')
        AND error_detail LIKE $1
      ORDER BY started_at DESC
      LIMIT 1`,
    [`${RESTORE_PENDING_MARKER_PREFIX}%`]
  );
  const row = rows[0];
  let resolvedState: StartupPendingRestoreCheck['state'] = 'none';
  let resolvedRunId: string | undefined;
  if (row) {
    const marker = parseRestorePendingMarker(row.error_detail);
    if (!marker) return { state: 'pending', runId: row.id };
    const outcome = await verifyRestoreCredential({
      dbContext: options.dbContext,
      databaseUrl: options.databaseUrl,
      migrationsDir: options.migrationsDir,
      runId: row.id,
      expectedDigestHex: marker.digestHex,
      expectedSizeBytes: marker.sizeBytes,
      verifyTimeoutMs: options.verifyTimeoutMs,
      faults: options.faults,
    });
    if (outcome.state === 'pending') return { state: 'pending', runId: row.id };
    resolvedState = outcome.state;
    resolvedRunId = row.id;
  }

  // 0053 未应用前的旧库没有请求身份列，直接返回；应用后再检查已绑定未结清的恢复行。
  const columnRows = await options.dbContext.query<{ column_name: string }>(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'backup_runs'
        AND column_name = ANY($1::text[])`,
    [['request_id', 'request_owner_id', 'request_owner_token_version']]
  );
  if (columnRows.length !== 3) return { state: resolvedState, runId: resolvedRunId };

  const boundRows = await options.dbContext.query<CredentialRow>(
    `SELECT id, trigger_type, status, size_bytes, sha256_hex, error_detail
       FROM backup_runs
      WHERE trigger_type = 'restore'
        AND status = 'running'
        AND request_id IS NOT NULL
        AND (error_detail IS NULL OR error_detail NOT LIKE $1)
      ORDER BY started_at DESC
      LIMIT 1`,
    [`${RESTORE_PENDING_MARKER_PREFIX}%`]
  );
  const boundRow = boundRows[0];
  if (!boundRow) return { state: resolvedState, runId: resolvedRunId };

  // 取得恢复独占锁后确认没有活跃恢复事务，把同一行确认为写前中断；证据不足保持待核验。
  const boundOutcome = await verifyRestoreCredential({
    dbContext: options.dbContext,
    databaseUrl: options.databaseUrl,
    migrationsDir: options.migrationsDir,
    runId: boundRow.id,
    verifyTimeoutMs: options.verifyTimeoutMs,
    faults: options.faults,
  });
  if (boundOutcome.state === 'pending') return { state: 'pending', runId: boundRow.id };
  return { state: boundOutcome.state, runId: boundRow.id };
}
