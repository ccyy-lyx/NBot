/**
 * 桌面端内置 Worker 停工证据服务（apps/server，M2/S9）
 * 职责：实现 POST /api/v1/code/worker-devices/:installId/stop-evidence 两步协议：
 *   1) 领取挑战：复核当前主人桌面 sid/数据代/权限代、当前 active 绑定版本与凭证、原输入归属及待确认 stopEpoch；
 *   2) 提交回执：原安装公钥验证规范签名，复核结果与 Hub 已知事实，同一事务封口原输入并清除对应停止门禁。
 * 安全口径：挑战一次核销；错误设备/账号/轮次/水位/结果/换发/重复均不修改原正文、终态或恢复门；
 * 明文凭证不入库；证据仅保留摘要；重复提交同键同证返回既有结果，冲突返回 409。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ErrorCode } from '@nbot/shared';
import {
  STOP_EVIDENCE_CHALLENGE_TTL_SECONDS,
  WORKER_DEVICE_ERROR_CODES,
  WORKER_DEVICE_HUB_SERVICE,
  WORKER_DEVICE_PROTOCOL_VERSION,
  WorkerDeviceStopEvidenceChallengeRespSchema,
  WorkerDeviceStopEvidenceChallengeReqSchema,
  WorkerDeviceStopEvidenceReceiptRespSchema,
  WorkerDeviceStopEvidenceReqSchema,
  WorkerDeviceStopEvidenceSigningContextSchema,
  buildStopEvidenceSigningMessage,
  buildStopEvidenceSubmissionMessage,
  encodeStopEvidenceSigningBytes,
  type WorkerDeviceStopEvidenceChallengeResp,
  type WorkerDeviceStopEvidenceReceiptResp,
  type WorkerDeviceStopEvidenceSigningContext,
  type WorkerDeviceStopEvidenceSubmitReq,
} from '@nbot/shared';
import { isUniqueViolationError, type DbContext, type DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { computePermissionGeneration } from './codeAttentionProtocol.js';
import {
  WORKER_DEVICE_PAIRING_ERRORS,
  verifyInstallationProof,
  type WorkerDeviceActor,
} from './workerDevicePairing.js';
import { WorkerDeviceConnections } from './workerDeviceConnections.js';

const PUBLIC_KEY_BYTES = 32;
const CHALLENGE_NONCE_BYTES = 32;

export interface WorkerDeviceStopEvidenceRuntime {
  isDeviceConnectionUsable?(installId: string): boolean;
  devicePermitSequence?(installId: string): number | null;
}

interface BindingRow extends Record<string, unknown> {
  install_id: string;
  owner_id: string;
  node_id: string | null;
  bound_at: Date | string | null;
  pub_hex: string;
  hostname: string;
  revision: number;
  phase: string;
  hash_hex: string | null;
  attempt_id: string;
  changed_at: Date | string;
}

interface ChallengeRow extends Record<string, unknown> {
  challenge_id: string;
  install_id: string;
  owner_id: string;
  sid: string;
  data_epoch: string;
  receipt_store_id: string;
  session_id: string;
  client_msg_id: string;
  dispatch_seq: string;
  run_id: string;
  stop_epoch: string;
  expected_revision: number;
  nonce_hex: string;
  fp_hex: string;
  context: unknown;
  signing_hex: string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
  invalidated_at: Date | string | null;
  unexpired: boolean;
}

interface SessionRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  project_node_id: string | null;
  status: string;
  archived_at: Date | string | null;
  dispatch_stop_epoch: string | null;
  dispatch_stop_ack_epoch: string;
  dispatch_stop_run_id: string | null;
  active_dispatch_seq: string | null;
  active_dispatch_client_msg_id: string | null;
  active_run_id: string | null;
  recovery_status: string | null;
  external_session_ref: string | null;
}

interface MessageRow extends Record<string, unknown> {
  id: string;
  client_msg_id: string;
  sender_type: string;
  dispatch_seq: string | null;
  dispatch_transport_state: string | null;
  dispatch_reservation_id: string | null;
  dispatch_stop_epoch: string | null;
  dispatch_run_id: string | null;
  dispatch_receipt_store_id: string | null;
  dispatch_close_reason: string | null;
  origin_owner_id: string | null;
  target_channel: string | null;
  target_node_id: string | null;
  target_install_id: string | null;
  target_revision: number | null;
  target_desktop_sid: string | null;
  target_login_generation: string | null;
}

interface RunRow extends Record<string, unknown> {
  run_id: string;
  status: string;
  client_msg_id: string | null;
  dispatch_seq: string | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
}

interface ReceiptRow extends Record<string, unknown> {
  receipt_id: string;
  challenge_id: string;
  install_id: string;
  owner_id: string;
  session_id: string;
  client_msg_id: string;
  dispatch_seq: string;
  run_id: string;
  receipt_store_id: string;
  stop_epoch: string;
  stop_watermark: string;
  outcome: 'interrupted' | 'canceled';
  digest_hex: string;
  submitted_sid: string;
  expected_revision: number;
  applied_at: Date | string;
}

const BINDING_COLUMNS = `b.install_id::text AS install_id, b.owner_id::text AS owner_id,
  b.node_id::text AS node_id, b.bound_at, encode(b.installation_public_key, 'hex') AS pub_hex,
  b.hostname, b.revision, b.phase, encode(b.credential_hash, 'hex') AS hash_hex,
  b.attempt_id::text AS attempt_id, b.changed_at`;

const CHALLENGE_COLUMNS = `c.challenge_id::text AS challenge_id, c.install_id::text AS install_id,
  c.owner_id::text AS owner_id, c.sid::text AS sid, c.data_epoch::text AS data_epoch,
  c.receipt_store_id::text AS receipt_store_id, c.session_id::text AS session_id,
  c.client_msg_id, c.dispatch_seq::text AS dispatch_seq, c.run_id,
  c.stop_epoch::text AS stop_epoch, c.expected_revision,
  encode(c.nonce, 'hex') AS nonce_hex, encode(c.public_key_fingerprint, 'hex') AS fp_hex,
  c.context, encode(c.signing_bytes, 'hex') AS signing_hex, c.expires_at,
  c.consumed_at, c.invalidated_at, (c.expires_at > clock_timestamp()) AS unexpired`;

const RECEIPT_COLUMNS = `r.receipt_id::text AS receipt_id, r.challenge_id::text AS challenge_id,
  r.install_id::text AS install_id, r.owner_id::text AS owner_id,
  r.session_id::text AS session_id, r.client_msg_id,
  r.dispatch_seq::text AS dispatch_seq, r.run_id,
  r.receipt_store_id::text AS receipt_store_id,
  r.stop_epoch::text AS stop_epoch, r.stop_watermark::text AS stop_watermark,
  r.outcome, encode(r.evidence_digest, 'hex') AS digest_hex,
  r.submitted_sid::text AS submitted_sid, r.expected_revision, r.applied_at`;

function stopEvidenceError(
  statusCode: number,
  code: string,
  message: string,
  userMessage: string
): AppError {
  return new AppError({ statusCode, code, message, userMessage });
}

function notFoundError(): AppError {
  return stopEvidenceError(
    404,
    ErrorCode.NOT_FOUND,
    'Worker device or target input not found',
    '没有找到这台电脑的配对记录'
  );
}

function sha256Base64Url(input: Buffer): string {
  return createHash('sha256').update(input).digest('base64url');
}

function parseEvidenceDigest(value: string): Buffer | null {
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    const buf = Buffer.from(value, 'hex');
    return buf.length === 32 ? buf : null;
  }
  const buf = Buffer.from(value, 'base64url');
  return buf.length === 32 ? buf : null;
}

function assertActor(actor: WorkerDeviceActor): void {
  if (!actor.ownerId || !actor.sid || !actor.dataEpoch || !actor.permissionGeneration) {
    throw stopEvidenceError(
      401,
      WORKER_DEVICE_PAIRING_ERRORS.PAIRING_SESSION_FORBIDDEN,
      'Only an active owner desktop session may submit worker stop evidence',
      '请先在桌面端重新登录主人账号后再补交停工记录'
    );
  }
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export class WorkerDeviceStopEvidenceService {
  constructor(
    private readonly db: DbContext,
    private readonly connections: WorkerDeviceConnections = new WorkerDeviceConnections(),
    private readonly runtime?: WorkerDeviceStopEvidenceRuntime
  ) {}

  /** 两步入口判别：请求带 challengeId/signature 走提交，否则领取挑战。 */
  async handle(
    actor: WorkerDeviceActor,
    installId: string,
    body: unknown
  ): Promise<
    | { kind: 'challenge'; challenge: WorkerDeviceStopEvidenceChallengeResp }
    | { kind: 'receipt'; receipt: WorkerDeviceStopEvidenceReceiptResp }
  > {
    assertActor(actor);
    const normalized = installId.toLowerCase();
    const parsed = WorkerDeviceStopEvidenceReqSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: parsed.error.message,
        userMessage: '停工记录请求格式不正确，请核对字段后重试',
      });
    }
    const input = parsed.data;
    if ('challengeId' in input) {
      const receipt = await this.submitEvidence(actor, normalized, input);
      return { kind: 'receipt', receipt };
    }
    const challenge = await this.createChallenge(actor, normalized, input);
    return { kind: 'challenge', challenge };
  }

  private async assertOwnerDesktopActorTx(tx: DbTx, actor: WorkerDeviceActor): Promise<void> {
    const [sessionRow] = await tx.query<{
      device_type: string;
      revoked_at: Date | string | null;
      session_epoch: string | null;
      status: string;
      role: string;
      token_version: number;
      permission_base: string;
    }>(
      `SELECT s.device_type, s.revoked_at, s.data_epoch::text AS session_epoch,
              u.status, u.role, u.token_version, ps.generation::text AS permission_base
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         CROSS JOIN code_attention_permission_state ps
        WHERE s.id = $1::uuid AND s.user_id = $2::uuid AND ps.singleton = TRUE`,
      [actor.sid, actor.ownerId]
    );
    const [epochRow] = await tx.query<{ data_epoch: string }>(
      `SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton`
    );
    const permissionGeneration = sessionRow
      ? computePermissionGeneration(sessionRow.permission_base, Number(sessionRow.token_version))
      : null;
    if (
      !sessionRow ||
      sessionRow.device_type !== 'desktop' ||
      sessionRow.revoked_at !== null ||
      sessionRow.status !== 'active' ||
      sessionRow.role !== 'owner' ||
      !epochRow ||
      sessionRow.session_epoch !== epochRow.data_epoch ||
      epochRow.data_epoch !== actor.dataEpoch ||
      !permissionGeneration ||
      !actor.permissionGeneration ||
      permissionGeneration !== actor.permissionGeneration
    ) {
      throw stopEvidenceError(
        401,
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_SESSION_FORBIDDEN,
        'Owner desktop session changed or is stale before worker stop evidence',
        '登录状态已变化，请在桌面端重新登录后再补交停工记录'
      );
    }
  }

  private async lockActiveBindingTx(
    tx: DbTx,
    actor: WorkerDeviceActor,
    installId: string,
    expectedRevision: number,
    credential: string
  ): Promise<BindingRow> {
    const [binding] = await tx.query<BindingRow>(
      `SELECT ${BINDING_COLUMNS}
         FROM worker_device_bindings b
        WHERE b.install_id = $1::uuid
        FOR UPDATE`,
      [installId]
    );
    if (!binding || binding.owner_id !== actor.ownerId) throw notFoundError();
    if (binding.phase === 'revoked' || (binding.bound_at !== null && binding.node_id === null)) {
      throw stopEvidenceError(
        403,
        WORKER_DEVICE_PAIRING_ERRORS.WORKER_DEVICE_REVOKED,
        'Worker device binding is revoked or detached',
        '这台电脑已停用或需要主人重新配对，不能补交停工记录'
      );
    }
    if (binding.phase !== 'active' || !binding.node_id || !binding.hash_hex) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        'Worker device binding is not active',
        '这台电脑尚未完成配对确认，请先上线确认后再补交停工记录'
      );
    }
    if (binding.revision !== expectedRevision) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
        `Binding revision mismatch: expected ${binding.revision}, got ${expectedRevision}`,
        '设备状态已变化，请刷新当前版本后重试'
      );
    }
    const expectedHash = createHash('sha256').update(credential, 'utf8').digest();
    const storedHash = Buffer.from(binding.hash_hex, 'hex');
    if (storedHash.length !== expectedHash.length || !timingSafeEqual(storedHash, expectedHash)) {
      throw stopEvidenceError(
        403,
        WORKER_DEVICE_PAIRING_ERRORS.WORKER_DEVICE_CREDENTIAL_INVALID,
        'Worker device credential does not match the current binding',
        '设备凭证校验未通过，无法补交停工记录'
      );
    }
    return binding;
  }

  private async lockTargetTx(
    tx: DbTx,
    actor: WorkerDeviceActor,
    binding: BindingRow,
    input: {
      receiptStoreId: string;
      sessionId: string;
      clientMsgId: string;
      dispatchSeq: string;
      runId: string;
      stopEpoch?: string;
      outcome?: 'interrupted' | 'canceled';
    }
  ): Promise<{
    session: SessionRow;
    message: MessageRow;
    stopEpoch: string;
    knownRunId: string;
    run: RunRow | null;
  }> {
    const [session] = await tx.query<SessionRow>(
      `SELECT s.id::text AS id, s.project_id::text AS project_id,
              p.worker_node_id::text AS project_node_id, s.status, s.archived_at,
              s.dispatch_stop_epoch::text AS dispatch_stop_epoch,
              COALESCE(s.dispatch_stop_ack_epoch, 0)::text AS dispatch_stop_ack_epoch,
              s.dispatch_stop_run_id, s.active_dispatch_seq::text AS active_dispatch_seq,
              s.active_dispatch_client_msg_id, s.active_run_id,
              s.recovery_status, s.external_session_ref
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1::uuid
        FOR UPDATE OF s`,
      [input.sessionId]
    );
    if (
      !session ||
      session.archived_at !== null ||
      session.project_node_id !== binding.node_id
    ) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        'Target session is not associated with this worker device node',
        '这条停工记录不属于当前这台电脑，无法核对'
      );
    }
    const pendingEpoch = Number(session.dispatch_stop_epoch ?? 0);
    const ackEpoch = Number(session.dispatch_stop_ack_epoch ?? 0);
    if (!Number.isSafeInteger(pendingEpoch) || pendingEpoch <= 0 || pendingEpoch <= ackEpoch) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        'Target session has no pending stop version',
        '这条会话当前没有待核对的停工记录'
      );
    }
    const stopEpoch = String(pendingEpoch);
    if (input.stopEpoch !== undefined && input.stopEpoch !== stopEpoch) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        `Stop version mismatch: current ${stopEpoch}, got ${input.stopEpoch}`,
        '停止版本已变化，请重新核对停工记录'
      );
    }

    const [message] = await tx.query<MessageRow>(
      `SELECT m.id::text AS id, m.client_msg_id, m.sender_type,
              m.dispatch_seq::text AS dispatch_seq, m.dispatch_transport_state,
              m.dispatch_reservation_id, m.dispatch_stop_epoch::text AS dispatch_stop_epoch,
              m.dispatch_run_id, m.dispatch_receipt_store_id::text AS dispatch_receipt_store_id,
              m.dispatch_close_reason, m.origin_owner_id::text AS origin_owner_id,
              m.target_channel, m.target_node_id::text AS target_node_id,
              m.target_install_id::text AS target_install_id, m.target_revision,
              m.target_desktop_sid::text AS target_desktop_sid,
              m.target_login_generation::text AS target_login_generation
         FROM code_messages m
        WHERE m.code_session_id = $1::uuid AND m.client_msg_id = $2
        FOR UPDATE`,
      [input.sessionId, input.clientMsgId]
    );
    if (!message || !['user', 'owner'].includes(message.sender_type)) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        'Target input message not found',
        '没有找到这条原始输入，无法核对停工记录'
      );
    }
    if (
      message.target_channel !== 'desktop' ||
      message.target_install_id !== binding.install_id ||
      message.target_node_id !== binding.node_id
    ) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        'Target input is not owned by this desktop installation',
        '这条停工记录不属于当前这台电脑，不能由其他设备代交'
      );
    }
    if (
      message.dispatch_seq === null ||
      message.dispatch_seq !== input.dispatchSeq ||
      message.dispatch_receipt_store_id === null ||
      message.dispatch_receipt_store_id.toLowerCase() !== input.receiptStoreId.toLowerCase()
    ) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        'Target dispatch sequence or receipt store does not match the input',
        '派发序号、账本标识或原输入不匹配，无法核对停工记录'
      );
    }
    if (message.dispatch_close_reason === 'done' || message.dispatch_close_reason === 'error') {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_RESULT_MISMATCH,
        'Target input already has a successful or failed terminal result',
        '这条任务已有成功或失败结果，不能再补交停工记录'
      );
    }
    if (message.dispatch_close_reason === 'canceled' && input.outcome === 'interrupted') {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_RESULT_MISMATCH,
        'Canceled target cannot be reclassified as interrupted',
        '这条任务已按未启动取消，不能改记为已运行中断'
      );
    }

    const [runByInput] = await tx.query<RunRow>(
      `SELECT r.run_id, r.status, r.client_msg_id, r.dispatch_seq::text AS dispatch_seq,
              r.started_at, r.ended_at
         FROM code_turn_runs r
        WHERE r.code_session_id = $1::uuid AND r.client_msg_id = $2
        ORDER BY r.started_at DESC, r.id DESC
        LIMIT 1
        FOR UPDATE`,
      [input.sessionId, input.clientMsgId]
    );
    let run: RunRow | null = runByInput ?? null;
    const preAckState =
      message.dispatch_transport_state === 'call_pending' ||
      message.dispatch_transport_state === 'invoked' ||
      message.dispatch_transport_state === 'reserved' ||
      message.dispatch_transport_state === 'unstarted' ||
      message.dispatch_transport_state === 'not_called';
    // 待确认停止版本锁定的原运行优先；已 ack/落盘运行轮次的输入必须与其运行标识一致。
    const knownRunId =
      session.dispatch_stop_run_id ??
      message.dispatch_run_id ??
      run?.run_id ??
      (preAckState && !run ? input.runId : null);
    if (!knownRunId) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        'Target input has no server-associated run identity',
        '原任务尚未关联可核对的运行记录，无法补交停工记录'
      );
    }
    if (
      knownRunId !== input.runId ||
      (message.dispatch_run_id !== null && message.dispatch_run_id !== knownRunId) ||
      (run !== null && run.run_id !== knownRunId)
    ) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
        `Run identity mismatch: expected ${knownRunId}, got ${input.runId}`,
        '运行标识与服务器记录不一致，无法核对停工记录'
      );
    }
    if (!run) {
      const [runById] = await tx.query<RunRow>(
        `SELECT r.run_id, r.status, r.client_msg_id, r.dispatch_seq::text AS dispatch_seq,
                r.started_at, r.ended_at
           FROM code_turn_runs r
          WHERE r.code_session_id = $1::uuid AND r.run_id = $2
          FOR UPDATE`,
        [input.sessionId, knownRunId]
      );
      run = runById ?? null;
    }
    if (run && (run.status === 'done' || run.status === 'error')) {
      throw stopEvidenceError(
        409,
        WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_RESULT_MISMATCH,
        'Target run already completed successfully or with error',
        '原运行已有成功或失败结果，不能再补交停工记录'
      );
    }

    if (input.outcome === 'canceled') {
      // 仅在可确认尚未交给执行器时允许记未启动：已 ack/已产生运行轮次或已标记 invoked 都按可能已执行处理。
      const definitelyRan = Boolean(
        run || message.dispatch_transport_state === 'acknowledged'
      );
      if (definitelyRan) {
        throw stopEvidenceError(
          409,
          WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_RESULT_MISMATCH,
          'Cannot record canceled for an input with execution evidence',
          '这条任务已有执行痕迹，不能记为未启动；请核对后按中断提交'
        );
      }
    } else if (input.outcome === 'interrupted') {
      const canHaveRun = Boolean(
        run ||
          message.dispatch_run_id ||
          message.dispatch_transport_state === 'call_pending' ||
          message.dispatch_transport_state === 'invoked' ||
          message.dispatch_transport_state === 'acknowledged'
      );
      if (!canHaveRun) {
        throw stopEvidenceError(
          409,
          WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_RESULT_MISMATCH,
          'Cannot record interrupted for an input that was never handed off',
          '这条任务尚未交给本机执行，不能记为已运行中断'
        );
      }
    }
    return { session, message, stopEpoch, knownRunId, run };
  }

  private parseChallengeContext(row: ChallengeRow): WorkerDeviceStopEvidenceSigningContext | null {
    const parsed = WorkerDeviceStopEvidenceSigningContextSchema.safeParse(row.context);
    if (!parsed.success) return null;
    const context = parsed.data;
    const rebuilt = Buffer.from(buildStopEvidenceSigningMessage(context), 'utf8');
    if (rebuilt.toString('hex') !== row.signing_hex) return null;
    // 防御性核对：保存行指纹/随机数长度合法；上下文原文与保存 signing_bytes 逐字节一致。
    if (!row.fp_hex || row.fp_hex.length !== 64) return null;
    if (row.nonce_hex.length !== CHALLENGE_NONCE_BYTES * 2) return null;
    return context;
  }

  /** 核对挑战行与提交请求的静态绑定；返回从保存上下文重建的签名上下文。 */
  private verifyChallengeMatches(
    row: ChallengeRow,
    installId: string,
    actor: WorkerDeviceActor,
    input: WorkerDeviceStopEvidenceSubmitReq,
    expectedRunId: string,
    expectedStopEpoch: string,
    options?: { allowDifferentSid?: boolean }
  ): WorkerDeviceStopEvidenceSigningContext | null {
    const replayWithNewSid = options?.allowDifferentSid === true;
    if (
      row.install_id !== installId ||
      row.owner_id !== actor.ownerId ||
      (!replayWithNewSid && row.sid !== actor.sid) ||
      row.data_epoch !== actor.dataEpoch ||
      row.receipt_store_id.toLowerCase() !== input.receiptStoreId.toLowerCase() ||
      row.session_id !== input.sessionId ||
      row.client_msg_id !== input.clientMsgId ||
      row.dispatch_seq !== input.dispatchSeq ||
      row.run_id !== expectedRunId ||
      row.stop_epoch !== expectedStopEpoch ||
      row.expected_revision !== input.expectedRevision
    ) {
      return null;
    }
    const context = this.parseChallengeContext(row);
    if (!context) return null;
    if (
      context.version !== WORKER_DEVICE_PROTOCOL_VERSION ||
      context.purpose !== 'stopEvidence' ||
      context.service !== WORKER_DEVICE_HUB_SERVICE ||
      context.dataEpoch !== actor.dataEpoch ||
      context.ownerId !== actor.ownerId ||
      (replayWithNewSid ? context.sid !== row.sid : context.sid !== actor.sid) ||
      context.installId !== installId ||
      context.expectedRevision !== input.expectedRevision ||
      context.receiptStoreId.toLowerCase() !== input.receiptStoreId.toLowerCase() ||
      context.sessionId !== input.sessionId ||
      context.clientMsgId !== input.clientMsgId ||
      context.dispatchSeq !== input.dispatchSeq ||
      context.runId !== expectedRunId ||
      context.stopEpoch !== expectedStopEpoch
    ) {
      return null;
    }
    // 公钥指纹必须与保存的挑战指纹一致（原安装不可替换）。
    const fp = Buffer.from(row.fp_hex, 'hex').toString('base64url');
    if (context.publicKeyFingerprint !== fp) return null;
    return context;
  }

  private verifySubmissionSignature(
    context: WorkerDeviceStopEvidenceSigningContext,
    input: WorkerDeviceStopEvidenceSubmitReq,
    rawPublicKey: Buffer
  ): boolean {
    let submissionMessage: string;
    try {
      submissionMessage = buildStopEvidenceSubmissionMessage(context, {
        outcome: input.outcome,
        stopWatermark: input.stopWatermark,
        evidenceDigest: input.evidenceDigest,
      });
    } catch {
      return false;
    }
    const signature = Buffer.from(input.signature, 'base64url');
    return verifyInstallationProof(
      rawPublicKey,
      Buffer.from(submissionMessage, 'utf8'),
      signature
    );
  }

  private receiptResponse(
    row: ReceiptRow,
    alreadyApplied: boolean
  ): WorkerDeviceStopEvidenceReceiptResp {
    const evidenceDigest = Buffer.from(row.digest_hex, 'hex').toString('base64url');
    return WorkerDeviceStopEvidenceReceiptRespSchema.parse({
      applied: true,
      alreadyApplied,
      receiptId: row.receipt_id,
      challengeId: row.challenge_id,
      installId: row.install_id,
      sessionId: row.session_id,
      clientMsgId: row.client_msg_id,
      dispatchSeq: row.dispatch_seq,
      runId: row.run_id,
      stopEpoch: row.stop_epoch,
      stopWatermark: row.stop_watermark,
      outcome: row.outcome,
      evidenceDigest,
      appliedAt: toIso(row.applied_at),
    });
  }

  /** 第一步：只为已关联的待核对输入发独立 stopEvidence 用途一次性挑战。 */
  private async createChallenge(
    actor: WorkerDeviceActor,
    installId: string,
    input: z.infer<typeof WorkerDeviceStopEvidenceChallengeReqSchema>
  ): Promise<WorkerDeviceStopEvidenceChallengeResp> {
    return this.db.withTransaction(async (tx) => {
      await this.assertOwnerDesktopActorTx(tx, actor);
      const binding = await this.lockActiveBindingTx(
        tx,
        actor,
        installId,
        input.expectedRevision,
        input.credential
      );
      const target = await this.lockTargetTx(tx, actor, binding, {
        receiptStoreId: input.receiptStoreId,
        sessionId: input.sessionId,
        clientMsgId: input.clientMsgId,
        dispatchSeq: input.dispatchSeq,
        runId: input.runId,
      });
      const existingReceipt = await tx.query<{ receipt_id: string }>(
        `SELECT receipt_id::text AS receipt_id
           FROM worker_device_stop_evidence_receipts
          WHERE session_id = $1::uuid AND client_msg_id = $2 AND dispatch_seq = $3::bigint`,
        [input.sessionId, input.clientMsgId, input.dispatchSeq]
      );
      if (existingReceipt[0]) {
        throw stopEvidenceError(
          409,
          WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CONFLICT,
          'Stop evidence for this input was already recorded',
          '这条任务的停工记录已经提交过，请直接核对当前状态'
        );
      }
      const rawPublicKey = Buffer.from(binding.pub_hex, 'hex');
      if (rawPublicKey.length !== PUBLIC_KEY_BYTES) {
        throw stopEvidenceError(
          409,
          WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
          'Binding public key is malformed',
          '这台电脑的配对公钥无效，请重新配对'
        );
      }
      const nonce = randomBytes(CHALLENGE_NONCE_BYTES);
      const fingerprint = createHash('sha256').update(rawPublicKey).digest();
      const context: WorkerDeviceStopEvidenceSigningContext = {
        version: WORKER_DEVICE_PROTOCOL_VERSION,
        purpose: 'stopEvidence',
        nonce: nonce.toString('base64url'),
        service: WORKER_DEVICE_HUB_SERVICE,
        dataEpoch: actor.dataEpoch,
        ownerId: actor.ownerId,
        sid: actor.sid,
        installId,
        publicKeyFingerprint: sha256Base64Url(rawPublicKey),
        expectedRevision: binding.revision,
        receiptStoreId: input.receiptStoreId,
        sessionId: input.sessionId,
        clientMsgId: input.clientMsgId,
        dispatchSeq: input.dispatchSeq,
        runId: target.knownRunId,
        stopEpoch: target.stopEpoch,
      };
      const signingBytes = Buffer.from(buildStopEvidenceSigningMessage(context), 'utf8');
      const challengeId = randomUUID();
      const [inserted] = await tx.query<{ expires_at: Date | string }>(
        `INSERT INTO worker_device_stop_evidence_challenges
           (challenge_id, install_id, owner_id, sid, data_epoch, receipt_store_id,
            session_id, client_msg_id, dispatch_seq, run_id, stop_epoch, expected_revision,
            nonce, public_key_fingerprint, context, signing_bytes, expires_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
                 $7::uuid, $8, $9::bigint, $10, $11::bigint, $12,
                 decode($13, 'hex'), decode($14, 'hex'), $15::jsonb, decode($16, 'hex'),
                 clock_timestamp() + ($17 * interval '1 second'))
         RETURNING expires_at`,
        [
          challengeId,
          installId,
          actor.ownerId,
          actor.sid,
          actor.dataEpoch,
          input.receiptStoreId,
          input.sessionId,
          input.clientMsgId,
          input.dispatchSeq,
          target.knownRunId,
          target.stopEpoch,
          binding.revision,
          nonce.toString('hex'),
          fingerprint.toString('hex'),
          JSON.stringify(context),
          signingBytes.toString('hex'),
          STOP_EVIDENCE_CHALLENGE_TTL_SECONDS,
        ]
      );
      return WorkerDeviceStopEvidenceChallengeRespSchema.parse({
        challengeId,
        installId,
        expectedRevision: binding.revision,
        receiptStoreId: input.receiptStoreId,
        sessionId: input.sessionId,
        clientMsgId: input.clientMsgId,
        dispatchSeq: input.dispatchSeq,
        runId: target.knownRunId,
        stopEpoch: target.stopEpoch,
        stopWatermark: target.stopEpoch,
        signingBytes: encodeStopEvidenceSigningBytes(context),
        expiresAt: toIso(inserted!.expires_at),
      });
    });
  }

  /** 第二步：验签后原子消费挑战、写回执并按精确原输入封口。 */
  private async submitEvidence(
    actor: WorkerDeviceActor,
    installId: string,
    input: WorkerDeviceStopEvidenceSubmitReq
  ): Promise<WorkerDeviceStopEvidenceReceiptResp> {
    try {
      return await this.db.withTransaction(async (tx) => {
        await this.assertOwnerDesktopActorTx(tx, actor);
        const binding = await this.lockActiveBindingTx(
          tx,
          actor,
          installId,
          input.expectedRevision,
          input.credential
        );
        const rawPublicKey = Buffer.from(binding.pub_hex, 'hex');
        if (rawPublicKey.length !== PUBLIC_KEY_BYTES) {
          throw stopEvidenceError(
            409,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
            'Binding public key is malformed',
            '这台电脑的配对公钥无效，请重新配对'
          );
        }
        const digestBytes = parseEvidenceDigest(input.evidenceDigest);
        if (!digestBytes) {
          throw stopEvidenceError(
            400,
            ErrorCode.VALIDATION_ERROR,
            'Evidence digest is not a valid 32-byte digest',
            '停工证据摘要格式不正确，请重新提交'
          );
        }
        const [existingReceipt] = await tx.query<ReceiptRow>(
          `SELECT ${RECEIPT_COLUMNS}
             FROM worker_device_stop_evidence_receipts r
            WHERE r.session_id = $1::uuid AND r.client_msg_id = $2 AND r.dispatch_seq = $3::bigint
            FOR UPDATE`,
          [input.sessionId, input.clientMsgId, input.dispatchSeq]
        );
        if (existingReceipt) {
          // 重复提交/查询：只接受同一挑战与完全相同回执；不重新打开停止门，也不改写原正文。
          const [priorChallenge] = await tx.query<ChallengeRow>(
            `SELECT ${CHALLENGE_COLUMNS}
               FROM worker_device_stop_evidence_challenges c
              WHERE c.challenge_id = $1::uuid`,
            [input.challengeId]
          );
          if (!priorChallenge) {
            throw stopEvidenceError(
              409,
              WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CONFLICT,
              'A different stop evidence receipt already exists for this input',
              '这条任务的停工记录已存在且内容不同，不能覆盖'
            );
          }
          // 重复查询只要求同主人当前有效桌面 sid + 原安装公钥/凭证；挑战仍绑定原提交 sid。
          const context = this.verifyChallengeMatches(
            priorChallenge,
            installId,
            actor,
            input,
            existingReceipt.run_id,
            existingReceipt.stop_epoch,
            { allowDifferentSid: true }
          );
          if (!context || !this.verifySubmissionSignature(context, input, rawPublicKey)) {
            throw stopEvidenceError(
              409,
              WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CONFLICT,
              'A different stop evidence receipt already exists for this input',
              '这条任务的停工记录已存在且内容不同，不能覆盖'
            );
          }
          const exactReplay =
            existingReceipt.challenge_id === input.challengeId &&
            existingReceipt.install_id === installId &&
            existingReceipt.owner_id === actor.ownerId &&
            existingReceipt.receipt_store_id.toLowerCase() === input.receiptStoreId.toLowerCase() &&
            existingReceipt.run_id === input.runId &&
            existingReceipt.stop_epoch === input.stopEpoch &&
            existingReceipt.stop_watermark === input.stopWatermark &&
            existingReceipt.outcome === input.outcome &&
            existingReceipt.digest_hex === digestBytes.toString('hex');
          if (!exactReplay) {
            throw stopEvidenceError(
              409,
              WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CONFLICT,
              'A different stop evidence receipt already exists for this input',
              '这条任务的停工记录已存在且内容不同，不能覆盖'
            );
          }
          return this.receiptResponse(existingReceipt, true);
        }

        // 先按目标输入锁会话/消息/运行；错误设备或错误原输入在验签前即拒绝且不产生写入。
        const target = await this.lockTargetTx(tx, actor, binding, input);
        if (input.stopWatermark !== target.stopEpoch) {
          throw stopEvidenceError(
            409,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
            'Stop watermark does not match the pending stop version',
            '停工账本水位与服务端待确认版本不一致，请先核对原账本'
          );
        }
        const [challengeRow] = await tx.query<ChallengeRow>(
          `SELECT ${CHALLENGE_COLUMNS}
             FROM worker_device_stop_evidence_challenges c
            WHERE c.challenge_id = $1::uuid
            FOR UPDATE`,
          [input.challengeId]
        );
        if (!challengeRow) {
          throw stopEvidenceError(
            409,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CHALLENGE_INVALID,
            'Stop evidence challenge not found',
            '停工挑战无效或已过期，请重新领取挑战'
          );
        }
        const context = this.verifyChallengeMatches(
          challengeRow,
          installId,
          actor,
          input,
          target.knownRunId,
          target.stopEpoch
        );
        if (!context) {
          throw stopEvidenceError(
            409,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CHALLENGE_INVALID,
            'Stop evidence challenge does not match the current request',
            '停工挑战与当前请求不匹配，请重新领取挑战'
          );
        }
        const fingerprint = createHash('sha256').update(rawPublicKey).digest('hex');
        if (challengeRow.fp_hex !== fingerprint) {
          throw stopEvidenceError(
            403,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_PROOF_INVALID,
            'Stop evidence challenge does not belong to the original installation key',
            '停工证据不是由原安装密钥提交的，无法核对'
          );
        }
        if (!this.verifySubmissionSignature(context, input, rawPublicKey)) {
          throw stopEvidenceError(
            403,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_PROOF_INVALID,
            'Stop evidence signature verification failed',
            '停工记录签名校验未通过，无法核对'
          );
        }
        if (
          challengeRow.consumed_at !== null ||
          challengeRow.invalidated_at !== null ||
          challengeRow.unexpired === false
        ) {
          throw stopEvidenceError(
            409,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CHALLENGE_INVALID,
            'Stop evidence challenge was expired, consumed, or invalidated',
            '停工挑战已过期或已使用，请重新领取挑战'
          );
        }
        // 挑战核销与回执写入必须在同一事务；先原子核销再封口，任何后续失败整体回滚。
        const consumed = await tx.query<{ challenge_id: string }>(
          `UPDATE worker_device_stop_evidence_challenges c
              SET consumed_at = clock_timestamp()
            WHERE c.challenge_id = $1::uuid
              AND c.consumed_at IS NULL
              AND c.invalidated_at IS NULL
              AND c.expires_at > clock_timestamp()
            RETURNING c.challenge_id::text AS challenge_id`,
          [input.challengeId]
        );
        if (!consumed[0]) {
          throw stopEvidenceError(
            409,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CHALLENGE_INVALID,
            'Stop evidence challenge was consumed concurrently or expired',
            '停工挑战已过期或已使用，请重新领取挑战'
          );
        }
        const receiptId = randomUUID();
        const [receipt] = await tx.query<ReceiptRow>(
          `INSERT INTO worker_device_stop_evidence_receipts
             (receipt_id, challenge_id, install_id, owner_id, session_id, client_msg_id,
              dispatch_seq, run_id, receipt_store_id, stop_epoch, stop_watermark, outcome,
              evidence_digest, submitted_sid, expected_revision)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6,
                   $7::bigint, $8, $9::uuid, $10::bigint, $11::bigint, $12,
                   $13, $14::uuid, $15)
           RETURNING receipt_id::text AS receipt_id, challenge_id::text AS challenge_id,
                     install_id::text AS install_id, owner_id::text AS owner_id,
                     session_id::text AS session_id, client_msg_id,
                     dispatch_seq::text AS dispatch_seq, run_id,
                     receipt_store_id::text AS receipt_store_id,
                     stop_epoch::text AS stop_epoch, stop_watermark::text AS stop_watermark,
                     outcome, encode(evidence_digest, 'hex') AS digest_hex,
                     submitted_sid::text AS submitted_sid, expected_revision, applied_at`,
          [
            receiptId,
            input.challengeId,
            installId,
            actor.ownerId,
            input.sessionId,
            input.clientMsgId,
            input.dispatchSeq,
            target.knownRunId,
            input.receiptStoreId,
            target.stopEpoch,
            input.stopWatermark,
            input.outcome,
            digestBytes,
            actor.sid,
            binding.revision,
          ]
        );

        // 封口原输入：保留正文、原键与派发序号；成功/失败终态绝不改写。
        if (input.outcome === 'interrupted') {
          await tx.query(
            `UPDATE code_messages
                SET dispatch_close_reason = 'interrupted',
                    dispatch_reservation_id = NULL,
                    dispatch_changed_at = NOW()
              WHERE code_session_id = $1::uuid AND client_msg_id = $2
                AND (dispatch_close_reason IS NULL OR dispatch_close_reason = 'interrupted')`,
            [input.sessionId, input.clientMsgId]
          );
          if (target.run) {
            await tx.query(
              `UPDATE code_turn_runs
                  SET status = 'interrupted', ended_at = COALESCE(ended_at, NOW())
                WHERE code_session_id = $1::uuid AND run_id = $2
                  AND status IN ('running', 'waiting_approval', 'waiting_question', 'interrupted', 'aborted')`,
              [input.sessionId, target.knownRunId]
            );
          }
        } else {
          await tx.query(
            `UPDATE code_messages
                SET dispatch_close_reason = 'canceled',
                    dispatch_reservation_id = NULL,
                    dispatch_transport_state = CASE
                      WHEN dispatch_transport_state IN ('reserved', 'unstarted', 'call_pending', 'invoked')
                        THEN 'not_called'
                      ELSE dispatch_transport_state
                    END,
                    dispatch_changed_at = NOW()
              WHERE code_session_id = $1::uuid AND client_msg_id = $2
                AND (dispatch_close_reason IS NULL OR dispatch_close_reason IN ('canceled', 'interrupted'))`,
            [input.sessionId, input.clientMsgId]
          );
        }

        // 结清精确原输入的停止门禁：ack 推进到本题停止版本，保留正文与恢复状态。
        const [settled] = await tx.query<{ id: string }>(
          `UPDATE code_sessions s
              SET dispatch_stop_ack_epoch = $2::bigint,
                  dispatch_stop_run_id = NULL,
                  active_dispatch_seq = CASE WHEN s.active_dispatch_client_msg_id = $3 THEN NULL ELSE s.active_dispatch_seq END,
                  active_dispatch_client_msg_id = CASE WHEN s.active_dispatch_client_msg_id = $3 THEN NULL ELSE s.active_dispatch_client_msg_id END,
                  active_run_id = CASE WHEN s.active_run_id = $4 OR s.active_dispatch_client_msg_id = $3 THEN NULL ELSE s.active_run_id END,
                  status = CASE WHEN s.status = 'interrupted_offline'
                                     AND s.recovery_status = 'none'
                                     AND s.external_session_ref IS NULL
                                  THEN 'idle' ELSE s.status END,
                  updated_at = NOW()
            WHERE s.id = $1::uuid
              AND s.dispatch_stop_epoch = $2::bigint
              AND COALESCE(s.dispatch_stop_ack_epoch, 0) < s.dispatch_stop_epoch
            RETURNING s.id::text AS id`,
          [input.sessionId, target.stopEpoch, input.clientMsgId, target.knownRunId]
        );
        if (!settled) {
          throw stopEvidenceError(
            409,
            WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_TARGET_INVALID,
            'Session stop gate changed while applying stop evidence',
            '停止版本已变化，请重新核对停工记录'
          );
        }
        return this.receiptResponse(receipt!, false);
      });
    } catch (error) {
      if (isUniqueViolationError(error)) {
        throw stopEvidenceError(
          409,
          WORKER_DEVICE_ERROR_CODES.STOP_EVIDENCE_CONFLICT,
          'Stop evidence receipt conflicted with an existing record',
          '这条任务的停工记录已存在，请核对当前状态'
        );
      }
      throw error;
    }
  }
}
