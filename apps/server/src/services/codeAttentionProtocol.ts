/**
 * M2 S19 收件箱协议底座服务（apps/server）
 * 职责：读取数据代/权限代、签发与验签签名水位、在实时帧入 socket 前复核当前代与权限；
 * 同时维护逐来源顺序证据与恢复控制记录读取，供 S19 手动标读与后续 S20/S21 共用。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  ATTENTION_WATERMARK_SERVICE,
  ATTENTION_WATERMARK_TTL_SECONDS,
  AttentionWatermarkSchema,
  type AttentionWatermarkDto,
  type AttentionWatermarkPayload,
  type CodeAttentionProtocolContext,
  type UserRole,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';

// S19 协议服务直接复用 @nbot/shared 公共导出桶的常量/类型/Schema 作为单一事实源，
// 服务端不再同值复制共享契约；仅保留服务端特有的签名前缀与时间戳校验。
export type { AttentionWatermarkDto, AttentionWatermarkPayload };
const WATERMARK_PREFIX = 'attn1';
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export interface AttentionProtocolActor {
  subjectId: string;
  sid: string;
  role: UserRole;
  tokenVersion: number;
}

export type AttentionProtocolContext = Pick<CodeAttentionProtocolContext, 'dataEpoch' | 'permissionGeneration'>;

export interface AttentionWatermarkBinding {
  service?: string;
  subjectId: string;
  sid: string;
  permissionGeneration: string;
  dataEpoch: string;
  watermark: string;
  snapshotAt: string;
  validUntil: string;
}

const signingSecrets = new WeakMap<DbContext, string>();

/** 由鉴权守卫/WS 入口在启动时登记当前数据库上下文的签名密钥。 */
export function registerProtocolSigningSecret(db: DbContext, secret: string): void {
  signingSecrets.set(db, secret);
}

/** 读取登记过的签名密钥；缺失时明确失败，禁止用空密钥或固定常量签名。 */
export function resolveProtocolSigningSecret(db: DbContext): string {
  const secret = signingSecrets.get(db);
  if (!secret) throw new Error('Attention protocol signing secret is not configured');
  return secret;
}

function signature(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(`${WATERMARK_PREFIX}:${payloadB64}`).digest('base64url');
}

/** 构造签名水位；导出以便测试构造错误服务/主体/权限/代等负例并验证验签。 */
export function signAttentionWatermark(secret: string, binding: AttentionWatermarkBinding): string {
  const payload: AttentionWatermarkPayload = {
    v: 1,
    svc: binding.service ?? ATTENTION_WATERMARK_SERVICE,
    sub: binding.subjectId,
    sid: binding.sid,
    pg: binding.permissionGeneration,
    ep: binding.dataEpoch,
    wm: binding.watermark,
    sat: binding.snapshotAt,
    vu: binding.validUntil,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${WATERMARK_PREFIX}.${payloadB64}.${signature(payloadB64, secret)}`;
}

export interface VerifyAttentionWatermarkInput {
  service?: string;
  subjectId: string;
  sid: string;
  permissionGeneration: string;
  dataEpoch: string;
  watermark: string;
  snapshotAt: string;
  validUntil: string;
}

function validTimestamp(value: string): number | null {
  if (!TIMESTAMP_RE.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 验签并核对绑定上下文、篡改、过期与错误服务/主体/sid/权限/代。
 * 返回 true 仅表示该证据本身可信且仍在有效期内；不代替 S20 的 L/U 归属判断。
 */
export function verifyAttentionWatermark(
  secret: string,
  expected: VerifyAttentionWatermarkInput,
  proof: Partial<AttentionWatermarkDto>,
  nowMs: number = Date.now()
): boolean {
  if (!proof || typeof proof !== 'object') return false;
  // 使用共享 Schema 校验字段形状与边界，避免服务端与客户端对水位格式理解分叉。
  const shape = AttentionWatermarkSchema.safeParse({
    watermark: proof.watermark,
    watermarkSignature: proof.watermarkSignature,
    watermarkSnapshotAt: proof.watermarkSnapshotAt,
    watermarkValidUntil: proof.watermarkValidUntil,
  });
  if (!shape.success) return false;
  const { watermark, watermarkSignature, watermarkSnapshotAt, watermarkValidUntil } = shape.data;
  if (watermark !== expected.watermark || watermarkSnapshotAt !== expected.snapshotAt || watermarkValidUntil !== expected.validUntil) {
    return false;
  }
  const snapshotMs = validTimestamp(watermarkSnapshotAt);
  const validUntilMs = validTimestamp(watermarkValidUntil);
  if (snapshotMs === null || validUntilMs === null || validUntilMs < snapshotMs || nowMs > validUntilMs) return false;
  const parts = watermarkSignature.split('.');
  if (parts.length !== 3 || parts[0] !== WATERMARK_PREFIX) return false;
  const [, payloadB64, sigB64] = parts as [string, string, string];
  if (!payloadB64 || !sigB64) return false;
  let parsed: AttentionWatermarkPayload;
  try {
    const rawBytes = Buffer.from(payloadB64, 'base64url');
    if (rawBytes.toString('base64url') !== payloadB64) return false;
    parsed = JSON.parse(rawBytes.toString('utf8')) as AttentionWatermarkPayload;
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) return false;
  const expectedSig = Buffer.from(signature(payloadB64, secret), 'base64url');
  const actualSig = Buffer.from(sigB64, 'base64url');
  if (actualSig.toString('base64url') !== sigB64 || expectedSig.length !== actualSig.length ||
      !timingSafeEqual(expectedSig, actualSig)) return false;
  const service = expected.service ?? ATTENTION_WATERMARK_SERVICE;
  return parsed.svc === service && parsed.sub === expected.subjectId && parsed.sid === expected.sid &&
    parsed.pg === expected.permissionGeneration && parsed.ep === expected.dataEpoch &&
    parsed.wm === watermark && parsed.sat === watermarkSnapshotAt && parsed.vu === watermarkValidUntil &&
    typeof parsed.svc === 'string' && typeof parsed.sub === 'string' && typeof parsed.sid === 'string' &&
    typeof parsed.pg === 'string' && typeof parsed.ep === 'string' && typeof parsed.wm === 'string' &&
    typeof parsed.sat === 'string' && typeof parsed.vu === 'string';
}

/**
 * 恢复进入维护并完成排空后、替换业务数据前持久推进数据代（独立提交事务）。
 * 成功或开始切换后回滚都保留新代；单独重启读取同一条记录保持同代；旧代检查点同事务清理。
 */
export async function advanceDataEpochForRestore(
  db: DbContext
): Promise<{ dataEpoch: string; generation: string }> {
  return db.withTransaction(async (tx) => {
    const [row] = await tx.query<{ data_epoch: string; generation: string }>(
      `UPDATE backup_restore_data_epoch
          SET data_epoch = gen_random_uuid(),
              generation = generation + 1,
              updated_at = NOW()
        WHERE singleton
        RETURNING data_epoch::text AS data_epoch, generation::text AS generation`
    );
    if (!row?.data_epoch || !row.generation) {
      throw new Error('backup_restore_data_epoch control record is missing');
    }
    const [present] = await tx.query<{ present: string | null }>(
      `SELECT to_regclass('public.code_attention_legacy_checkpoints')::text AS present`
    );
    if (present?.present) {
      await tx.query('DELETE FROM code_attention_legacy_checkpoints');
    }
    return { dataEpoch: row.data_epoch, generation: row.generation };
  });
}

/** 当前数据库上下文的数据代（重启保持同代，恢复换代由 S21 持久推进）。 */
export async function readDataEpoch(tx: DbTx | DbContext): Promise<string> {
  const [row] = await tx.query<{ data_epoch: string }>(
    'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
  );
  if (!row?.data_epoch) throw new Error('backup_restore_data_epoch control record is missing');
  return row.data_epoch;
}

/** 当前权限代基数（十进制 BIGINT 文本）；与用户 token_version 组合成单调权限代。 */
export async function readPermissionGenerationBase(tx: DbTx | DbContext): Promise<string> {
  const [row] = await tx.query<{ generation: string }>(
    'SELECT generation::text AS generation FROM code_attention_permission_state WHERE singleton'
  );
  if (!row?.generation) throw new Error('code_attention_permission_state control record is missing');
  return row.generation;
}

/** 权限变化时在同一事务内推进持久权限代（与账号收件箱版本互不替代）。 */
export async function advancePermissionGeneration(tx: DbTx): Promise<string> {
  const [row] = await tx.query<{ generation: string }>(
    `INSERT INTO code_attention_permission_state (singleton, generation)
     VALUES (TRUE, 2)
     ON CONFLICT (singleton) DO UPDATE SET generation = code_attention_permission_state.generation + 1,
       updated_at = NOW()
     RETURNING generation::text AS generation`
  );
  if (!row?.generation) throw new Error('Failed to advance attention permission generation');
  return row.generation;
}

/** 组合持久权限基数与用户 token_version，得到单调递增的十进制权限代。 */
export function computePermissionGeneration(base: string, tokenVersion: number): string {
  // 角色/停用/移除等用户变化由 token_version 单调计数体现；项目与会话权限由持久基数体现。
  return (BigInt(base) * 1_000_000n + BigInt(Math.max(0, Math.trunc(tokenVersion)))).toString();
}

export async function readPermissionGeneration(tx: DbTx | DbContext, tokenVersion: number): Promise<string> {
  return computePermissionGeneration(await readPermissionGenerationBase(tx), tokenVersion);
}

/** 读取当前协议上下文；用于鉴权握手、HTTP 水位出口与实时帧权限门。 */
export async function readProtocolContextForActor(
  tx: DbTx | DbContext,
  actor: Pick<AttentionProtocolActor, 'tokenVersion'>
): Promise<AttentionProtocolContext> {
  return {
    dataEpoch: await readDataEpoch(tx),
    permissionGeneration: await readPermissionGeneration(tx, actor.tokenVersion),
  };
}

type WatermarkClockRow = {
  revision: string;
  data_epoch: string;
  permission_generation: string;
  snapshot_at: string;
  valid_until: string;
} & Record<string, unknown>;

const WATERMARK_CLOCK_SQL = `WITH t AS (SELECT clock_timestamp() AS ts)
  SELECT COALESCE((SELECT revision::text FROM code_attention_owner_state WHERE owner_user_id = $1), '0') AS revision,
    (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS data_epoch,
    (SELECT generation::text FROM code_attention_permission_state WHERE singleton) AS permission_generation,
    to_char((SELECT ts FROM t) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS snapshot_at,
    to_char(((SELECT ts FROM t) + INTERVAL '${ATTENTION_WATERMARK_TTL_SECONDS} seconds') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_until`;

/** 在指定事务/连接内签发水位；HTTP 出口把 watermark 绑定到本次响应版本，保证同源。 */
export async function issueAttentionWatermarkTx(
  tx: DbTx | DbContext,
  secret: string,
  actor: AttentionProtocolActor,
  options: { watermark?: string } = {}
): Promise<AttentionWatermarkDto & AttentionProtocolContext> {
  const [row] = await tx.query<WatermarkClockRow>(WATERMARK_CLOCK_SQL, [actor.subjectId]);
  if (!row?.data_epoch || !row.permission_generation) {
    throw new Error('Attention protocol control records are missing');
  }
  const permissionGeneration = computePermissionGeneration(row.permission_generation, actor.tokenVersion);
  const watermark = options.watermark ?? row.revision;
  const watermarkSignature = signAttentionWatermark(secret, {
    subjectId: actor.subjectId,
    sid: actor.sid,
    permissionGeneration,
    dataEpoch: row.data_epoch,
    watermark,
    snapshotAt: row.snapshot_at,
    validUntil: row.valid_until,
  });
  return {
    watermark,
    watermarkSignature,
    watermarkSnapshotAt: row.snapshot_at,
    watermarkValidUntil: row.valid_until,
    dataEpoch: row.data_epoch,
    permissionGeneration,
  };
}

/** 鉴权握手（/auth/me）与心跳使用：一次读取当前版本、代与权限代并签发水位。 */
export async function issueAttentionWatermarkForActor(
  db: DbContext,
  actor: AttentionProtocolActor
): Promise<AttentionWatermarkDto & AttentionProtocolContext> {
  return issueAttentionWatermarkTx(db, resolveProtocolSigningSecret(db), actor);
}

export interface AttentionDeliveryGate extends AttentionProtocolContext {
  watermark: string;
  watermarkSignature: string;
  watermarkSnapshotAt: string;
  watermarkValidUntil: string;
  activeSessionIds: Set<string>;
  ownerTokenVersion: number;
}

/**
 * 实时帧入 socket 前的当前权威复核：主人账号 active、角色 owner、当前数据代/权限代、
 * 当前仍有效的登录 sid 与签名水位；任一不满足即不得向该连接送入相关帧。
 */
export async function loadAttentionDeliveryGate(
  db: DbContext,
  ownerId: string,
  signingSecret: string
): Promise<AttentionDeliveryGate | null> {
  const [row] = await db.query<WatermarkClockRow & {
    role: string; status: string; token_version: number;
  }>(
    `WITH t AS (SELECT clock_timestamp() AS ts)
     SELECT u.role, u.status, u.token_version,
       COALESCE((SELECT revision::text FROM code_attention_owner_state WHERE owner_user_id = u.id), '0') AS revision,
       (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS data_epoch,
       (SELECT generation::text FROM code_attention_permission_state WHERE singleton) AS permission_generation,
       to_char((SELECT ts FROM t) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS snapshot_at,
       to_char(((SELECT ts FROM t) + INTERVAL '${ATTENTION_WATERMARK_TTL_SECONDS} seconds') AT TIME ZONE 'UTC',
         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_until
     FROM users u WHERE u.id = $1 AND u.role = 'owner' AND u.status = 'active'`,
    [ownerId]
  );
  if (!row?.data_epoch || !row.permission_generation) return null;
  const sessions = await db.query<{ id: string }>(
    'SELECT id::text AS id FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL',
    [ownerId]
  );
  const permissionGeneration = computePermissionGeneration(row.permission_generation, row.token_version);
  // 这里只生成主绑定；每个连接按自己的 sid 重新签名，避免跨登录复用签名。
  const watermarkSignature = signAttentionWatermark(signingSecret, {
    subjectId: ownerId,
    sid: sessions[0]?.id ?? '',
    permissionGeneration,
    dataEpoch: row.data_epoch,
    watermark: row.revision,
    snapshotAt: row.snapshot_at,
    validUntil: row.valid_until,
  });
  return {
    dataEpoch: row.data_epoch,
    permissionGeneration,
    ownerTokenVersion: row.token_version,
    watermark: row.revision,
    watermarkSignature,
    watermarkSnapshotAt: row.snapshot_at,
    watermarkValidUntil: row.valid_until,
    activeSessionIds: new Set(sessions.map((session) => session.id)),
  };
}

/** 为某一连接 sid 签发同版本绑定水位（帧/心跳出口使用，绑定到该连接自己的登录）。 */
export function signConnectionWatermark(
  signingSecret: string,
  gate: Pick<AttentionDeliveryGate,
    'dataEpoch' | 'permissionGeneration' | 'watermark' | 'watermarkSnapshotAt' | 'watermarkValidUntil'>,
  ownerId: string,
  sid: string
): AttentionWatermarkDto {
  return {
    watermark: gate.watermark,
    watermarkSignature: signAttentionWatermark(signingSecret, {
      subjectId: ownerId,
      sid,
      permissionGeneration: gate.permissionGeneration,
      dataEpoch: gate.dataEpoch,
      watermark: gate.watermark,
      snapshotAt: gate.watermarkSnapshotAt,
      validUntil: gate.watermarkValidUntil,
    }),
    watermarkSnapshotAt: gate.watermarkSnapshotAt,
    watermarkValidUntil: gate.watermarkValidUntil,
  };
}

/** 逐来源顺序证据：新来源首次有效发布时同事务写入出生/资格起点与所属数据代。 */
export async function recordEventOrderEvidenceTx(
  tx: DbTx,
  eventIds: string[],
  revision: string,
  dataEpoch: string
): Promise<void> {
  if (!eventIds.length) return;
  await tx.query(
    `UPDATE code_attention_events
        SET data_epoch = $3::uuid,
            born_revision = COALESCE(born_revision, $2::bigint),
            eligibility_from_revision = COALESCE(eligibility_from_revision, $2::bigint),
            eligibility_changed_revision = $2::bigint
      WHERE id = ANY($1::uuid[])`,
    [eventIds, revision, dataEpoch]
  );
}

/** 默认可见资格变化：更新最近切换；重新进入默认可见范围时刷新当前资格起点。 */
export async function recordEligibilityChangeTx(
  tx: DbTx,
  eventIds: string[],
  revision: string,
  options: { visible: boolean }
): Promise<void> {
  if (!eventIds.length) return;
  await tx.query(
    `UPDATE code_attention_events
        SET eligibility_changed_revision = $2::bigint,
            eligibility_from_revision = CASE WHEN $3::boolean THEN $2::bigint ELSE eligibility_from_revision END
      WHERE id = ANY($1::uuid[])`,
    [eventIds, revision, options.visible]
  );
}
