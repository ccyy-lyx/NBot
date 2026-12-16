/**
 * 恢复请求身份、接纳绑定与精确查询的共享服务实现（apps/server，S11A）。
 * 请求凭证只按当前主人与 requestId 等值绑定到保留的 backup_runs 审计行；
 * 状态投影只依据持久审计行与当前进程是否仍持有执行权，不重跑恢复。
 */
import {
  ErrorCode,
  type BackupRunDto,
  type BackupTriggerType,
  type BackupRunStatus,
  type RestoreRequestState,
  type RestoreRequestStatusDto,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import {
  projectBackupRunDto,
  RESTORE_PENDING_MARKER_PREFIX,
  RESTORE_PENDING_MESSAGE,
} from './backupRestoreMaintenance.js';

/** 同一主人的同一请求凭证已经绑定时的固定提示，不拼接触发对象键或内部 UUID。 */
export const RESTORE_REQUEST_BOUND_MESSAGE = '这次恢复请求已经登记，请查询结果，不会重复执行';
/** 当前主人没有精确绑定记录时的固定提示，不泄露是否存在或属于他人。 */
export const RESTORE_REQUEST_NOT_FOUND_MESSAGE = '没有查到这次请求的恢复记录';
/** 精确查询因审计存储或控制连接不可用时的固定提示。 */
export const RESTORE_REQUEST_STORAGE_MESSAGE = '暂时无法查询恢复记录，请稍后重试';
/** 列表响应中的请求身份能力版本，客户端仅在看到 1 时启用新提交与精确查询。 */
export const RESTORE_REQUEST_VERSION = 1 as const;
/** 0053 属于保留的 backup_runs 基础设施，恢复旧归档时由当前 Hub 确认后直接登记已满足。 */
export const RESTORE_REQUEST_IDENTITY_MIGRATION = '0053_backup_restore_request_identity.sql';
/** 0053 建立的同一主人同一请求凭证唯一部分索引名。 */
export const RESTORE_REQUEST_IDENTITY_INDEX = 'uq_backup_runs_request_owner_request';

export interface RestoreRequestOwner {
  /** 主人令牌主体 sub，只来自已验签登录态。 */
  sub: string;
  /** 主人令牌版本 tv，接纳时固定写入绑定列。 */
  tokenVersion: number;
}

export interface RestoreRequestBindingRow extends Record<string, unknown> {
  id: string;
  trigger_type: BackupTriggerType;
  status: BackupRunStatus;
  object_key: string | null;
  size_bytes: string | number | null;
  sha256_hex: string | null;
  error_detail: string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
  request_id: string;
  request_owner_id: string;
  request_owner_token_version: number;
}

type QueryExecutor = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    params?: unknown[]
  ): Promise<T[]>;
};

/** 同一主人的同一凭证已登记：转精确查询，绝不执行第二次恢复。 */
export function restoreRequestBoundError(): AppError {
  return new AppError({
    statusCode: 409,
    code: ErrorCode.RESTORE_REQUEST_BOUND,
    message: 'Restore request is already bound',
    userMessage: RESTORE_REQUEST_BOUND_MESSAGE,
  });
}

/** 精确查询无当前主人绑定时统一返回 404，不泄露他人记录或审计 UUID。 */
export function restoreRequestNotFoundError(): AppError {
  return new AppError({
    statusCode: 404,
    code: ErrorCode.NOT_FOUND,
    message: 'Restore request not found',
    userMessage: RESTORE_REQUEST_NOT_FOUND_MESSAGE,
  });
}

/** 查询无法读取审计记录时返回 503，不能折算成无绑定 404。 */
export function restoreRequestStorageError(): AppError {
  return new AppError({
    statusCode: 503,
    code: ErrorCode.INTERNAL_ERROR,
    message: 'Restore request audit storage unavailable',
    userMessage: RESTORE_REQUEST_STORAGE_MESSAGE,
  });
}

/** 判断 error_detail 是否承载内部待核验标记（无需验证摘要格式，格式问题同样保留待核验）。 */
export function hasRestorePendingMarker(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(RESTORE_PENDING_MARKER_PREFIX);
}

/** 校验是否为 PostgreSQL 唯一约束冲突（并发绑定同一主人同一凭证时由部分唯一索引兜底）。 */
export function isUniqueConstraintViolation(error: unknown): boolean {
  return String((error as { code?: unknown } | null)?.code ?? '') === '23505';
}

/**
 * 按当前主人与请求凭证精确读取一条绑定记录。
 * 传入 tokenVersion 时同时核对绑定令牌版本（精确查询口径）；接纳重复检查只按主人与凭证。
 */
export async function lookupBoundRestoreRunRow(
  executor: QueryExecutor,
  params: { ownerId: string; requestId: string; tokenVersion?: number }
): Promise<RestoreRequestBindingRow | null> {
  const columns = `id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail,
    started_at, finished_at, request_id, request_owner_id, request_owner_token_version`;
  const values: unknown[] = [params.ownerId, params.requestId];
  let versionClause = '';
  if (params.tokenVersion !== undefined) {
    values.push(params.tokenVersion);
    versionClause = ' AND request_owner_token_version = $3';
  }
  const rows = await executor.query<RestoreRequestBindingRow>(
    `SELECT ${columns}
       FROM backup_runs
      WHERE trigger_type = 'restore'
        AND request_owner_id = $1
        AND request_id = $2${versionClause}
      LIMIT 1`,
    values
  );
  return rows[0] ?? null;
}

/**
 * 接纳点短事务：新建真实恢复审计行并一次写入 requestId、主人 sub 与令牌版本。
 * 插入提交是唯一接纳点；唯一部分索引冲突由调用方转成 409 RESTORE_REQUEST_BOUND。
 */
export async function createBoundRestoreRun(
  dbContext: DbContext,
  params: { objectKey: string; requestId: string; owner: RestoreRequestOwner }
): Promise<{ id: string }> {
  return dbContext.withTransaction(async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO backup_runs
         (trigger_type, status, object_key, request_id, request_owner_id, request_owner_token_version)
       VALUES ('restore', 'running', $1, $2, $3, $4)
       RETURNING id`,
      [params.objectKey, params.requestId, params.owner.sub, params.owner.tokenVersion]
    );
    const id = rows[0]?.id;
    if (!id) throw new Error('RESTORE_BIND_INSERT_FAILED');
    return { id };
  });
}

/** 核对 0053 请求身份列、完整性约束与唯一部分索引已在当前库就绪，供旧归档恢复只登记不改表。 */
export async function isRestoreRequestIdentitySchemaReady(executor: QueryExecutor): Promise<boolean> {
  const columns = await executor.query<{ column_name: string }>(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'backup_runs'
        AND column_name = ANY($1::text[])`,
    [['request_id', 'request_owner_id', 'request_owner_token_version']]
  );
  if (columns.length !== 3) return false;
  const constraints = await executor.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = 'public.backup_runs'::regclass
        AND conname = 'chk_backup_runs_request_identity'`,
    []
  );
  if (constraints.length !== 1) return false;
  const indexes = await executor.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'backup_runs'
        AND indexname = $1`,
    [RESTORE_REQUEST_IDENTITY_INDEX]
  );
  const def = indexes[0]?.indexdef ?? '';
  return (
    /unique/i.test(def) &&
    /request_owner_id/.test(def) &&
    /request_id/.test(def) &&
    /where/i.test(def) &&
    /is not null/i.test(def)
  );
}

/**
 * 仅按绑定行持久证据与当前执行权投影四态。
 * 正在执行时即使行内已有待核验标记仍为 accepted_running；未持执行权且标记仍在或 running 未结清为待核验。
 */
export function classifyRestoreRequestState(
  row: Pick<RestoreRequestBindingRow, 'status' | 'error_detail'>,
  options: { executionActive: boolean }
): RestoreRequestState {
  if (options.executionActive) return 'accepted_running';
  if (hasRestorePendingMarker(row.error_detail) || row.status === 'running') {
    return 'pending_verification';
  }
  if (row.status === 'success') return 'confirmed_success';
  if (row.status === 'failed') return 'confirmed_not_committed';
  return 'pending_verification';
}

/** 构造精确查询 DTO：待核验时 run 固定投影为 running 与固定中文提示，不暴露内部标记。 */
export function buildRestoreRequestStatusDto(
  requestId: string,
  row: RestoreRequestBindingRow,
  state: RestoreRequestState
): RestoreRequestStatusDto {
  let run: BackupRunDto;
  if (state === 'accepted_running') {
    // 正在执行时内部待核验标记尚未对外生效，投影为普通运行中记录。
    run = projectBackupRunDto({
      ...row,
      status: 'running',
      error_detail: null,
      finished_at: null,
    });
  } else if (state === 'pending_verification') {
    run = {
      ...projectBackupRunDto(row),
      status: 'running',
      errorDetail: RESTORE_PENDING_MESSAGE,
      finishedAt: null,
    };
  } else {
    run = projectBackupRunDto(row);
  }
  return { requestId, state, run };
}
