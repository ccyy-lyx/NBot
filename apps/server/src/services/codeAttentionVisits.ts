/**
 * M2 S20 收件箱点击访问、固定批次与清理服务（apps/server）
 * 职责：签发能力窗口与 intake，按点击前签名水位 L 和首次接纳固定 U 冻结历史事实与候选；
 * 验证已显示 K 分块后原子封存固定集合，再按一次性批次许可逐项判定 eligible/outside/ambiguous；
 * 所有等待不占数据库连接，关闭/到期/换代后回收临时引用而保留已确认批回执。
 */
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  ATTENTION_INTAKE_TTL_SECONDS,
  ATTENTION_PAGE_PROOF_TTL_SECONDS,
  ATTENTION_VISIT_BATCH_SIZE,
  ATTENTION_VISIT_ERRORS,
  ATTENTION_VISIT_EXECUTION_TTL_SECONDS,
  ATTENTION_VISIT_SCAN_STEP,
  ATTENTION_WATERMARK_SERVICE,
  attentionKCanonicalText,
  type AttentionIntakeClaims,
  type AttentionPageProofDto,
  type AttentionPageProofIdentity,
  type AttentionPageProofPayload,
  type AttentionVisitKItem,
  type AttentionVisitOutcome,
  type CodeAttentionCountsDto,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import {
  computePermissionGeneration,
  issueAttentionWatermarkTx,
  readDataEpoch,
  readPermissionGeneration,
  resolveProtocolSigningSecret,
  verifyAttentionWatermark,
  type AttentionProtocolActor,
  type AttentionProtocolContext,
} from './codeAttentionProtocol.js';

const INTAKE_PREFIX = 'attnintake1';
const PAGE_PREFIX = 'attnpage1';
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function validProtocolTimestamp(value: string): number | null {
  if (!TIMESTAMP_RE.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 共享摘要文本的 sha256：服务端验签与测试计算固定 K 集合根共用同一实现。 */
export function digestAttentionKItems(
  items: Array<Pick<AttentionVisitKItem, 'kind' | 'sourceId' | 'sourceEventId' | 'ordinal'>>
): string {
  return createHash('sha256').update(attentionKCanonicalText(items), 'utf8').digest('hex');
}

export async function readCurrentProtocolContext(
  tx: DbTx | DbContext,
  actor: Pick<AttentionProtocolActor, 'tokenVersion'>
): Promise<AttentionProtocolContext> {
  return {
    dataEpoch: await readDataEpoch(tx),
    permissionGeneration: await readPermissionGeneration(tx, actor.tokenVersion),
  };
}

/** 签发不透明短时 intake；绑定主人、sid、服务、权限代、数据代与数据库时点窗口。 */
export async function issueAttentionIntakeTx(
  tx: DbTx | DbContext,
  secret: string,
  actor: AttentionProtocolActor
): Promise<{ intake: string; intakeExpiresAt: string; dataEpoch: string; permissionGeneration: string }> {
  const [row] = await tx.query<{
    data_epoch: string; permission_generation: string; expires_at: string;
  }>(`WITH t AS (SELECT clock_timestamp() AS ts)
    SELECT (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS data_epoch,
      (SELECT generation::text FROM code_attention_permission_state WHERE singleton) AS permission_generation,
      to_char(((SELECT ts FROM t) + INTERVAL '${ATTENTION_INTAKE_TTL_SECONDS} seconds') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at`);
  if (!row?.data_epoch || !row.permission_generation) throw new Error('Attention protocol control records are missing');
  const permissionGeneration = computePermissionGeneration(row.permission_generation, actor.tokenVersion);
  const payload: AttentionIntakeClaims = {
    v: 1, typ: 'intake', svc: ATTENTION_WATERMARK_SERVICE, sub: actor.subjectId, sid: actor.sid,
    pg: permissionGeneration, ep: row.data_epoch, exp: row.expires_at,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(`${INTAKE_PREFIX}:${payloadB64}`).digest('base64url');
  return {
    intake: `${INTAKE_PREFIX}.${payloadB64}.${sig}`,
    intakeExpiresAt: row.expires_at,
    dataEpoch: row.data_epoch,
    permissionGeneration,
  };
}

export interface VerifyIntakeInput {
  service?: string;
  subjectId: string;
  sid: string;
  permissionGeneration: string;
  dataEpoch: string;
}

/** 验签并核对 intake 绑定与有效期；任何伪造、过期、错上下文或形态异常都返回 false。 */
export function verifyAttentionIntake(
  secret: string,
  expected: VerifyIntakeInput,
  token: unknown,
  nowMs: number = Date.now()
): boolean {
  if (typeof token !== 'string' || token.length < 32 || token.length > 4096) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== INTAKE_PREFIX) return false;
  const payloadB64 = parts[1]!;
  const sigB64 = parts[2]!;
  if (!payloadB64 || !sigB64) return false;
  try {
    const raw = Buffer.from(payloadB64, 'base64url');
    if (raw.toString('base64url') !== payloadB64) return false;
    const expectedSig = Buffer.from(createHmac('sha256', secret)
      .update(`${INTAKE_PREFIX}:${payloadB64}`).digest('base64url'), 'base64url');
    const actualSig = Buffer.from(sigB64, 'base64url');
    if (actualSig.toString('base64url') !== sigB64 || expectedSig.length !== actualSig.length ||
        !timingSafeEqual(expectedSig, actualSig)) return false;
    const payload = JSON.parse(raw.toString('utf8')) as Partial<AttentionIntakeClaims>;
    if (!payload || typeof payload !== 'object' || payload.v !== 1 || payload.typ !== 'intake') return false;
    const service = expected.service ?? ATTENTION_WATERMARK_SERVICE;
    if (payload.svc !== service || payload.sub !== expected.subjectId || payload.sid !== expected.sid ||
        payload.pg !== expected.permissionGeneration || payload.ep !== expected.dataEpoch ||
        typeof payload.exp !== 'string') return false;
    const expMs = validProtocolTimestamp(payload.exp);
    if (expMs === null || nowMs > expMs) return false;
    return true;
  } catch {
    return false;
  }
}

/** 签发送当前页显示内容的页面凭证；items 顺序与内容摘要一起绑定，客户端只原样回传。 */
export async function issueAttentionPageProofTx(
  tx: DbTx | DbContext,
  secret: string,
  actor: AttentionProtocolActor,
  context: AttentionProtocolContext,
  page: { kind: string; id: string; revision: string; items: AttentionPageProofIdentity[] }
): Promise<AttentionPageProofDto> {
  const [row] = await tx.query<{ expires_at: string }>(
    `SELECT to_char((clock_timestamp() + INTERVAL '${ATTENTION_PAGE_PROOF_TTL_SECONDS} seconds') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at`
  );
  if (!row?.expires_at) throw new Error('Failed to read database clock for page proof');
  const payload: AttentionPageProofPayload = {
    v: 1, typ: 'page', svc: ATTENTION_WATERMARK_SERVICE, sub: actor.subjectId, sid: actor.sid,
    pg: context.permissionGeneration, ep: context.dataEpoch, pk: page.kind, pi: page.id,
    rev: page.revision,
    items: page.items.map((item) => [item.kind, item.sourceId ?? null, item.sourceEventId]),
    exp: row.expires_at,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(`${PAGE_PREFIX}:${payloadB64}`).digest('base64url');
  return { pageProof: `${PAGE_PREFIX}.${payloadB64}.${sig}`, pageProofExpiresAt: row.expires_at };
}

/** 验签页面凭证并核对绑定上下文、有效期；返回解析后的载荷供检查显示顺序与真实来源。 */
export function verifyAttentionPageProof(
  secret: string,
  expected: VerifyIntakeInput,
  token: unknown,
  nowMs: number = Date.now()
): AttentionPageProofPayload | null {
  if (typeof token !== 'string' || token.length < 32 || token.length > 262_144) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PAGE_PREFIX) return null;
  const payloadB64 = parts[1]!;
  const sigB64 = parts[2]!;
  if (!payloadB64 || !sigB64) return null;
  try {
    const raw = Buffer.from(payloadB64, 'base64url');
    if (raw.toString('base64url') !== payloadB64) return null;
    const expectedSig = Buffer.from(createHmac('sha256', secret)
      .update(`${PAGE_PREFIX}:${payloadB64}`).digest('base64url'), 'base64url');
    const actualSig = Buffer.from(sigB64, 'base64url');
    if (actualSig.toString('base64url') !== sigB64 || expectedSig.length !== actualSig.length ||
        !timingSafeEqual(expectedSig, actualSig)) return null;
    const payload = JSON.parse(raw.toString('utf8')) as AttentionPageProofPayload;
    if (!payload || typeof payload !== 'object' || payload.v !== 1 || payload.typ !== 'page') return null;
    const service = expected.service ?? ATTENTION_WATERMARK_SERVICE;
    if (payload.svc !== service || payload.sub !== expected.subjectId || payload.sid !== expected.sid ||
        payload.pg !== expected.permissionGeneration || payload.ep !== expected.dataEpoch ||
        typeof payload.exp !== 'string' || !Array.isArray(payload.items)) return null;
    const expMs = validProtocolTimestamp(payload.exp);
    if (expMs === null || nowMs > expMs) return null;
    if (payload.items.some((item) => !Array.isArray(item) || item.length !== 3 ||
        typeof item[0] !== 'string' || (item[1] !== null && typeof item[1] !== 'string') || typeof item[2] !== 'string')) return null;
    return payload;
  } catch {
    return null;
  }
}

const PENDING_KINDS = ['approval', 'question'] as const;
const VISIT_PERMIT_TTL_SECONDS = 60;
const OWNER_STATE_REVISION_SQL = (alias = 'os') =>
  `COALESCE((SELECT ${alias}.revision::text FROM code_attention_owner_state ${alias} WHERE ${alias}.owner_user_id = $1), '0')`;

export interface AttentionVisitChange {
  ownerId: string;
  revision: string;
  affectedIds: string[];
  refetchAll: boolean;
  dataEpoch: string;
}

export interface AttentionVisitsDeps {
  commitReads(tx: DbTx, ownerId: string, eventIds: string[]): Promise<{
    revision: string;
    changedIds: string[];
    counts: CodeAttentionCountsDto;
    dataEpoch: string;
    change?: AttentionVisitChange;
  }>;
  publishChange(change: AttentionVisitChange | undefined): void;
}

export interface VisitCapabilityInput {
  actor: AttentionProtocolActor;
}

export interface VisitCreateInput {
  dataEpoch: string;
  entryId: string;
  entrySeq: string;
  sessionId: string;
  intake: string;
  selectedIds: string[];
  lowerWatermark?: string;
  watermarkSignature?: string;
  watermarkSnapshotAt?: string;
  watermarkValidUntil?: string;
  candidateDigest: string;
  candidateCount: number;
  candidateChunkCount: number;
}

export interface VisitChunkInput {
  visitId: string;
  chunkNo: number;
  pageProof: string;
  digest: string;
  rowCount: number;
  ordinalStart: number;
  items: AttentionVisitKItem[];
}

export interface VisitBatchAcceptInput {
  visitId: string;
  batchNo: number;
  pageConfirmed: boolean;
  entryId?: string;
  entrySeq?: string;
}

export interface VisitReadInput {
  visitId: string;
  batchNo: number;
  commitPermit: string;
  entrySeq?: string;
}

export interface VisitStatusInput {
  visitId: string;
  batchNo?: number;
  entrySeq?: string;
}

interface VisitRow {
  [key: string]: unknown;
  visit_id: string;
  owner_user_id: string;
  sid: string;
  permission_generation: string;
  data_epoch: string;
  entry_id: string;
  entry_seq: string;
  session_id: string;
  lower_revision: string;
  upper_revision: string;
  has_lower_watermark: boolean;
  queue_state: string;
  intake_expires_at: string;
  execution_expires_at: string;
  sealed_at: string | null;
  closed_at: string | null;
  candidate_digest: string;
  candidate_count: number;
  candidate_chunk_count: number;
  k_received_chunks: number;
  scan_done: boolean;
  scan_cursor_bucket: number;
  scan_cursor_occurred_at: string | null;
  scan_cursor_id: string | null;
  scanned_count: string;
  selected_ids: unknown;
  created_at: string;
}

interface EventFactRow {
  [key: string]: unknown;
  id: string;
  kind: string;
  source_id: string | null;
  code_session_id: string;
  occurred_at: string;
  read_at: string | null;
  ignored_at: string | null;
  settled_at: string | null;
  born_revision: string | null;
  eligibility_from_revision: string | null;
  eligibility_changed_revision: string | null;
  archived_at: string | null;
  archived_through_at: string | null;
  project_present: boolean;
}

type CandidateOutcomeInput = Pick<EventFactRow,
  'born_revision' | 'eligibility_from_revision' | 'eligibility_changed_revision'> & {
  read_at: string | null;
  ignored_at: string | null;
  allowedIgnored: boolean;
};

function visitError(statusCode: number, code: string, message: string, userMessage: string): AppError {
  return new AppError({ statusCode, code, message, userMessage });
}

function selectionInvalid(message = 'Invalid attention visit input'): AppError {
  return visitError(422, ATTENTION_VISIT_ERRORS.SELECTION_INVALID, message,
    '访问收件箱的参数无效，请重新进入后再试');
}

function intakeInvalid(): AppError {
  return visitError(422, ATTENTION_VISIT_ERRORS.INTAKE_INVALID, 'Attention visit intake is invalid',
    '收件箱准备已过期，请返回列表后重新打开');
}

function contextStale(): AppError {
  return visitError(409, ATTENTION_VISIT_ERRORS.CONTEXT_STALE, 'Attention visit context is stale',
    '登录或权限已变化，请刷新收件箱后重新进入');
}

function visitSuperseded(): AppError {
  return visitError(409, ATTENTION_VISIT_ERRORS.VISIT_SUPERSEDED, 'Attention visit has been superseded',
    '本次打开已被更新的导航替代，请以当前页面为准');
}

function visitClosed(): AppError {
  return visitError(409, ATTENTION_VISIT_ERRORS.VISIT_CLOSED, 'Attention visit is closed or expired',
    '本次打开已结束，请重新进入会话');
}

function pageProofInvalid(): AppError {
  return visitError(422, ATTENTION_VISIT_ERRORS.PAGE_PROOF_INVALID, 'Attention page proof is invalid',
    '页面内容凭证无效，请重新打开页面');
}

function kMismatch(): AppError {
  return visitError(409, ATTENTION_VISIT_ERRORS.K_MISMATCH, 'Attention K candidate list mismatch',
    '已显示清单校验未通过，请刷新后重试');
}

function notSealed(): AppError {
  return visitError(409, ATTENTION_VISIT_ERRORS.VISIT_NOT_SEALED, 'Attention visit is not sealed',
    '本次打开的准备尚未完成，请稍后重试');
}

function batchConflict(): AppError {
  return visitError(409, ATTENTION_VISIT_ERRORS.BATCH_CONFLICT, 'Attention visit batch conflict',
    '该批清单状态已变化，请重新查询');
}

function permitInvalid(): AppError {
  return visitError(409, ATTENTION_VISIT_ERRORS.PERMIT_INVALID, 'Attention commit permit is invalid',
    '本批提交许可无效或已过期，请重新查询结果');
}

function visitNotFound(): AppError {
  return visitError(404, 'NOT_FOUND', 'Attention visit not found', '未找到该收件箱访问');
}

function parseBig(value: string | number | null | undefined): bigint | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    return BigInt(typeof value === 'number' ? Math.trunc(value) : value);
  } catch {
    return null;
  }
}

/**
 * 冻结证据逐项判定：可证旧 eligible、点击后新项 outside、缺证或落在 L/U 之间 ambiguous。
 * 不读取当前资格倒填；写入阶段再单独复查当前真实状态。
 */
export function classifyVisitEligibility(
  fact: CandidateOutcomeInput,
  lower: string,
  upper: string
): AttentionVisitOutcome {
  const L = parseBig(lower) ?? 0n;
  const U = parseBig(upper) ?? 0n;
  const born = parseBig(fact.born_revision);
  const from = parseBig(fact.eligibility_from_revision);
  const changed = parseBig(fact.eligibility_changed_revision);
  if (born === null || from === null || changed === null) return 'ambiguous';
  if (born > U) return 'outside';
  if (born > L) return 'ambiguous';
  if (changed > U || from > U) return 'outside';
  if (changed > L || from > L) return 'ambiguous';
  if (fact.read_at !== null) return 'outside';
  if (fact.ignored_at !== null && !fact.allowedIgnored) return 'outside';
  return 'eligible';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function asJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // fall through to empty object
    }
  }
  return {};
}

function decodeIntakeExpiry(token: string): string {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as AttentionIntakeClaims;
    if (typeof payload.exp !== 'string') throw new Error('missing exp');
    return payload.exp;
  } catch {
    throw intakeInvalid();
  }
}

function visitDto(row: VisitRow) {
  return {
    visitId: row.visit_id,
    dataEpoch: row.data_epoch,
    entryId: row.entry_id,
    entrySeq: row.entry_seq,
    sessionId: row.session_id,
    lowerRevision: row.lower_revision,
    upperRevision: row.upper_revision,
    queueState: row.queue_state,
    sealed: row.sealed_at !== null,
    sealedAt: row.sealed_at,
    closedAt: row.closed_at,
    intakeExpiresAt: row.intake_expires_at,
    executionExpiresAt: row.execution_expires_at,
    candidateDigest: row.candidate_digest,
    candidateCount: row.candidate_count,
    candidateChunkCount: row.candidate_chunk_count,
    receivedChunkCount: row.k_received_chunks,
  };
}

export class CodeAttentionVisitsService {
  constructor(
    private readonly db: DbContext,
    private readonly deps: AttentionVisitsDeps
  ) {}

  private get secret(): string {
    return resolveProtocolSigningSecret(this.db);
  }

  private async loadVisit(
    tx: DbTx, ownerId: string, visitId: string, options: { lock?: boolean } = {}
  ): Promise<VisitRow> {
    const [row] = await tx.query<VisitRow>(
      `SELECT visit_id::text AS visit_id, owner_user_id::text AS owner_user_id, sid,
          permission_generation::text AS permission_generation, data_epoch::text AS data_epoch,
          entry_id::text AS entry_id, entry_seq::text AS entry_seq, session_id::text AS session_id,
          lower_revision::text AS lower_revision, upper_revision::text AS upper_revision,
          has_lower_watermark, queue_state,
          ${isoTextSql('intake_expires_at')} AS intake_expires_at,
          ${isoTextSql('execution_expires_at')} AS execution_expires_at,
          ${isoTextSql('sealed_at')} AS sealed_at, ${isoTextSql('closed_at')} AS closed_at,
          candidate_digest, candidate_count, candidate_chunk_count, k_received_chunks,
          scan_done, scan_cursor_bucket, ${isoTextSqlUs('scan_cursor_occurred_at')} AS scan_cursor_occurred_at,
          scan_cursor_id::text AS scan_cursor_id, scanned_count::text AS scanned_count,
          selected_ids, ${isoTextSql('created_at')} AS created_at
       FROM code_attention_visits WHERE visit_id = $1 AND owner_user_id = $2
       ${options.lock ? 'FOR UPDATE' : ''}`,
      [visitId, ownerId]
    );
    if (!row) throw visitNotFound();
    return row;
  }

  private async assertCurrentContext(
    tx: DbTx, actor: AttentionProtocolActor, visit: VisitRow
  ): Promise<void> {
    if (actor.role !== 'owner') throw visitNotFound();
    if (visit.sid !== actor.sid) throw contextStale();
    const ctx = await readCurrentProtocolContext(tx, actor);
    if (ctx.dataEpoch !== visit.data_epoch || ctx.permissionGeneration !== visit.permission_generation) {
      throw contextStale();
    }
  }

  private async hasNewerEntryVisit(
    tx: DbTx, ownerId: string, entryId: string, entrySeq: string, excludeVisitId?: string
  ): Promise<boolean> {
    const [row] = await tx.query<{ present: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM code_attention_visits
          WHERE owner_user_id = $1 AND entry_id = $2 AND entry_seq > $3::bigint
            AND ($4::uuid IS NULL OR visit_id <> $4::uuid)
       ) AS present`,
      [ownerId, entryId, entrySeq, excludeVisitId ?? null]
    );
    return Boolean(row?.present);
  }

  private async cleanupResourcesTx(tx: DbTx, visitId: string) {
    const items = await tx.query<{ n: number }>(
      'DELETE FROM code_attention_visit_k_items WHERE visit_id = $1 RETURNING 1 AS n', [visitId]
    );
    const chunks = await tx.query<{ n: number }>(
      'DELETE FROM code_attention_visit_k_chunks WHERE visit_id = $1 RETURNING 1 AS n', [visitId]
    );
    const refs = await tx.query<{ n: number }>(
      'DELETE FROM code_attention_visit_history_refs WHERE visit_id = $1 RETURNING 1 AS n', [visitId]
    );
    const candidates = await tx.query<{ n: number }>(
      'DELETE FROM code_attention_visit_candidates WHERE visit_id = $1 RETURNING 1 AS n', [visitId]
    );
    return {
      kItems: items.length, kChunks: chunks.length,
      historyRefs: refs.length, candidates: candidates.length,
    };
  }

  /** 到期/关闭/换代的实际事务退出后回收临时资源；已确认批回执保留在原批行。 */
  async cleanupVisitIfStaleTx(tx: DbTx, visit: VisitRow, currentEpoch: string) {
    const expired = Date.parse(visit.execution_expires_at) <= Date.now();
    const epochChanged = visit.data_epoch !== currentEpoch;
    if (visit.queue_state === 'closed' || (visit.closed_at !== null && visit.queue_state !== 'expired')) {
      return;
    }
    if (visit.queue_state === 'expired') {
      await this.cleanupResourcesTx(tx, visit.visit_id);
      return;
    }
    if (expired || epochChanged) {
      await tx.query(
        `UPDATE code_attention_visit_batches
            SET state = 'expired', commit_token_hash = NULL, updated_at = NOW()
          WHERE visit_id = $1 AND state IN ('pending','accepted','executing')`,
        [visit.visit_id]
      );
      await tx.query(
        `UPDATE code_attention_visits
            SET queue_state = 'expired', closed_at = COALESCE(closed_at, NOW()), updated_at = NOW()
          WHERE visit_id = $1`,
        [visit.visit_id]
      );
      await this.cleanupResourcesTx(tx, visit.visit_id);
    }
  }

  /** 能力窗口：分别声明手动/自动能力，签发 intake 与一组新的签名水位。 */
  async capability(actor: AttentionProtocolActor) {
    return this.db.withTransaction(async (tx) => {
      const wm = await issueAttentionWatermarkTx(tx, this.secret, actor);
      const intake = await issueAttentionIntakeTx(tx, this.secret, actor);
      return {
        manualRead: true,
        automaticRead: true,
        dataEpoch: wm.dataEpoch,
        permissionGeneration: wm.permissionGeneration,
        intake: intake.intake,
        intakeExpiresAt: intake.intakeExpiresAt,
        watermark: wm.watermark,
        watermarkSignature: wm.watermarkSignature,
        watermarkSnapshotAt: wm.watermarkSnapshotAt,
        watermarkValidUntil: wm.watermarkValidUntil,
      };
    });
  }

  private async verifyIntakeForCreate(
    tx: DbTx, actor: AttentionProtocolActor, input: VisitCreateInput
  ): Promise<{ dataEpoch: string; permissionGeneration: string; intakeExpiresAt: string }> {
    const ctx = await readCurrentProtocolContext(tx, actor);
    if (input.dataEpoch !== ctx.dataEpoch) throw contextStale();
    const ok = verifyAttentionIntake(this.secret, {
      subjectId: actor.subjectId, sid: actor.sid,
      permissionGeneration: ctx.permissionGeneration, dataEpoch: ctx.dataEpoch,
    }, input.intake);
    if (!ok) throw intakeInvalid();
    return {
      dataEpoch: ctx.dataEpoch, permissionGeneration: ctx.permissionGeneration,
      intakeExpiresAt: decodeIntakeExpiry(input.intake),
    };
  }

  private verifyLowerWatermark(
    actor: AttentionProtocolActor,
    ctx: { dataEpoch: string; permissionGeneration: string },
    input: VisitCreateInput
  ): { lower: string; hasLower: boolean } {
    const provided = [
      input.lowerWatermark, input.watermarkSignature, input.watermarkSnapshotAt, input.watermarkValidUntil,
    ];
    const presentCount = provided.filter((value) => value !== undefined && value !== '').length;
    if (presentCount === 0) return { lower: '0', hasLower: false };
    if (presentCount !== 4) {
      throw visitError(422, ATTENTION_VISIT_ERRORS.WATERMARK_INVALID,
        'Lower watermark evidence must be complete', '点击前水位证据不完整，请刷新后重试');
    }
    const expected = {
      service: ATTENTION_WATERMARK_SERVICE, subjectId: actor.subjectId, sid: actor.sid,
      permissionGeneration: ctx.permissionGeneration, dataEpoch: ctx.dataEpoch,
      watermark: input.lowerWatermark!, snapshotAt: input.watermarkSnapshotAt!,
      validUntil: input.watermarkValidUntil!,
    };
    const proof = {
      watermark: input.lowerWatermark!,
      watermarkSignature: input.watermarkSignature!,
      watermarkSnapshotAt: input.watermarkSnapshotAt!,
      watermarkValidUntil: input.watermarkValidUntil!,
    };
    if (!verifyAttentionWatermark(this.secret, expected, proof, Date.now())) {
      throw visitError(422, ATTENTION_VISIT_ERRORS.WATERMARK_INVALID,
        'Lower watermark signature is invalid', '点击前水位凭证无效，请刷新后重试');
    }
    return { lower: input.lowerWatermark!, hasLower: true };
  }

  async create(actor: AttentionProtocolActor, input: VisitCreateInput) {
    const prepared = await this.db.withTransaction(async (tx) => {
      const verified = await this.verifyIntakeForCreate(tx, actor, input);
      const lower = this.verifyLowerWatermark(actor, verified, input);

      const [existing] = await tx.query<VisitRow>(
        `SELECT visit_id::text AS visit_id, owner_user_id::text AS owner_user_id, sid,
            permission_generation::text AS permission_generation, data_epoch::text AS data_epoch,
            entry_id::text AS entry_id, entry_seq::text AS entry_seq, session_id::text AS session_id,
            lower_revision::text AS lower_revision, upper_revision::text AS upper_revision,
            has_lower_watermark, queue_state,
            ${isoTextSql('intake_expires_at')} AS intake_expires_at,
            ${isoTextSql('execution_expires_at')} AS execution_expires_at,
            ${isoTextSql('sealed_at')} AS sealed_at, ${isoTextSql('closed_at')} AS closed_at,
            candidate_digest, candidate_count, candidate_chunk_count, k_received_chunks,
            scan_done, scan_cursor_bucket, ${isoTextSqlUs('scan_cursor_occurred_at')} AS scan_cursor_occurred_at,
            scan_cursor_id::text AS scan_cursor_id, scanned_count::text AS scanned_count,
            selected_ids, ${isoTextSql('created_at')} AS created_at
         FROM code_attention_visits
        WHERE owner_user_id = $1 AND entry_id = $2 AND entry_seq = $3::bigint FOR UPDATE`,
        [actor.subjectId, input.entryId, input.entrySeq]
      );
      if (existing) {
        if (existing.session_id !== input.sessionId || existing.data_epoch !== verified.dataEpoch) {
          throw visitError(409, ATTENTION_VISIT_ERRORS.CONTEXT_STALE,
            'Visit replay context mismatch', '同一导航流的访问参数不一致，请返回列表');
        }
        return { kind: 'replay' as const, row: existing };
      }
      if (await this.hasNewerEntryVisit(tx, actor.subjectId, input.entryId, input.entrySeq)) {
        throw visitSuperseded();
      }

      const [session] = await tx.query<{ id: string }>(
        `SELECT s.id::text AS id FROM code_sessions s
          JOIN authorized_projects p ON p.id = s.project_id
         WHERE s.id = $1 AND s.archived_at IS NULL`, [input.sessionId]
      );
      if (!session) {
        throw visitError(404, 'NOT_FOUND', 'Attention session not found', '未找到该会话或无权打开');
      }

      if (input.selectedIds.length) {
        const selected = await tx.query<{ id: string }>(
          `SELECT e.id::text AS id FROM code_attention_events e
            JOIN code_sessions s ON s.id = e.code_session_id
            JOIN authorized_projects p ON p.id = s.project_id
           WHERE e.owner_user_id = $1 AND e.code_session_id = $2
             AND e.id = ANY($3::uuid[]) AND e.settled_at IS NULL AND e.read_at IS NULL
             AND s.archived_at IS NULL
             AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)`,
          [actor.subjectId, input.sessionId, input.selectedIds]
        );
        if (selected.length !== new Set(input.selectedIds).size) throw selectionInvalid();
      }

      const [rev] = await tx.query<{ upper_revision: string }>(
        `SELECT ${OWNER_STATE_REVISION_SQL()} AS upper_revision`, [actor.subjectId]
      );
      const upper = rev?.upper_revision ?? '0';
      const [expiry] = await tx.query<{ execution_expires_at: string }>(
        `SELECT to_char((clock_timestamp() + INTERVAL '${ATTENTION_VISIT_EXECUTION_TTL_SECONDS} seconds')
            AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS execution_expires_at`
      );
      const [row] = await tx.query<VisitRow>(
        `INSERT INTO code_attention_visits
          (owner_user_id, sid, permission_generation, data_epoch, entry_id, entry_seq, session_id,
           lower_revision, upper_revision, has_lower_watermark, queue_state, intake_expires_at,
           execution_expires_at, candidate_digest, candidate_count, candidate_chunk_count,
           selected_ids, scan_done)
         VALUES ($1, $2, $3::bigint, $4::uuid, $5, $6::bigint, $7, $8::bigint, $9::bigint, $10,
           'scanning', $11::timestamptz, $12::timestamptz, $13, $14, $15, $16::jsonb, FALSE)
         RETURNING visit_id::text AS visit_id, owner_user_id::text AS owner_user_id, sid,
           permission_generation::text AS permission_generation, data_epoch::text AS data_epoch,
           entry_id::text AS entry_id, entry_seq::text AS entry_seq, session_id::text AS session_id,
           lower_revision::text AS lower_revision, upper_revision::text AS upper_revision,
           has_lower_watermark, queue_state,
           ${isoTextSql('intake_expires_at')} AS intake_expires_at,
           ${isoTextSql('execution_expires_at')} AS execution_expires_at,
           ${isoTextSql('sealed_at')} AS sealed_at, ${isoTextSql('closed_at')} AS closed_at,
           candidate_digest, candidate_count, candidate_chunk_count, k_received_chunks,
           scan_done, scan_cursor_bucket, ${isoTextSqlUs('scan_cursor_occurred_at')} AS scan_cursor_occurred_at,
           scan_cursor_id::text AS scan_cursor_id, scanned_count::text AS scanned_count,
           selected_ids, ${isoTextSql('created_at')} AS created_at`,
        [actor.subjectId, actor.sid, verified.permissionGeneration, verified.dataEpoch,
          input.entryId, input.entrySeq, input.sessionId, lower.lower, upper, lower.hasLower,
          verified.intakeExpiresAt, expiry!.execution_expires_at, input.candidateDigest,
          input.candidateCount, input.candidateChunkCount, JSON.stringify(input.selectedIds)]
      );
      // 新序号开始后，旧流的未登记批次关闭并释放临时引用；已受理待收敛的原批保留。
      const older = await tx.query<{ visit_id: string }>(
        `SELECT v.visit_id::text AS visit_id FROM code_attention_visits v
          WHERE v.owner_user_id = $1 AND v.entry_id = $2 AND v.entry_seq < $3::bigint
            AND v.queue_state NOT IN ('closed','expired')
            AND NOT EXISTS (SELECT 1 FROM code_attention_visit_batches b
              WHERE b.visit_id = v.visit_id AND b.state IN ('accepted','executing','committed'))`,
        [actor.subjectId, input.entryId, input.entrySeq]
      );
      for (const old of older) {
        await tx.query(
          `UPDATE code_attention_visits SET queue_state = 'closed', closed_at = NOW(), updated_at = NOW()
            WHERE visit_id = $1`, [old.visit_id]
        );
        await this.cleanupResourcesTx(tx, old.visit_id);
      }
      return { kind: 'created' as const, row: row! };
    });

    if (prepared.kind === 'replay') return visitDto(prepared.row);
    await this.ensureScanComplete(prepared.row.visit_id);
    const after = await this.db.withTransaction(async (tx) => {
      const visit = await this.loadVisit(tx, actor.subjectId, prepared.row.visit_id);
      if (visit.candidate_count === 0 && visit.candidate_chunk_count === 0) {
        await this.maybeSealVisitTx(tx, visit);
      }
      return this.loadVisit(tx, actor.subjectId, prepared.row.visit_id);
    });
    return visitDto(after);
  }

  /** 分步扫描目标会话的未结清来源；每一步单独短事务并最多读取 512 个实际位置。 */
  private async scanStep(visitId: string, ownerId: string): Promise<{ done: boolean }> {
    return this.db.withTransaction(async (tx) => {
      const visit = await this.loadVisit(tx, ownerId, visitId, { lock: true });
      if (visit.scan_done || visit.closed_at !== null || visit.queue_state === 'closed' ||
          visit.queue_state === 'expired') {
        return { done: true };
      }
      const selectedIds = Array.isArray(visit.selected_ids)
        ? (visit.selected_ids as string[]).map((id) => String(id).toLowerCase())
        : [];
      const [nowRow] = await tx.query<{ now_text: string }>(
        `SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now_text`
      );
      const rows = await tx.query<EventFactRow>(
        `SELECT e.id::text AS id, e.kind, e.source_id::text AS source_id,
            e.code_session_id::text AS code_session_id,
            to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
            CASE WHEN e.read_at IS NULL THEN NULL ELSE to_char(e.read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS read_at,
            CASE WHEN e.ignored_at IS NULL THEN NULL ELSE to_char(e.ignored_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS ignored_at,
            CASE WHEN e.settled_at IS NULL THEN NULL ELSE to_char(e.settled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS settled_at,
            e.born_revision::text AS born_revision, e.eligibility_from_revision::text AS eligibility_from_revision,
            e.eligibility_changed_revision::text AS eligibility_changed_revision,
            CASE WHEN s.archived_at IS NULL THEN NULL ELSE to_char(s.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS archived_at,
            CASE WHEN s.attention_archived_through_at IS NULL THEN NULL ELSE to_char(s.attention_archived_through_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS archived_through_at,
            (p.id IS NOT NULL) AS project_present
         FROM code_attention_events e
         JOIN code_sessions s ON s.id = e.code_session_id
         LEFT JOIN authorized_projects p ON p.id = s.project_id
        WHERE e.owner_user_id = $1 AND e.code_session_id = $2 AND e.settled_at IS NULL
          AND (e.kind IN ('approval','question') OR e.occurred_at > $6::timestamptz - INTERVAL '168 hours')
          AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
          AND ((e.read_at IS NULL AND e.ignored_at IS NULL) OR e.id = ANY($7::uuid[]))
          AND ($8::boolean IS FALSE OR (
            CASE WHEN e.kind IN ('approval','question') THEN 0 ELSE 1 END > $3::int OR
            (CASE WHEN e.kind IN ('approval','question') THEN 0 ELSE 1 END = $3::int AND (
              e.occurred_at < $4::timestamptz OR (e.occurred_at = $4::timestamptz AND e.id < $5::uuid)
            ))
          ))
        ORDER BY CASE WHEN e.kind IN ('approval','question') THEN 0 ELSE 1 END ASC,
          e.occurred_at DESC, e.id DESC
        LIMIT ${ATTENTION_VISIT_SCAN_STEP}`,
        [ownerId, visit.session_id, visit.scan_cursor_bucket, visit.scan_cursor_occurred_at,
          visit.scan_cursor_id, nowRow!.now_text, selectedIds, visit.scan_cursor_id !== null]
      );
      if (rows.length === 0) {
        await tx.query(
          `UPDATE code_attention_visits SET scan_done = TRUE, queue_state = CASE
              WHEN queue_state = 'scanning' THEN 'queued' ELSE queue_state END, updated_at = NOW()
            WHERE visit_id = $1`, [visitId]
        );
        return { done: true };
      }
      const existing = await tx.query<{ source_event_id: string }>(
        'SELECT source_event_id::text AS source_event_id FROM code_attention_visit_candidates WHERE visit_id = $1 AND source_event_id = ANY($2::uuid[])',
        [visitId, rows.map((row) => row.id)]
      );
      const existingSet = new Set(existing.map((row) => row.source_event_id));
      const baseOrdinal = Number(visit.scanned_count);
      const selectedSet = new Set(selectedIds);
      const refs: Array<Record<string, unknown>> = [];
      const candidates: Array<Record<string, unknown>> = [];
      let ordinal = baseOrdinal;
      for (const row of rows) {
        if (existingSet.has(row.id)) continue;
        ordinal += 1;
        const allowedIgnored = selectedSet.has(row.id);
        const outcome = classifyVisitEligibility({
          born_revision: row.born_revision,
          eligibility_from_revision: row.eligibility_from_revision,
          eligibility_changed_revision: row.eligibility_changed_revision,
          read_at: row.read_at, ignored_at: row.ignored_at, allowedIgnored,
        }, visit.lower_revision, visit.upper_revision);
        refs.push({
          kind: row.kind, source_id: row.source_id, source_event_id: row.id,
          sort_at: row.occurred_at, sort_tie_id: row.id,
          group_options: { sessionId: visit.session_id, allowedIgnored },
          session_id: visit.session_id, permission_generation: visit.permission_generation,
          read_at: row.read_at, ignored_at: row.ignored_at,
          reference_revision: visit.upper_revision, born_revision: row.born_revision,
          eligibility_from_revision: row.eligibility_from_revision,
          eligibility_changed_revision: row.eligibility_changed_revision,
          allowed_ignored: allowedIgnored, ordinal,
        });
        candidates.push({
          ordinal, kind: row.kind, source_id: row.source_id, source_event_id: row.id,
          born_revision: row.born_revision, eligibility_from_revision: row.eligibility_from_revision,
          eligibility_changed_revision: row.eligibility_changed_revision,
          eligibility_outcome: outcome, allowed_ignored: allowedIgnored,
        });
      }
      if (refs.length) {
        await this.insertHistoryRefsTx(tx, visitId, refs);
        await this.insertCandidatesTx(tx, visitId, candidates);
      }
      const last = rows.at(-1)!;
      const lastBucket = PENDING_KINDS.includes(last.kind as typeof PENDING_KINDS[number]) ? 0 : 1;
      const done = rows.length < ATTENTION_VISIT_SCAN_STEP;
      await tx.query(
        `UPDATE code_attention_visits
            SET scan_cursor_bucket = $2, scan_cursor_occurred_at = $3::timestamptz,
                scan_cursor_id = $4::uuid, scanned_count = $5::bigint, scan_done = $6, updated_at = NOW()
          WHERE visit_id = $1`,
        [visitId, lastBucket, last.occurred_at, last.id, ordinal, done]
      );
      return { done };
    });
  }

  private async insertHistoryRefsTx(tx: DbTx, visitId: string, rows: Array<Record<string, unknown>>) {
    for (let offset = 0; offset < rows.length; offset += 128) {
      const chunk = rows.slice(offset, offset + 128);
      const values: unknown[] = [visitId];
      const tuples: string[] = [];
      for (const row of chunk) {
        const base = values.length;
        values.push(
          row.kind, row.source_id, row.source_event_id, row.sort_at, row.sort_tie_id,
          JSON.stringify(row.group_options), row.session_id, row.permission_generation,
          row.read_at, row.ignored_at, row.reference_revision, row.born_revision,
          row.eligibility_from_revision, row.eligibility_changed_revision, row.allowed_ignored
        );
        tuples.push(`($1::uuid, $${base + 1}, $${base + 2}, $${base + 3}::uuid, $${base + 4}::timestamptz,
          $${base + 5}::uuid, $${base + 6}::jsonb, $${base + 7}::uuid, $${base + 8}::bigint,
          $${base + 9}::timestamptz, $${base + 10}::timestamptz, $${base + 11}::bigint,
          $${base + 12}::bigint, $${base + 13}::bigint, $${base + 14}::bigint, $${base + 15}::boolean)`);
      }
      await tx.query(
        `INSERT INTO code_attention_visit_history_refs
          (visit_id, kind, source_id, source_event_id, sort_at, sort_tie_id, group_options,
           session_id, permission_generation, read_at, ignored_at, reference_revision,
           born_revision, eligibility_from_revision, eligibility_changed_revision, allowed_ignored)
         VALUES ${tuples.join(', ')}
         ON CONFLICT (visit_id, source_event_id) DO NOTHING`,
        values
      );
    }
  }

  private async insertCandidatesTx(tx: DbTx, visitId: string, rows: Array<Record<string, unknown>>) {
    for (let offset = 0; offset < rows.length; offset += 128) {
      const chunk = rows.slice(offset, offset + 128);
      const values: unknown[] = [visitId];
      const tuples: string[] = [];
      for (const row of chunk) {
        const base = values.length;
        values.push(
          row.ordinal, row.kind, row.source_id, row.source_event_id,
          row.born_revision, row.eligibility_from_revision, row.eligibility_changed_revision,
          row.eligibility_outcome, Boolean(row.from_k), Boolean(row.allowed_ignored)
        );
        tuples.push(`($1::uuid, $${base + 1}::int, $${base + 2}, $${base + 3}::uuid,
          $${base + 4}::uuid, $${base + 5}::bigint, $${base + 6}::bigint, $${base + 7}::bigint,
          $${base + 8}, $${base + 9}::boolean, $${base + 10}::boolean)`);
      }
      await tx.query(
        `INSERT INTO code_attention_visit_candidates
          (visit_id, ordinal, kind, source_id, source_event_id, born_revision,
           eligibility_from_revision, eligibility_changed_revision, eligibility_outcome,
           from_k, allowed_ignored)
         VALUES ${tuples.join(', ')}
         ON CONFLICT (visit_id, source_event_id) DO NOTHING`,
        values
      );
    }
  }

  private async ensureScanComplete(visitId: string): Promise<void> {
    const [owner] = await this.db.query<{ owner_user_id: string }>(
      'SELECT owner_user_id::text AS owner_user_id FROM code_attention_visits WHERE visit_id = $1',
      [visitId]
    );
    if (!owner) return;
    for (let step = 0; step < 2_000; step += 1) {
      const result = await this.scanStep(visitId, owner.owner_user_id);
      if (result.done) return;
    }
  }

  /** 校验并登记已显示 K 分块；同块重放幂等，乱序仍按首见位置去重，齐备后原子封存。 */
  async submitKChunks(actor: AttentionProtocolActor, input: VisitChunkInput) {
    const result = await this.db.withTransaction(async (tx) => {
      const visit = await this.loadVisit(tx, actor.subjectId, input.visitId, { lock: true });
      await this.assertCurrentContext(tx, actor, visit);
      if (await this.hasNewerEntryVisit(tx, actor.subjectId, visit.entry_id, visit.entry_seq, visit.visit_id)) {
        throw visitSuperseded();
      }
      if (visit.closed_at !== null || visit.queue_state === 'closed' || visit.queue_state === 'expired' ||
          Date.parse(visit.execution_expires_at) <= Date.now()) {
        throw visitClosed();
      }
      if (input.chunkNo > visit.candidate_chunk_count) throw kMismatch();
      const proof = verifyAttentionPageProof(this.secret, {
        subjectId: actor.subjectId, sid: actor.sid,
        permissionGeneration: visit.permission_generation, dataEpoch: visit.data_epoch,
      }, input.pageProof);
      if (!proof) throw pageProofInvalid();
      if (proof.pk !== 'list' && proof.pk !== 'group') throw pageProofInvalid();
      const sortedItems = [...input.items].sort((left, right) => left.ordinal - right.ordinal);
      for (let index = 0; index < sortedItems.length; index += 1) {
        if (sortedItems[index]!.ordinal !== input.ordinalStart + index) {
          throw selectionInvalid('K chunk ordinals must be contiguous from ordinalStart');
        }
      }
      if (sortedItems.length !== input.rowCount) throw selectionInvalid('K chunk rowCount mismatch');
      if (digestAttentionKItems(sortedItems) !== input.digest) throw kMismatch();
      // 逐项确认来自真实显示过的页面内容，且按显示顺序匹配页面凭证。
      let cursor = 0;
      for (const item of sortedItems) {
        const events = await this.loadEventFact(tx, actor.subjectId, visit.session_id, item.sourceEventId);
        if (!events || events.kind !== item.kind || (events.source_id ?? null) !== (item.sourceId ?? null)) {
          throw pageProofInvalid();
        }
        let found = -1;
        for (let index = cursor; index < proof.items.length; index += 1) {
          const entry = proof.items[index]!;
          if (entry[0] === item.kind && (entry[1] ?? null) === (item.sourceId ?? null) &&
              entry[2] === item.sourceEventId) {
            found = index;
            break;
          }
        }
        if (found < 0) throw pageProofInvalid();
        cursor = found + 1;
      }
      const [existingChunk] = await tx.query<{
        digest: string; row_count: number; ordinal_start: number;
      }>(
        `SELECT digest, row_count, ordinal_start FROM code_attention_visit_k_chunks
          WHERE visit_id = $1 AND chunk_no = $2`, [visit.visit_id, input.chunkNo]
      );
      if (existingChunk) {
        if (existingChunk.digest === input.digest && existingChunk.row_count === input.rowCount &&
            existingChunk.ordinal_start === input.ordinalStart) {
          return visitDto(await this.loadVisit(tx, actor.subjectId, visit.visit_id));
        }
        throw kMismatch();
      }
      if (visit.sealed_at !== null) {
        throw visitError(409, ATTENTION_VISIT_ERRORS.K_MISMATCH,
          'Attention visit already sealed', '本次打开清单已封存，不能追加显示项');
      }
      await tx.query(
        `INSERT INTO code_attention_visit_k_chunks
          (visit_id, chunk_no, page_proof, digest, row_count, ordinal_start)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [visit.visit_id, input.chunkNo, input.pageProof, input.digest, input.rowCount, input.ordinalStart]
      );
      for (const item of sortedItems) {
        await tx.query(
          `INSERT INTO code_attention_visit_k_items
            (visit_id, chunk_no, kind, source_id, source_event_id, ordinal)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (visit_id, source_event_id) DO UPDATE SET
             ordinal = LEAST(code_attention_visit_k_items.ordinal, EXCLUDED.ordinal),
             chunk_no = CASE WHEN EXCLUDED.ordinal < code_attention_visit_k_items.ordinal
               THEN EXCLUDED.chunk_no ELSE code_attention_visit_k_items.chunk_no END`,
          [visit.visit_id, input.chunkNo, item.kind, item.sourceId ?? null, item.sourceEventId, item.ordinal]
        );
      }
      // K 中在扫描预算外或稍后出现的已显示身份纳入固定集合。
      const selected = new Set(Array.isArray(visit.selected_ids) ? (visit.selected_ids as string[]) : []);
      const [maxRow] = await tx.query<{ max_ordinal: string }>(
        'SELECT COALESCE(MAX(ordinal), 0)::text AS max_ordinal FROM code_attention_visit_candidates WHERE visit_id = $1',
        [visit.visit_id]
      );
      let maxOrdinal = Number(maxRow?.max_ordinal ?? 0);
      for (const item of sortedItems) {
        const [hasCandidate] = await tx.query<{ present: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM code_attention_visit_candidates
             WHERE visit_id = $1 AND source_event_id = $2) AS present`,
          [visit.visit_id, item.sourceEventId]
        );
        if (hasCandidate?.present) continue;
        const fact = await this.loadEventFact(tx, actor.subjectId, visit.session_id, item.sourceEventId);
        if (!fact) throw pageProofInvalid();
        const allowedIgnored = selected.has(item.sourceEventId);
        const visible = fact.archived_at === null && fact.project_present &&
          (fact.archived_through_at === null || Date.parse(fact.occurred_at) > Date.parse(fact.archived_through_at));
        const outcome: AttentionVisitOutcome = !visible ? 'outside' : classifyVisitEligibility({
          born_revision: fact.born_revision,
          eligibility_from_revision: fact.eligibility_from_revision,
          eligibility_changed_revision: fact.eligibility_changed_revision,
          read_at: fact.read_at, ignored_at: fact.ignored_at, allowedIgnored,
        }, visit.lower_revision, visit.upper_revision);
        maxOrdinal += 1;
        await tx.query(
          `INSERT INTO code_attention_visit_candidates
            (visit_id, ordinal, kind, source_id, source_event_id, born_revision,
             eligibility_from_revision, eligibility_changed_revision, eligibility_outcome,
             from_k, allowed_ignored)
           VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8::bigint, $9, TRUE, $10)`,
          [visit.visit_id, maxOrdinal, fact.kind, fact.source_id, fact.id,
            fact.born_revision, fact.eligibility_from_revision, fact.eligibility_changed_revision,
            outcome, allowedIgnored]
        );
      }
      const [counts] = await tx.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM code_attention_visit_k_chunks WHERE visit_id = $1',
        [visit.visit_id]
      );
      await tx.query(
        `UPDATE code_attention_visits SET k_received_chunks = $2, updated_at = NOW()
          WHERE visit_id = $1`, [visit.visit_id, counts!.count]
      );
      const refreshed = await this.loadVisit(tx, actor.subjectId, visit.visit_id);
      await this.maybeSealVisitTx(tx, refreshed);
      return visitDto(await this.loadVisit(tx, actor.subjectId, visit.visit_id));
    });
    return result;
  }

  private async loadEventFact(
    tx: DbTx, ownerId: string, sessionId: string, eventId: string
  ): Promise<EventFactRow | null> {
    const [row] = await tx.query<EventFactRow>(
      `SELECT e.id::text AS id, e.kind, e.source_id::text AS source_id,
          e.code_session_id::text AS code_session_id,
          to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
          CASE WHEN e.read_at IS NULL THEN NULL ELSE to_char(e.read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS read_at,
          CASE WHEN e.ignored_at IS NULL THEN NULL ELSE to_char(e.ignored_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS ignored_at,
          CASE WHEN e.settled_at IS NULL THEN NULL ELSE to_char(e.settled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS settled_at,
          e.born_revision::text AS born_revision, e.eligibility_from_revision::text AS eligibility_from_revision,
          e.eligibility_changed_revision::text AS eligibility_changed_revision,
          CASE WHEN s.archived_at IS NULL THEN NULL ELSE to_char(s.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS archived_at,
          CASE WHEN s.attention_archived_through_at IS NULL THEN NULL ELSE to_char(s.attention_archived_through_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS archived_through_at,
          (p.id IS NOT NULL) AS project_present
       FROM code_attention_events e
       JOIN code_sessions s ON s.id = e.code_session_id
       LEFT JOIN authorized_projects p ON p.id = s.project_id
      WHERE e.id = $1 AND e.owner_user_id = $2 AND e.code_session_id = $3`,
      [eventId, ownerId, sessionId]
    );
    return row ?? null;
  }

  private async maybeSealVisitTx(tx: DbTx, visit: VisitRow): Promise<void> {
    if (visit.sealed_at !== null) return;
    if (!visit.scan_done) return;
    const [chunkInfo] = await tx.query<{ count: number; min_no: number | null; max_no: number | null }>(
      `SELECT COUNT(*)::int AS count, MIN(chunk_no) AS min_no, MAX(chunk_no) AS max_no
         FROM code_attention_visit_k_chunks WHERE visit_id = $1`, [visit.visit_id]
    );
    if (Number(chunkInfo?.count ?? 0) !== visit.candidate_chunk_count) return;
    if (visit.candidate_chunk_count > 0 &&
        (Number(chunkInfo?.min_no) !== 1 || Number(chunkInfo?.max_no) !== visit.candidate_chunk_count)) {
      throw kMismatch();
    }
    const items = await tx.query<AttentionVisitKItem & Record<string, unknown>>(
      `SELECT kind, source_id::text AS "sourceId", source_event_id::text AS "sourceEventId", ordinal
         FROM code_attention_visit_k_items WHERE visit_id = $1 ORDER BY ordinal`, [visit.visit_id]
    );
    if (items.length !== visit.candidate_count) throw kMismatch();
    if (digestAttentionKItems(items) !== visit.candidate_digest) throw kMismatch();
    // 封存固定集合：所有候选按原顺序（待办先、近期后、K 补集末尾）每 100 条一批。
    await tx.query(
      `WITH ranked AS (
         SELECT ordinal, ((ROW_NUMBER() OVER (ORDER BY ordinal) - 1) / ${ATTENTION_VISIT_BATCH_SIZE})::int + 1 AS batch_no
           FROM code_attention_visit_candidates WHERE visit_id = $1
       )
       UPDATE code_attention_visit_candidates c SET batch_no = ranked.batch_no
         FROM ranked WHERE c.visit_id = $1 AND c.ordinal = ranked.ordinal`,
      [visit.visit_id]
    );
    await tx.query(
      `UPDATE code_attention_visits
          SET sealed_at = NOW(), queue_state = 'sealed', k_received_chunks = $2,
              execution_expires_at = GREATEST(execution_expires_at,
                clock_timestamp() + INTERVAL '${ATTENTION_VISIT_EXECUTION_TTL_SECONDS} seconds'),
              updated_at = NOW()
        WHERE visit_id = $1`,
      [visit.visit_id, Number(chunkInfo?.count ?? 0)]
    );
  }

  async acceptBatch(actor: AttentionProtocolActor, input: VisitBatchAcceptInput) {
    if (!input.pageConfirmed) throw selectionInvalid('Page confirmation is required to accept a batch');
    const accepted = await this.db.withTransaction(async (tx) => {
      const visit = await this.loadVisit(tx, actor.subjectId, input.visitId, { lock: true });
      await this.assertCurrentContext(tx, actor, visit);
      if (await this.hasNewerEntryVisit(tx, actor.subjectId, visit.entry_id, visit.entry_seq, visit.visit_id)) {
        throw visitSuperseded();
      }
      if (visit.closed_at !== null || visit.queue_state === 'closed' || visit.queue_state === 'expired') {
        throw visitClosed();
      }
      if (Date.parse(visit.execution_expires_at) <= Date.now()) {
        // 在独立提交的清理结果落地后，再由外层返回关闭错误；不在回滚事务里假装清理。
        await this.cleanupVisitIfStaleTx(tx, visit, visit.data_epoch);
        return { expired: true as const };
      }
      if (visit.sealed_at === null) throw notSealed();
      const [range] = await tx.query<{ max_batch: number }>(
        'SELECT COALESCE(MAX(batch_no), 0)::int AS max_batch FROM code_attention_visit_candidates WHERE visit_id = $1',
        [visit.visit_id]
      );
      if (input.batchNo < 1 || input.batchNo > Number(range?.max_batch ?? 0)) throw batchConflict();
      const active = await tx.query<{ batch_no: number; state: string }>(
        `SELECT batch_no, state FROM code_attention_visit_batches
          WHERE visit_id = $1 AND state IN ('accepted','executing')`, [visit.visit_id]
      );
      if (active.length) throw batchConflict();
      const [committedLower] = await tx.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM code_attention_visit_batches
          WHERE visit_id = $1 AND state = 'committed' AND batch_no < $2`, [visit.visit_id, input.batchNo]
      );
      if (Number(committedLower?.count ?? 0) !== input.batchNo - 1) throw batchConflict();
      const [existing] = await tx.query<{ state: string }>(
        'SELECT state FROM code_attention_visit_batches WHERE visit_id = $1 AND batch_no = $2',
        [visit.visit_id, input.batchNo]
      );
      if (existing) throw batchConflict();
      const permit = randomBytes(32).toString('base64url');
      const hash = sha256Hex(permit);
      const [row] = await tx.query<{ expires_at: string }>(
        `INSERT INTO code_attention_visit_batches
          (visit_id, batch_no, state, commit_token_hash, permit_expires_at, accepted_at, updated_at)
         VALUES ($1, $2, 'accepted', $3,
           clock_timestamp() + INTERVAL '${VISIT_PERMIT_TTL_SECONDS} seconds', NOW(), NOW())
         RETURNING to_char(permit_expires_at AT TIME ZONE 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at`,
        [visit.visit_id, input.batchNo, hash]
      );
      await tx.query(
        `UPDATE code_attention_visits SET queue_state = 'executing',
           execution_expires_at = GREATEST(execution_expires_at,
             clock_timestamp() + INTERVAL '${ATTENTION_VISIT_EXECUTION_TTL_SECONDS} seconds'),
           updated_at = NOW()
         WHERE visit_id = $1`, [visit.visit_id]
      );
      // 接纳只登记许可，不修改任何来源读态、版本、派生或实时信号。
      return {
        visitId: visit.visit_id, batchNo: input.batchNo, commitPermit: permit,
        expiresAt: row!.expires_at, visitQueueState: 'executing',
      };
    });
    if ('expired' in accepted) throw visitClosed();
    return accepted;
  }

  async commitRead(actor: AttentionProtocolActor, input: VisitReadInput) {
    const outcome = await this.db.withTransaction(async (tx) => {
      const visit = await this.loadVisit(tx, actor.subjectId, input.visitId, { lock: true });
      await this.assertCurrentContext(tx, actor, visit);
      const [batch] = await tx.query<{
        state: string; commit_token_hash: string | null; permit_expires_at: string | null;
        result_revision: string | null; result_summary: unknown;
      }>(
        `SELECT state, commit_token_hash, ${isoTextSql('permit_expires_at')} AS permit_expires_at,
            result_revision::text AS result_revision, result_summary
           FROM code_attention_visit_batches
          WHERE visit_id = $1 AND batch_no = $2 FOR UPDATE`,
        [visit.visit_id, input.batchNo]
      );
      if (!batch) throw permitInvalid();
      const hash = sha256Hex(input.commitPermit);
      if (batch.state === 'committed' && batch.commit_token_hash === hash) {
        return { kind: 'replay' as const, summary: asJsonObject(batch.result_summary) };
      }
      if (batch.state !== 'accepted') throw permitInvalid();
      if (batch.commit_token_hash !== hash) throw permitInvalid();
      if (visit.closed_at !== null || visit.queue_state === 'closed' || visit.queue_state === 'expired') {
        throw visitClosed();
      }
      if (Date.parse(visit.execution_expires_at) <= Date.now()) {
        await this.cleanupVisitIfStaleTx(tx, visit, visit.data_epoch);
        return { kind: 'expired' as const };
      }
      if (!batch.permit_expires_at || Date.parse(batch.permit_expires_at) <= Date.now()) {
        await tx.query(
          `UPDATE code_attention_visit_batches SET state = 'expired', updated_at = NOW()
            WHERE visit_id = $1 AND batch_no = $2 AND state = 'accepted'`,
          [visit.visit_id, input.batchNo]
        );
        return { kind: 'expired' as const };
      }
      const candidates = await tx.query<{
        ordinal: number; kind: string; source_id: string | null; source_event_id: string;
        eligibility_outcome: AttentionVisitOutcome; allowed_ignored: boolean;
      }>(
        `SELECT ordinal, kind, source_id::text AS source_id, source_event_id::text AS source_event_id,
            eligibility_outcome, allowed_ignored
           FROM code_attention_visit_candidates
          WHERE visit_id = $1 AND batch_no = $2 ORDER BY ordinal`,
        [visit.visit_id, input.batchNo]
      );
      const writableRows = await tx.query<{ id: string; writable: boolean }>(
        `SELECT e.id::text AS id,
            (e.settled_at IS NULL AND e.read_at IS NULL AND s.archived_at IS NULL
             AND p.id IS NOT NULL
             AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
             AND (e.ignored_at IS NULL OR c.allowed_ignored)
             AND CASE e.kind
               WHEN 'approval' THEN COALESCE(a.status = 'pending', FALSE)
                 AND s.status NOT IN ('aborted','interrupted_offline','failed')
               WHEN 'question' THEN COALESCE(q.status = 'pending', FALSE)
                 AND s.status NOT IN ('aborted','interrupted_offline','failed')
               ELSE e.occurred_at > NOW() - INTERVAL '168 hours'
             END) AS writable
           FROM code_attention_visit_candidates c
           JOIN code_attention_events e ON e.id = c.source_event_id AND e.owner_user_id = $2
           JOIN code_sessions s ON s.id = e.code_session_id
           LEFT JOIN authorized_projects p ON p.id = s.project_id
           LEFT JOIN code_approvals a ON e.kind = 'approval' AND a.id = e.source_id AND a.code_session_id = s.id
           LEFT JOIN code_questions q ON e.kind = 'question' AND q.id = e.source_id AND q.code_session_id = s.id
          WHERE c.visit_id = $1 AND c.batch_no = $3`,
        [visit.visit_id, actor.subjectId, input.batchNo]
      );
      const writable = new Map(writableRows.map((row) => [row.id, Boolean(row.writable)]));
      const eligibleIds = candidates
        .filter((c) => c.eligibility_outcome === 'eligible' && writable.get(c.source_event_id))
        .map((c) => c.source_event_id);
      const changedRows = eligibleIds.length
        ? await tx.query<{ id: string }>(
            `UPDATE code_attention_events SET read_at = NOW()
              WHERE id = ANY($1::uuid[]) AND owner_user_id = $2 AND read_at IS NULL
                AND settled_at IS NULL
                AND (ignored_at IS NULL OR id = ANY($3::uuid[]))
              RETURNING id::text AS id`,
            [eligibleIds, actor.subjectId,
              candidates.filter((c) => c.allowed_ignored).map((c) => c.source_event_id)]
          )
        : [];
      const changedIds = changedRows.map((row) => row.id).sort();
      const committed = await this.deps.commitReads(tx, actor.subjectId, changedIds);
      const perItemResult = candidates.map((c) => ({
        sourceEventId: c.source_event_id, kind: c.kind, sourceId: c.source_id,
        outcome: c.eligibility_outcome, changed: changedIds.includes(c.source_event_id),
      }));
      const summary = {
        visitId: visit.visit_id, batchNo: input.batchNo,
        revision: committed.revision, changedIds, counts: committed.counts,
        perItemResult, dataEpoch: committed.dataEpoch,
      };
      await tx.query(
        `UPDATE code_attention_visit_batches
            SET state = 'committed', result_revision = $3::bigint, result_summary = $4::jsonb,
                committed_at = NOW(), updated_at = NOW()
          WHERE visit_id = $1 AND batch_no = $2`,
        [visit.visit_id, input.batchNo, committed.revision, JSON.stringify(summary)]
      );
      const [maxBatch] = await tx.query<{ max_batch: number }>(
        'SELECT COALESCE(MAX(batch_no), 0)::int AS max_batch FROM code_attention_visit_candidates WHERE visit_id = $1',
        [visit.visit_id]
      );
      const complete = input.batchNo >= Number(maxBatch?.max_batch ?? 0);
      await tx.query(
        `UPDATE code_attention_visits SET queue_state = $2,
           execution_expires_at = GREATEST(execution_expires_at,
             clock_timestamp() + INTERVAL '${ATTENTION_VISIT_EXECUTION_TTL_SECONDS} seconds'),
           updated_at = NOW()
         WHERE visit_id = $1`,
        [visit.visit_id, complete ? 'completed' : 'queued']
      );
      return { kind: 'committed' as const, summary, change: committed.change };
    });
    if (outcome.kind === 'expired') throw visitClosed();
    if (outcome.kind === 'committed') this.deps.publishChange(outcome.change);
    return outcome.summary;
  }

  async status(actor: AttentionProtocolActor, input: VisitStatusInput) {
    const visitId = input.visitId;
    // 若扫描未完成（异常中断后查询），先按有界步推进，不占长连接。
    const [scan] = await this.db.query<{ scan_done: boolean; owner_user_id: string }>(
      `SELECT scan_done, owner_user_id::text AS owner_user_id FROM code_attention_visits
        WHERE visit_id = $1 AND owner_user_id = $2`, [visitId, actor.subjectId]
    );
    if (!scan) throw visitNotFound();
    if (!scan.scan_done) await this.ensureScanComplete(visitId);
    return this.db.withTransaction(async (tx) => {
      const visit = await this.loadVisit(tx, actor.subjectId, visitId, { lock: true });
      if (input.entrySeq && input.entrySeq !== visit.entry_seq) throw visitSuperseded();
      const ctx = await readCurrentProtocolContext(tx, actor);
      if (visit.data_epoch !== ctx.dataEpoch) {
        await this.cleanupVisitIfStaleTx(tx, visit, ctx.dataEpoch);
      } else {
        await this.cleanupVisitIfStaleTx(tx, visit, visit.data_epoch);
      }
      const current = await this.loadVisit(tx, actor.subjectId, visitId);
      const batches = await tx.query<{
        batch_no: number; state: string; result_revision: string | null;
        result_summary: unknown; permit_expires_at: string | null;
      }>(
        `SELECT batch_no, state, result_revision::text AS result_revision, result_summary,
            ${isoTextSql('permit_expires_at')} AS permit_expires_at
           FROM code_attention_visit_batches WHERE visit_id = $1 ORDER BY batch_no`, [visitId]
      );
      const [range] = await tx.query<{ max_batch: number }>(
        'SELECT COALESCE(MAX(batch_no), 0)::int AS max_batch FROM code_attention_visit_candidates WHERE visit_id = $1',
        [visitId]
      );
      return {
        ...visitDto(current),
        totalBatches: Number(range?.max_batch ?? 0),
        batches: batches.map((batch) => ({
          batchNo: batch.batch_no, state: batch.state,
          resultRevision: batch.result_revision,
          ...(input.batchNo !== undefined && input.batchNo === batch.batch_no && batch.result_summary
            ? { resultSummary: asJsonObject(batch.result_summary) } : {}),
          permitExpiresAt: batch.permit_expires_at,
        })),
      };
    });
  }

  async close(actor: AttentionProtocolActor, input: VisitStatusInput) {
    return this.db.withTransaction(async (tx) => {
      const visit = await this.loadVisit(tx, actor.subjectId, input.visitId, { lock: true });
      if (input.entrySeq && input.entrySeq !== visit.entry_seq) throw visitSuperseded();
      if (visit.closed_at !== null) {
        const cleaned = await this.cleanupResourcesTx(tx, visit.visit_id);
        return {
          visitId: visit.visit_id, closedAt: visit.closed_at, queueState: visit.queue_state,
          cancelledBatches: 0, cleaned,
        };
      }
      const cancelled = await tx.query<{ batch_no: number }>(
        `UPDATE code_attention_visit_batches
            SET state = 'cancelled', permit_expires_at = NOW(), updated_at = NOW()
          WHERE visit_id = $1 AND state IN ('pending','accepted','executing')
          RETURNING batch_no`, [visit.visit_id]
      );
      const [row] = await tx.query<{ closed_at: string }>(
        `UPDATE code_attention_visits SET queue_state = 'closed', closed_at = NOW(), updated_at = NOW()
          WHERE visit_id = $1
          RETURNING to_char(closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS closed_at`,
        [visit.visit_id]
      );
      const cleaned = await this.cleanupResourcesTx(tx, visit.visit_id);
      return {
        visitId: visit.visit_id, closedAt: row!.closed_at, queueState: 'closed',
        cancelledBatches: cancelled.length, cleaned,
      };
    });
  }
}

function isoTextSql(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

function isoTextSqlUs(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}
