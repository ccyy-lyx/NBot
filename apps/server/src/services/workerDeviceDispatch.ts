/**
 * 桌面端内置 Worker 任务归属与安装登录代服务（apps/server）
 * 职责：
 * 1) 在入队、直发预占、领取与最终 socket 写出前，锁定并核实原提交身份与目标安装归属；
 * 2) 按安装持久登记单调递增登录代（同 sid 续期/普通重连复用，新登录退休旧代，退休代不可重新登记）；
 * 3) 为“原归属失效”区分“证明从未交接（可条件取消一次）”与“可能已发（保留正文和原键等待证据）”。
 * 约束：归属列一经写入不可改写；所有查询使用服务端反查的会话/项目/绑定，不信任请求体目标字段。
 */
import { ErrorCode } from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { computePermissionGeneration } from './codeAttentionProtocol.js';
import {
  lockCodeDispatchSlot,
  type CodeDispatchConnection,
  type CodeDispatchInput,
  type CodeDispatchSlot,
} from './codeDispatchState.js';

export type DispatchChannel = 'cli' | 'desktop';

/** 提交者身份：取自已通过鉴权守卫的服务端身份，不取请求体自报值。 */
export interface SubmitterIdentity {
  ownerId: string;
  sid: string;
  dataEpoch: string;
  permissionGeneration: string;
}

/** 安装级目标归属快照（与 SQL 列同名映射）。 */
export interface DispatchOwnership {
  originDataEpoch: string;
  originOwnerId: string;
  originSid: string;
  originPermissionGeneration: string;
  targetProjectId: string;
  targetNodeId: string;
  targetChannel: DispatchChannel;
  targetInstallId: string | null;
  targetRevision: number | null;
  targetDesktopSid: string | null;
  targetLoginGeneration: string | null;
}

export interface LockedDeviceBinding {
  installId: string;
  ownerId: string;
  nodeId: string | null;
  revision: number;
  phase: string;
  hasBoundAt: boolean;
}

export interface TargetLockContext {
  preNodeId: string | null;
  binding: LockedDeviceBinding | null;
}

export type OwnershipCheckFailure =
  | 'data_epoch_changed'
  | 'submitter_changed'
  | 'project_changed'
  | 'binding_changed'
  | 'login_generation_retired'
  | 'login_generation_stale'
  | 'login_generation_mismatch'
  | 'connection_mismatch'
  | 'connection_missing';

export type OwnershipCheckResult =
  | { ok: true }
  | { ok: false; reason: OwnershipCheckFailure };

export type OwnershipRowState =
  | { kind: 'none' }
  | { kind: 'owned'; ownership: DispatchOwnership }
  | { kind: 'malformed' };

/** 归属失效但证据证明尚未交接时可用的取消原因（保留正文与原键，仅作一次条件封口）。 */
export const OWNERSHIP_INVALID_CANCEL_REASON =
  '原提交身份或目标电脑登录已失效，任务已取消，请重新提交新任务';

/** 归属失效且可能已交接时禁止重派的原因（保留正文、原键与运输证据，等待补证核对）。 */
export const OWNERSHIP_POSSIBLY_SENT_REASON =
  '原提交身份或目标电脑登录已失效，任务可能已执行，已禁止重派，等待核对执行结果';

/** 提交者无法取得可冻结身份（缺 sid/权限代等）时的统一拒绝。 */
export function dispatchOwnershipError(userMessage?: string): AppError {
  return new AppError({
    statusCode: 409,
    code: ErrorCode.SESSION_BUSY,
    message: 'Dispatch ownership context is unavailable or changed',
    userMessage: userMessage ?? '登录状态或目标电脑已变化，请刷新后重新提交',
  });
}

/** 从已鉴权请求身份提取冻结提交者；缺关键字段一律拒绝。 */
export function requireSubmitter(
  authUser:
    | { id?: string | null; sid?: string | null; dataEpoch?: string | null; permissionGeneration?: string | null }
    | null
    | undefined
): SubmitterIdentity {
  const ownerId = authUser?.id?.trim();
  const sid = authUser?.sid?.trim();
  const dataEpoch = authUser?.dataEpoch?.trim();
  const permissionGeneration = authUser?.permissionGeneration?.trim();
  if (!ownerId || !sid || !dataEpoch || !permissionGeneration) {
    throw dispatchOwnershipError('登录状态不完整或已变化，请重新登录后再提交');
  }
  return { ownerId, sid, dataEpoch, permissionGeneration };
}

function parseOwnershipColumns(row: Record<string, unknown>): DispatchOwnership | null {
  const channel = row.target_channel;
  const originDataEpoch = row.origin_data_epoch;
  const originOwnerId = row.origin_owner_id;
  const originSid = row.origin_sid;
  const originPermissionGeneration = row.origin_permission_generation;
  const targetProjectId = row.target_project_id;
  const targetNodeId = row.target_node_id;
  if (channel !== 'cli' && channel !== 'desktop') return null;
  if (
    typeof originDataEpoch !== 'string' ||
    typeof originOwnerId !== 'string' ||
    typeof originSid !== 'string' ||
    typeof originPermissionGeneration !== 'string' ||
    typeof targetProjectId !== 'string' ||
    typeof targetNodeId !== 'string'
  ) {
    return null;
  }
  if (channel === 'cli') {
    if (
      row.target_install_id != null ||
      row.target_revision != null ||
      row.target_desktop_sid != null ||
      row.target_login_generation != null
    ) {
      return null;
    }
    return {
      originDataEpoch,
      originOwnerId,
      originSid,
      originPermissionGeneration,
      targetProjectId,
      targetNodeId,
      targetChannel: 'cli',
      targetInstallId: null,
      targetRevision: null,
      targetDesktopSid: null,
      targetLoginGeneration: null,
    };
  }
  const targetInstallId = row.target_install_id;
  const targetRevision = Number(row.target_revision);
  const targetDesktopSid = row.target_desktop_sid;
  const targetLoginGeneration =
    row.target_login_generation == null ? null : String(row.target_login_generation);
  if (
    typeof targetInstallId !== 'string' ||
    !Number.isInteger(targetRevision) ||
    targetRevision <= 0 ||
    typeof targetDesktopSid !== 'string' ||
    !targetLoginGeneration ||
    !/^[0-9]+$/.test(targetLoginGeneration) ||
    BigInt(targetLoginGeneration) <= 0n
  ) {
    return null;
  }
  return {
    originDataEpoch,
    originOwnerId,
    originSid,
    originPermissionGeneration,
    targetProjectId,
    targetNodeId,
    targetChannel: 'desktop',
    targetInstallId,
    targetRevision,
    targetDesktopSid,
    targetLoginGeneration,
  };
}

const OWNERSHIP_COLUMN_KEYS = [
  'origin_data_epoch',
  'origin_owner_id',
  'origin_sid',
  'origin_permission_generation',
  'target_project_id',
  'target_node_id',
  'target_channel',
  'target_install_id',
  'target_revision',
  'target_desktop_sid',
  'target_login_generation',
] as const;

/** 读取行上的原输入归属：全空为遗留行，完整合法为受保护输入，其余视为损坏。 */
export function readOwnershipRow(row: Record<string, unknown> | null | undefined): OwnershipRowState {
  if (!row) return { kind: 'none' };
  const ownership = parseOwnershipColumns(row);
  if (ownership) return { kind: 'owned', ownership };
  const hasAny = OWNERSHIP_COLUMN_KEYS.some((key) => row[key] != null);
  return hasAny ? { kind: 'malformed' } : { kind: 'none' };
}

/** 读取原输入行（code_messages）的归属状态。 */
export function readOwnershipFromInput(input: CodeDispatchInput | undefined): OwnershipRowState {
  return readOwnershipRow(input as Record<string, unknown> | undefined);
}

/** 归属快照 -> INSERT 参数值（顺序与 SQL 列顺序一致）。 */
export function ownershipInsertValues(ownership: DispatchOwnership): unknown[] {
  return [
    ownership.originDataEpoch,
    ownership.originOwnerId,
    ownership.originSid,
    ownership.originPermissionGeneration,
    ownership.targetProjectId,
    ownership.targetNodeId,
    ownership.targetChannel,
    ownership.targetInstallId,
    ownership.targetRevision,
    ownership.targetDesktopSid,
    ownership.targetLoginGeneration,
  ];
}

export const OWNERSHIP_COLUMN_LIST =
  'origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation, target_project_id, ' +
  'target_node_id, target_channel, target_install_id, target_revision, target_desktop_sid, target_login_generation';

/** 目标归属与当前提交者/连接是否一致：用于核对已冻结归属未被请求参数偷换。 */
export function sameOwnership(left: DispatchOwnership, right: DispatchOwnership): boolean {
  return (
    left.originDataEpoch === right.originDataEpoch &&
    left.originOwnerId === right.originOwnerId &&
    left.originSid === right.originSid &&
    left.originPermissionGeneration === right.originPermissionGeneration &&
    left.targetProjectId === right.targetProjectId &&
    left.targetNodeId === right.targetNodeId &&
    left.targetChannel === right.targetChannel &&
    left.targetInstallId === right.targetInstallId &&
    left.targetRevision === right.targetRevision &&
    left.targetDesktopSid === right.targetDesktopSid &&
    left.targetLoginGeneration === right.targetLoginGeneration
  );
}

function mapBindingRow(row: Record<string, unknown> | undefined): LockedDeviceBinding | null {
  if (!row) return null;
  const nodeId = row.node_id;
  if (typeof nodeId !== 'string') return null;
  return {
    installId: String(row.install_id),
    ownerId: String(row.owner_id),
    nodeId,
    revision: Number(row.revision),
    phase: String(row.phase),
    hasBoundAt: row.has_bound_at === true || row.bound_at != null,
  };
}

/** 在当前事务内锁定节点所属的设备绑定行（安装锁），必须先于会话行锁取得以保持安装→会话锁序。 */
export async function lockDeviceBindingByNodeTx(
  tx: DbTx,
  nodeId: string
): Promise<LockedDeviceBinding | null> {
  const [binding] = await tx.query<Record<string, unknown>>(
    `SELECT install_id::text AS install_id, owner_id::text AS owner_id, node_id::text AS node_id,
            revision, phase, bound_at, (bound_at IS NOT NULL) AS has_bound_at
       FROM worker_device_bindings
      WHERE node_id = $1::uuid
      FOR UPDATE`,
    [nodeId]
  );
  return mapBindingRow(binding);
}

/** 只读绑定（不含行锁），供已锁定事务内核对或非锁查询使用。 */
export async function readDeviceBindingByNode(
  db: DbContext | DbTx,
  nodeId: string
): Promise<LockedDeviceBinding | null> {
  const [binding] = await db.query<Record<string, unknown>>(
    `SELECT install_id::text AS install_id, owner_id::text AS owner_id, node_id::text AS node_id,
            revision, phase, bound_at, (bound_at IS NOT NULL) AS has_bound_at
       FROM worker_device_bindings
      WHERE node_id = $1::uuid`,
    [nodeId]
  );
  return mapBindingRow(binding);
}

/** 只读查询节点是否有设备绑定（用于确定通道；需要锁时改用 lockDeviceBindingByNodeTx）。 */
export async function nodeHasDeviceBinding(
  db: DbContext | DbTx,
  nodeId: string
): Promise<boolean> {
  const [row] = await db.query<{ id: string }>(
    'SELECT install_id::text AS id FROM worker_device_bindings WHERE node_id = $1::uuid LIMIT 1',
    [nodeId]
  );
  return Boolean(row);
}

/**
 * 安装授权门内的统一目标锁入口：先按会话所属节点锁定设备绑定（若存在），
 * 返回上下文供随后调用 lockCodeDispatchSlot 锁会话行。
 */
export async function lockTargetInstallBeforeSessionSlot(
  tx: DbTx,
  sessionId: string
): Promise<TargetLockContext> {
  const [pre] = await tx.query<{ node_id: string | null }>(
    `SELECT p.worker_node_id::text AS node_id
       FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
      WHERE s.id = $1::uuid`,
    [sessionId]
  );
  const preNodeId = pre?.node_id ?? null;
  if (!preNodeId) return { preNodeId: null, binding: null };
  const binding = await lockDeviceBindingByNodeTx(tx, preNodeId);
  return { preNodeId, binding };
}

interface ActorSessionRow {
  device_type: string;
  revoked_at: Date | string | null;
  session_epoch: string | null;
  created_at: Date | string;
  status: string;
  role: string;
  token_version: number | string;
  permission_base: string;
  current_epoch: string | null;
}

async function loadActorSession(
  tx: DbTx,
  ownerId: string,
  sid: string
): Promise<{ valid: boolean; permissionGeneration: string | null; dataEpoch: string | null }> {
  const [row] = await tx.query<ActorSessionRow & Record<string, unknown>>(
    `SELECT s.device_type, s.revoked_at, s.data_epoch::text AS session_epoch, s.created_at,
            u.status, u.role, u.token_version, ps.generation::text AS permission_base,
            e.data_epoch::text AS current_epoch
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       CROSS JOIN code_attention_permission_state ps
       CROSS JOIN backup_restore_data_epoch e
      WHERE s.id = $1::uuid AND s.user_id = $2::uuid AND ps.singleton = TRUE AND e.singleton`,
    [sid, ownerId]
  );
  if (!row) return { valid: false, permissionGeneration: null, dataEpoch: null };
  const permissionGeneration = computePermissionGeneration(row.permission_base, Number(row.token_version));
  const valid =
    row.revoked_at === null &&
    row.status === 'active' &&
    row.role === 'owner' &&
    row.session_epoch != null &&
    row.current_epoch != null &&
    row.session_epoch === row.current_epoch;
  return { valid, permissionGeneration, dataEpoch: row.current_epoch };
}

async function loadCurrentDataEpoch(tx: DbTx): Promise<string | null> {
  const [row] = await tx.query<{ data_epoch: string | null }>(
    'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
  );
  return row?.data_epoch ?? null;
}

interface GenerationRow {
  generation: string;
  owner_id: string;
  sid: string;
  data_epoch: string;
  permission_generation: string;
  retired_at: Date | string | null;
  retired_reason: string | null;
  session_created_at: Date | string | null;
}

async function loadGenerationRowsForUpdate(tx: DbTx, installId: string): Promise<GenerationRow[]> {
  const rows = await tx.query<GenerationRow & Record<string, unknown>>(
    `SELECT g.generation::text AS generation, g.owner_id::text AS owner_id, g.sid::text AS sid,
            g.data_epoch::text AS data_epoch, g.permission_generation, g.retired_at, g.retired_reason,
            s.created_at AS session_created_at
       FROM worker_device_login_generations g
       LEFT JOIN user_sessions s ON s.id = g.sid AND s.user_id = g.owner_id
      WHERE g.install_id = $1::uuid
      ORDER BY g.generation ASC
      FOR UPDATE OF g`,
    [installId]
  );
  return rows;
}

async function sessionCreatedAtMs(
  tx: DbTx,
  ownerId: string,
  sid: string
): Promise<number | null> {
  const [row] = await tx.query<{ created_at: Date | string }>(
    'SELECT created_at FROM user_sessions WHERE id = $1::uuid AND user_id = $2::uuid',
    [sid, ownerId]
  );
  if (!row) return null;
  const ms = new Date(row.created_at).getTime();
  return Number.isFinite(ms) ? ms : null;
}

type LoginGenerationApplyResult =
  | { ok: true; generation: string; sid: string; replaced: boolean }
  | {
      ok: false;
      reason:
        | 'login_generation_retired'
        | 'login_generation_stale'
        | 'login_generation_mismatch'
        | 'binding_changed';
    };

/**
 * 在已锁定的设备绑定与登录代行上登记/复用登录代。
 * - 同 sid 且未退休：复用当前代（自然续期、普通断线重连保持原代）；
 * - 同 sid 已退休：拒绝，退休旧代不可重新登记；
 * - 新 sid：必须是比当前代更新的有效登录会话；否则按迟到旧登录拒绝，不替换当前代。
 */
async function applyLoginGenerationTx(
  tx: DbTx,
  input: {
    binding: LockedDeviceBinding;
    ownerId: string;
    sid: string;
    dataEpoch: string;
    permissionGeneration: string;
  }
): Promise<LoginGenerationApplyResult> {
  if (input.binding.phase !== 'active' || input.binding.ownerId !== input.ownerId) {
    return { ok: false, reason: 'binding_changed' };
  }
  const rows = await loadGenerationRowsForUpdate(tx, input.binding.installId);
  const bySid = rows.find((row) => row.sid === input.sid);
  if (bySid) {
    if (bySid.retired_at !== null) {
      return { ok: false, reason: 'login_generation_retired' };
    }
    if (bySid.owner_id !== input.ownerId || bySid.data_epoch !== input.dataEpoch ||
        bySid.permission_generation !== input.permissionGeneration) {
      return { ok: false, reason: 'login_generation_mismatch' };
    }
    return { ok: true, generation: bySid.generation, sid: bySid.sid, replaced: false };
  }
  const active = rows.find((row) => row.retired_at === null) ?? null;
  const incomingCreatedAt = await sessionCreatedAtMs(tx, input.ownerId, input.sid);
  if (incomingCreatedAt === null) {
    return { ok: false, reason: 'login_generation_stale' };
  }
  if (active) {
    const activeCreatedAt =
      active.session_created_at != null
        ? new Date(active.session_created_at).getTime()
        : await sessionCreatedAtMs(tx, input.ownerId, active.sid);
    if (activeCreatedAt === null || !(incomingCreatedAt > activeCreatedAt)) {
      return { ok: false, reason: 'login_generation_stale' };
    }
    await tx.query(
      `UPDATE worker_device_login_generations
          SET retired_at = NOW(), retired_reason = 'replaced_by_login'
        WHERE install_id = $1::uuid AND generation = $2::bigint AND retired_at IS NULL`,
      [input.binding.installId, active.generation]
    );
  }
  const maxGeneration = rows.reduce((max, row) => {
    const value = BigInt(row.generation);
    return value > max ? value : max;
  }, 0n);
  const nextGeneration = (maxGeneration + 1n).toString();
  await tx.query(
    `INSERT INTO worker_device_login_generations
       (install_id, generation, owner_id, sid, data_epoch, permission_generation)
     VALUES ($1::uuid, $2::bigint, $3::uuid, $4::uuid, $5::uuid, $6)`,
    [
      input.binding.installId,
      nextGeneration,
      input.ownerId,
      input.sid,
      input.dataEpoch,
      input.permissionGeneration,
    ]
  );
  return { ok: true, generation: nextGeneration, sid: input.sid, replaced: Boolean(active) };
}

/**
 * 设备 hello 通过全部握手校验后，在同一事务内登记/复用安装登录代。
 * 调用方已持有安装授权门与绑定行锁。
 */
export async function recordLoginGenerationForHelloTx(
  tx: DbTx,
  input: {
    binding: LockedDeviceBinding;
    ownerId: string;
    sid: string;
    dataEpoch: string;
    permissionGeneration: string;
  }
): Promise<
  | { ok: true; generation: string; replaced: boolean }
  | {
      ok: false;
      reason:
        | 'login_generation_retired'
        | 'login_generation_stale'
        | 'login_generation_mismatch'
        | 'binding_changed';
    }
> {
  const result = await applyLoginGenerationTx(tx, input);
  if (!result.ok) return result;
  return { ok: true, generation: result.generation, replaced: result.replaced };
}

interface GenerationValidity {
  valid: boolean;
  reason?: OwnershipCheckFailure;
}

async function validateGenerationRow(
  tx: DbTx,
  input: {
    installId: string;
    generation: string;
    ownerId: string;
    dataEpoch: string;
    expectedDesktopSid?: string;
  }
): Promise<GenerationValidity> {
  const [row] = await tx.query<Record<string, unknown>>(
    `SELECT g.generation::text AS generation, g.owner_id::text AS owner_id, g.sid::text AS sid,
            g.data_epoch::text AS data_epoch, g.permission_generation, g.retired_at,
            s.device_type, s.revoked_at, s.data_epoch::text AS session_epoch,
            u.status, u.role, u.token_version, ps.generation::text AS permission_base,
            e.data_epoch::text AS current_epoch,
            (SELECT COUNT(*)::text FROM worker_device_login_generations other
              WHERE other.install_id = g.install_id AND other.retired_at IS NULL
                AND other.generation <> g.generation) AS other_active
       FROM worker_device_login_generations g
       JOIN user_sessions s ON s.id = g.sid AND s.user_id = g.owner_id
       JOIN users u ON u.id = g.owner_id
       CROSS JOIN code_attention_permission_state ps
       CROSS JOIN backup_restore_data_epoch e
      WHERE g.install_id = $1::uuid AND g.generation = $2::bigint
        AND ps.singleton = TRUE AND e.singleton`,
    [input.installId, input.generation]
  );
  if (!row) return { valid: false, reason: 'login_generation_retired' };
  if (row.retired_at !== null) return { valid: false, reason: 'login_generation_retired' };
  if (Number(row.other_active ?? '0') > 0) {
    return { valid: false, reason: 'login_generation_mismatch' };
  }
  if (row.owner_id !== input.ownerId || row.data_epoch !== input.dataEpoch) {
    return { valid: false, reason: 'login_generation_mismatch' };
  }
  if (input.expectedDesktopSid && row.sid !== input.expectedDesktopSid) {
    return { valid: false, reason: 'login_generation_mismatch' };
  }
  const currentPermission = computePermissionGeneration(
    String(row.permission_base),
    Number(row.token_version)
  );
  const valid =
    row.device_type === 'desktop' &&
    row.revoked_at === null &&
    row.status === 'active' &&
    row.role === 'owner' &&
    row.session_epoch != null &&
    row.current_epoch != null &&
    row.session_epoch === input.dataEpoch &&
    row.current_epoch === input.dataEpoch &&
    row.permission_generation === currentPermission;
  if (!valid) return { valid: false, reason: 'login_generation_retired' };
  return { valid: true };
}

/** 读取并核实当前未退休且登录会话仍有效的安装登录代（离线入队沿用原归属）。 */
export async function readActiveLoginGenerationTx(
  tx: DbTx,
  input: { installId: string; ownerId: string; dataEpoch: string }
): Promise<{ generation: string; sid: string } | null> {
  const [active] = await tx.query<{ generation: string; sid: string; owner_id: string; data_epoch: string }>(
    `SELECT generation::text AS generation, sid::text AS sid, owner_id::text AS owner_id,
            data_epoch::text AS data_epoch
       FROM worker_device_login_generations
      WHERE install_id = $1::uuid AND retired_at IS NULL
      LIMIT 1`,
    [input.installId]
  );
  if (!active) return null;
  if (active.owner_id !== input.ownerId || active.data_epoch !== input.dataEpoch) return null;
  const validity = await validateGenerationRow(tx, {
    installId: input.installId,
    generation: active.generation,
    ownerId: input.ownerId,
    dataEpoch: input.dataEpoch,
    expectedDesktopSid: active.sid,
  });
  return validity.valid ? { generation: active.generation, sid: active.sid } : null;
}

/**
 * 开派前（安装锁内）核实当前绑定并持久登记登录代替换。
 * 有活连接时以连接 sid 为准：同 sid 复用；新登录合规则退休旧代登记新代；迟到旧登录不替换。
 * 离线时只能沿用已核实的未退休登录代。
 */
export async function ensureInstallLoginGenerationLockedTx(
  tx: DbTx,
  input: {
    binding: LockedDeviceBinding;
    connection: CodeDispatchConnection | null;
  }
): Promise<
  | { ok: true; generation: string; sid: string; replaced: boolean }
  | { ok: false; reason: OwnershipCheckFailure }
> {
  const { binding, connection } = input;
  if (binding.phase !== 'active' || !binding.hasBoundAt) {
    return { ok: false, reason: 'binding_changed' };
  }
  const currentEpoch = await loadCurrentDataEpoch(tx);
  if (!currentEpoch) return { ok: false, reason: 'data_epoch_changed' };
  if (connection) {
    if (
      connection.channel !== 'desktop' ||
      connection.installId !== binding.installId ||
      connection.nodeId !== binding.nodeId ||
      connection.ownerId !== binding.ownerId ||
      connection.revision !== binding.revision ||
      !connection.sid
    ) {
      return { ok: false, reason: 'connection_mismatch' };
    }
    const actor = await loadActorSession(tx, binding.ownerId, connection.sid);
    if (
      !actor.valid ||
      !actor.permissionGeneration ||
      actor.dataEpoch !== currentEpoch
    ) {
      return { ok: false, reason: 'login_generation_retired' };
    }
    // 连接登记的登录代若已落后于本次核验，以当前有效登录代为准并持久登记替换。
    const applied = await applyLoginGenerationTx(tx, {
      binding,
      ownerId: binding.ownerId,
      sid: connection.sid,
      dataEpoch: currentEpoch,
      permissionGeneration: actor.permissionGeneration,
    });
    if (!applied.ok) return { ok: false, reason: applied.reason as OwnershipCheckFailure };
    if (connection.loginGeneration && connection.loginGeneration !== applied.generation) {
      // 已登记的连接代与当前持久代不一致：旧代已被取代，拒绝按新代放行旧连接。
      const validity = await validateGenerationRow(tx, {
        installId: binding.installId,
        generation: connection.loginGeneration,
        ownerId: binding.ownerId,
        dataEpoch: currentEpoch,
        expectedDesktopSid: connection.sid,
      });
      if (!validity.valid) return { ok: false, reason: validity.reason ?? 'login_generation_retired' };
      return { ok: false, reason: 'login_generation_mismatch' };
    }
    return { ok: true, generation: applied.generation, sid: applied.sid, replaced: applied.replaced };
  }
  const active = await readActiveLoginGenerationTx(tx, {
    installId: binding.installId,
    ownerId: binding.ownerId,
    dataEpoch: currentEpoch,
  });
  if (!active) return { ok: false, reason: 'login_generation_retired' };
  return { ok: true, generation: active.generation, sid: active.sid, replaced: false };
}

interface LinkRow {
  project_id: string;
  node_id: string;
}

async function loadSessionProjectNode(tx: DbTx, sessionId: string): Promise<LinkRow | null> {
  const [row] = await tx.query<LinkRow & Record<string, unknown>>(
    `SELECT s.project_id::text AS project_id, p.worker_node_id::text AS node_id
       FROM code_sessions s
       JOIN authorized_projects p ON p.id = s.project_id
       JOIN worker_nodes n ON n.id = p.worker_node_id
      WHERE s.id = $1::uuid`,
    [sessionId]
  );
  return row ? { project_id: row.project_id, node_id: row.node_id } : null;
}

/**
 * 核实已冻结的原输入归属仍与当前提交者、项目/节点、设备绑定与登录代一致。
 * 调用方须已持有安装锁（desktop 绑定行）与会话锁；不修改任何行。
 */
export async function validateOwnedDispatchTx(
  tx: DbTx,
  input: {
    sessionId: string;
    ownership: DispatchOwnership;
    binding: LockedDeviceBinding | null;
    connection: CodeDispatchConnection | null;
    requireConnection: boolean;
  }
): Promise<OwnershipCheckResult> {
  const { sessionId, ownership, binding, connection } = input;
  const currentEpoch = await loadCurrentDataEpoch(tx);
  if (!currentEpoch || ownership.originDataEpoch !== currentEpoch) {
    return { ok: false, reason: 'data_epoch_changed' };
  }
  const submitter = await loadActorSession(tx, ownership.originOwnerId, ownership.originSid);
  if (
    !submitter.valid ||
    submitter.permissionGeneration !== ownership.originPermissionGeneration ||
    submitter.dataEpoch !== ownership.originDataEpoch
  ) {
    return { ok: false, reason: 'submitter_changed' };
  }
  const link = await loadSessionProjectNode(tx, sessionId);
  if (
    !link ||
    link.project_id !== ownership.targetProjectId ||
    link.node_id !== ownership.targetNodeId
  ) {
    return { ok: false, reason: 'project_changed' };
  }
  if (ownership.targetChannel === 'desktop') {
    if (
      !binding ||
      binding.phase !== 'active' ||
      !binding.hasBoundAt ||
      binding.installId !== ownership.targetInstallId ||
      binding.ownerId !== ownership.originOwnerId ||
      binding.nodeId !== ownership.targetNodeId ||
      binding.revision !== ownership.targetRevision
    ) {
      return { ok: false, reason: 'binding_changed' };
    }
    const validity = await validateGenerationRow(tx, {
      installId: ownership.targetInstallId!,
      generation: ownership.targetLoginGeneration!,
      ownerId: ownership.originOwnerId,
      dataEpoch: ownership.originDataEpoch,
      expectedDesktopSid: ownership.targetDesktopSid!,
    });
    if (!validity.valid) return { ok: false, reason: validity.reason ?? 'login_generation_retired' };
    if (connection) {
      if (
        connection.channel !== 'desktop' ||
        connection.nodeId !== ownership.targetNodeId ||
        connection.installId !== ownership.targetInstallId ||
        connection.ownerId !== ownership.originOwnerId ||
        connection.revision !== ownership.targetRevision ||
        connection.sid !== ownership.targetDesktopSid ||
        (connection.loginGeneration != null &&
          connection.loginGeneration !== ownership.targetLoginGeneration)
      ) {
        return { ok: false, reason: 'connection_mismatch' };
      }
    } else if (input.requireConnection) {
      return { ok: false, reason: 'connection_missing' };
    }
    return { ok: true };
  }
  // CLI 原通道：不虚构桌面登录；节点若已绑定设备则原归属失效。
  if (binding) return { ok: false, reason: 'binding_changed' };
  if (connection && connection.nodeId !== ownership.targetNodeId) {
    return { ok: false, reason: 'connection_mismatch' };
  }
  if (!connection && input.requireConnection) {
    return { ok: false, reason: 'connection_missing' };
  }
  return { ok: true };
}

export interface HandoffEvidenceInput {
  dispatch_seq?: string | number | null;
  dispatch_transport_state?: string | null;
  dispatch_run_id?: string | null;
}

export interface QueueHandoffEvidence {
  run_id?: string | null;
  lease_transport_state?: string | null;
  attempts?: string | number | null;
  status?: string | null;
}

/**
 * 判断输入是否可能已交接给 Worker。
 * 仅当持久证据明确表明从未调用传输时返回 not_handed_off；其余未知/已发布状态保守按 possibly_sent。
 */
export function ownedInputHandoffState(
  input: HandoffEvidenceInput | undefined,
  queue?: QueueHandoffEvidence | undefined
): 'not_handed_off' | 'possibly_sent' {
  const state = input?.dispatch_transport_state ?? null;
  const seq = input?.dispatch_seq ?? null;
  if (input?.dispatch_run_id) return 'possibly_sent';
  if (state === 'call_pending' || state === 'invoked' || state === 'acknowledged') {
    return 'possibly_sent';
  }
  if (seq !== null && state === null) return 'possibly_sent';
  if (seq !== null && state === 'not_called') {
    return 'not_handed_off';
  }
  if (
    seq === null &&
    (state === null || state === 'unstarted' || state === 'reserved' || state === 'not_called')
  ) {
    if (queue) {
      if (queue.run_id) return 'possibly_sent';
      if (
        queue.lease_transport_state === 'call_pending' ||
        queue.lease_transport_state === 'invoked'
      ) {
        return 'possibly_sent';
      }
      // 旧记录缺少运输状态且有领取痕迹：按未知处理。
      if (queue.lease_transport_state == null && Number(queue.attempts ?? 0) > 0 && state == null) {
        return 'possibly_sent';
      }
    }
    return 'not_handed_off';
  }
  return 'possibly_sent';
}

/**
 * 原归属失效且证据证明从未交接时，条件封口队列项一次。
 * 保留正文与原键：只在状态仍为 queued/sending、run_id 为空且消息无调用痕迹时更新。
 */
export async function cancelUnsentQueueDispatchTx(
  tx: DbTx,
  input: { queueId: string; sessionId: string; clientMsgId: string; reason?: string }
): Promise<boolean> {
  const reason = input.reason ?? OWNERSHIP_INVALID_CANCEL_REASON;
  const [canceled] = await tx.query<{ id: string }>(
    `UPDATE code_send_queue q
        SET status = 'canceled', error = $4, lease_token = NULL, lease_transport_state = NULL,
            lease_mode = NULL, updated_at = NOW()
      WHERE q.id = $1::uuid AND q.code_session_id = $2::uuid AND q.client_msg_id = $3
        AND q.status IN ('queued', 'sending') AND q.run_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM code_messages m
           WHERE m.code_session_id = q.code_session_id AND m.client_msg_id = q.client_msg_id
             AND (m.dispatch_transport_state IN ('call_pending', 'invoked', 'acknowledged')
                  OR (m.dispatch_seq IS NOT NULL AND m.dispatch_transport_state IS NULL)
                  OR m.dispatch_run_id IS NOT NULL)
        )
      RETURNING q.id`,
    [input.queueId, input.sessionId, input.clientMsgId, reason]
  );
  if (!canceled) return false;
  // 原消息同键保留：仅封口从未交接的预占，不删除正文。
  await tx.query(
    `UPDATE code_messages
        SET dispatch_close_reason = 'canceled', dispatch_reservation_id = NULL, dispatch_changed_at = NOW()
      WHERE code_session_id = $1::uuid AND client_msg_id = $2
        AND dispatch_close_reason IS NULL AND dispatch_run_id IS NULL
        AND dispatch_transport_state IN ('reserved', 'unstarted', 'not_called')
        AND (dispatch_seq IS NULL OR dispatch_transport_state = 'not_called')`,
    [input.sessionId, input.clientMsgId]
  );
  return true;
}

/**
 * 归属失效且可能已交接时禁止重派：保留队列正文、原键和运输证据（消息行不改），
 * 仅把队列项条件封为取消以释放后续合法输入，等待补证核对原执行结果。
 */
export async function cancelPossiblySentQueueDispatchTx(
  tx: DbTx,
  input: { queueId: string; sessionId: string; clientMsgId: string; reason?: string }
): Promise<boolean> {
  const reason = input.reason ?? OWNERSHIP_POSSIBLY_SENT_REASON;
  const [canceled] = await tx.query<{ id: string }>(
    `UPDATE code_send_queue
        SET status = 'canceled', error = $4, lease_token = NULL, lease_transport_state = NULL,
            lease_mode = NULL, updated_at = NOW()
      WHERE id = $1::uuid AND code_session_id = $2::uuid AND client_msg_id = $3
        AND status IN ('queued', 'sending')
      RETURNING id`,
    [input.queueId, input.sessionId, input.clientMsgId, reason]
  );
  if (!canceled) return false;
  // S9：可能已交接的旧输入不能再只靠取消队列项结束；为原会话建立待确认停止版本，
  // 保留正文、原键与运输证据，等待原安装通过 stop-evidence 补交匹配的停止事实后解门。
  await tx.query(
    `UPDATE code_sessions s
        SET dispatch_stop_epoch = CASE
              WHEN COALESCE(s.dispatch_stop_epoch, 0) > COALESCE(s.dispatch_stop_ack_epoch, 0)
                THEN s.dispatch_stop_epoch
              ELSE COALESCE(s.dispatch_stop_epoch, 0) + 1
            END,
            dispatch_stop_run_id = COALESCE(
              s.dispatch_stop_run_id,
              s.active_run_id,
              (SELECT m.dispatch_run_id
                 FROM code_messages m
                WHERE m.code_session_id = s.id AND m.client_msg_id = $2
                LIMIT 1),
              (SELECT r.run_id
                 FROM code_turn_runs r
                WHERE r.code_session_id = s.id
                  AND r.client_msg_id = $2
                ORDER BY r.started_at DESC
                LIMIT 1)
            ),
            legacy_dispatch_fenced_at = COALESCE(s.legacy_dispatch_fenced_at, NOW()),
            updated_at = NOW()
      WHERE s.id = $1::uuid AND s.archived_at IS NULL`,
    [input.sessionId, input.clientMsgId]
  );
  return true;
}

/**
 * 直发预占在从未交接时因原归属失效条件封口一次：保留正文与原键，供同键入队去重与用户新键重提。
 */
export async function cancelUnsentDirectInputTx(
  tx: DbTx,
  input: { sessionId: string; clientMsgId: string; reason?: string }
): Promise<boolean> {
  const [canceled] = await tx.query<{ id: string }>(
    `UPDATE code_messages
        SET dispatch_close_reason = 'canceled', dispatch_reservation_id = NULL,
            dispatch_transport_state = CASE WHEN dispatch_transport_state = 'reserved'
              THEN 'not_called' ELSE dispatch_transport_state END,
            dispatch_changed_at = NOW()
      WHERE code_session_id = $1::uuid AND client_msg_id = $2
        AND dispatch_close_reason IS NULL AND dispatch_run_id IS NULL
        AND dispatch_transport_state IN ('reserved', 'unstarted', 'not_called')
        AND (dispatch_seq IS NULL OR dispatch_transport_state = 'not_called')
      RETURNING id`,
    [input.sessionId, input.clientMsgId]
  );
  return Boolean(canceled);
}

/**
 * 为新的持久输入解析并冻结目标归属（必须在已锁定安装与会话的事务内调用）。
 * - 桌面目标（节点已绑定设备）：要求绑定 active 且未退休；在线时以活连接 sid/登录代为准，
 *   离线入队仅沿用已核实的未退休登录代；缺归属拒绝并提示等待目标确认。
 * - CLI 目标：不填桌面字段。
 */
export async function captureNewInputOwnershipTx(
  tx: DbTx,
  input: {
    sessionId: string;
    submitter: SubmitterIdentity;
    binding: LockedDeviceBinding | null;
    connection: CodeDispatchConnection | null;
    requireOnlineConnection: boolean;
  }
): Promise<DispatchOwnership> {
  const currentEpoch = await loadCurrentDataEpoch(tx);
  const actor = await loadActorSession(tx, input.submitter.ownerId, input.submitter.sid);
  if (
    !currentEpoch ||
    input.submitter.dataEpoch !== currentEpoch ||
    !actor.valid ||
    actor.permissionGeneration !== input.submitter.permissionGeneration ||
    actor.dataEpoch !== currentEpoch
  ) {
    throw dispatchOwnershipError('登录身份或权限已变化，请重新登录后再提交新任务');
  }
  const link = await loadSessionProjectNode(tx, input.sessionId);
  if (!link) throw dispatchOwnershipError('会话或所属项目已不存在，请刷新后重试');
  const base: Omit<DispatchOwnership, 'targetChannel' | 'targetInstallId' | 'targetRevision' | 'targetDesktopSid' | 'targetLoginGeneration'> = {
    originDataEpoch: currentEpoch,
    originOwnerId: input.submitter.ownerId,
    originSid: input.submitter.sid,
    originPermissionGeneration: input.submitter.permissionGeneration,
    targetProjectId: link.project_id,
    targetNodeId: link.node_id,
  };
  if (!input.binding) {
    return {
      ...base,
      targetChannel: 'cli',
      targetInstallId: null,
      targetRevision: null,
      targetDesktopSid: null,
      targetLoginGeneration: null,
    };
  }
  if (
    input.binding.phase !== 'active' ||
    !input.binding.hasBoundAt ||
    input.binding.ownerId !== input.submitter.ownerId ||
    input.binding.nodeId !== link.node_id
  ) {
    throw dispatchOwnershipError('目标电脑的配对状态已变化，请等待这台电脑重新确认上线');
  }
  if (input.connection) {
    if (
      input.connection.channel !== 'desktop' ||
      input.connection.nodeId !== link.node_id ||
      input.connection.installId !== input.binding.installId ||
      input.connection.ownerId !== input.binding.ownerId ||
      input.connection.revision !== input.binding.revision ||
      !input.connection.sid ||
      !input.connection.loginGeneration
    ) {
      throw dispatchOwnershipError('目标电脑当前连接与绑定不一致，请等待这台电脑重新确认上线');
    }
    const ensured = await ensureInstallLoginGenerationLockedTx(tx, {
      binding: input.binding,
      connection: input.connection,
    });
    if (!ensured.ok) {
      throw dispatchOwnershipError('目标电脑的当前登录已失效，请在这台电脑上重新登录后再派发');
    }
    return {
      ...base,
      targetChannel: 'desktop',
      targetInstallId: input.binding.installId,
      targetRevision: input.binding.revision,
      targetDesktopSid: input.connection.sid,
      targetLoginGeneration: ensured.generation,
    };
  }
  if (input.requireOnlineConnection) {
    throw new AppError({
      statusCode: 409,
      code: ErrorCode.WORKER_OFFLINE,
      message: 'Target desktop worker is offline',
      userMessage: '这台电脑当前离线，请上线后再发送或加入队列',
    });
  }
  // 离线入队：仅沿用已核实的未退休归属；缺失时提示等待目标确认。
  const active = await readActiveLoginGenerationTx(tx, {
    installId: input.binding.installId,
    ownerId: input.binding.ownerId,
    dataEpoch: currentEpoch,
  });
  if (!active) {
    throw dispatchOwnershipError('目标电脑尚未确认当前登录，请等待这台电脑上线后再派发');
  }
  return {
    ...base,
    targetChannel: 'desktop',
    targetInstallId: input.binding.installId,
    targetRevision: input.binding.revision,
    targetDesktopSid: active.sid,
    targetLoginGeneration: active.generation,
  };
}

/**
 * 会话级安装锁+会话锁读取入口（供不直接持有事务的辅助函数使用）：
 * 先锁定目标设备绑定（若有），再锁会话行，保持安装→会话锁序。
 */
export async function lockDispatchSessionWithInstall(
  tx: DbTx,
  sessionId: string
): Promise<CodeDispatchSlot | undefined> {
  await lockTargetInstallBeforeSessionSlot(tx, sessionId);
  return lockCodeDispatchSlot(tx, sessionId);
}


/**
 * S9：执行许可/派发前复核当前连接仍获完整授权。
 * 仅逐项核验当前数据代、主人桌面会话（同 sid/epoch/权限代）、active 绑定版本与节点、
 * 未退休登录代与当前连接身份；任一项不满足都不得签发或确认执行许可。
 */
export async function verifyDeviceExecutionPermitEligibility(
  db: DbContext,
  input: {
    installId: string;
    ownerId: string;
    sid: string;
    dataEpoch: string;
    permissionGeneration: string;
    revision: number;
    nodeId: string;
    loginGeneration: string;
  }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const [row] = await db.query<{
    phase: string;
    bound_at: Date | string | null;
    node_id: string | null;
    revision: number;
    owner_id: string;
    node_install_id: string | null;
    generation: string | null;
    generation_retired_at: Date | string | null;
    generation_owner_id: string | null;
    generation_sid: string | null;
    generation_data_epoch: string | null;
    generation_permission_generation: string | null;
    session_device_type: string | null;
    session_revoked_at: Date | string | null;
    session_data_epoch: string | null;
    user_status: string | null;
    user_role: string | null;
    token_version: number | string | null;
    permission_base: string | null;
    current_epoch: string | null;
  }>(
    `SELECT b.phase, b.bound_at, b.node_id::text AS node_id, b.revision, b.owner_id::text AS owner_id,
            n.install_id::text AS node_install_id,
            g.generation::text AS generation, g.retired_at AS generation_retired_at,
            g.owner_id::text AS generation_owner_id, g.sid::text AS generation_sid,
            g.data_epoch::text AS generation_data_epoch,
            g.permission_generation AS generation_permission_generation,
            s.device_type AS session_device_type, s.revoked_at AS session_revoked_at,
            s.data_epoch::text AS session_data_epoch,
            u.status AS user_status, u.role AS user_role, u.token_version,
            ps.generation::text AS permission_base,
            e.data_epoch::text AS current_epoch
       FROM worker_device_bindings b
       LEFT JOIN worker_nodes n ON n.id = b.node_id
       LEFT JOIN worker_device_login_generations g
         ON g.install_id = b.install_id AND g.generation = $4::bigint
       LEFT JOIN user_sessions s ON s.id = $3::uuid AND s.user_id = b.owner_id
       LEFT JOIN users u ON u.id = b.owner_id
       LEFT JOIN code_attention_permission_state ps ON ps.singleton = TRUE
       LEFT JOIN backup_restore_data_epoch e ON e.singleton
      WHERE b.install_id = $1::uuid AND b.owner_id = $2::uuid`,
    [input.installId, input.ownerId, input.sid, input.loginGeneration]
  );
  if (!row) return { ok: false, reason: 'binding_missing' };
  if (row.owner_id !== input.ownerId || row.phase !== 'active' || row.bound_at === null) {
    return { ok: false, reason: 'binding_changed' };
  }
  if (row.node_id !== input.nodeId || row.node_install_id !== input.installId) {
    return { ok: false, reason: 'node_mismatch' };
  }
  if (Number(row.revision) !== input.revision) {
    return { ok: false, reason: 'revision_changed' };
  }
  if (
    row.generation === null ||
    row.generation_retired_at !== null ||
    row.generation_owner_id !== input.ownerId ||
    row.generation_sid !== input.sid ||
    row.generation_data_epoch !== input.dataEpoch ||
    row.generation_permission_generation !== input.permissionGeneration
  ) {
    return { ok: false, reason: 'login_generation_changed' };
  }
  if (
    row.session_device_type !== 'desktop' ||
    row.session_revoked_at !== null ||
    row.session_data_epoch !== input.dataEpoch
  ) {
    return { ok: false, reason: 'session_changed' };
  }
  if (row.user_status !== 'active' || row.user_role !== 'owner' || row.token_version === null) {
    return { ok: false, reason: 'role_changed' };
  }
  if (!row.permission_base || !row.current_epoch || row.current_epoch !== input.dataEpoch) {
    return { ok: false, reason: 'data_epoch_changed' };
  }
  const currentPermission = computePermissionGeneration(
    row.permission_base,
    Number(row.token_version)
  );
  if (currentPermission !== input.permissionGeneration) {
    return { ok: false, reason: 'permission_generation_changed' };
  }
  return { ok: true };
}
