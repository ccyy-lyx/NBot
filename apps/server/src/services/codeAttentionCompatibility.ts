/**
 * M2 S21 收件箱兼容层（apps/server）
 * 职责：识别旧端兼容模式、维护与发布每主人每代固定检查点、按检查点提供旧端同一版清单/计数、
 * 校验授权/归档截止/到期并立即废弃失权视图、合并连续更新的最高版本并保留最老未释放提交时点。
 * 本文件仅处理服务端；外部帧仍只携带旧端必需字段，内部元数据不进入线上 payload。
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  ATTENTION_CLIENT_PROTOCOL,
  ATTENTION_CLIENT_PROTOCOL_HEADER,
  ATTENTION_COMPAT_ERRORS,
  ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS,
  ErrorCode,
  type CodeAttentionCountsDto,
  type CodeAttentionEventDto,
  type CodeAttentionGroupDto,
  type CodeAttentionListDto,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import {
  issueAttentionWatermarkTx,
  readDataEpoch,
  resolveProtocolSigningSecret,
  type AttentionProtocolActor,
  type AttentionWatermarkDto,
} from './codeAttentionProtocol.js';
import { issueAttentionPageProofTx } from './codeAttentionVisits.js';

/** 旧端有界快照上限：仅覆盖旧 Hook 首屏/常用分页，不复制全历史。 */
export const LEGACY_SNAPSHOT_EVENT_LIMIT = 200;
export const LEGACY_SNAPSHOT_GROUP_LIMIT = 100;
export const LEGACY_SNAPSHOT_GROUP_ITEM_LIMIT = 50;
/** 旧端游标最长 10 分钟且仍受检查点版本约束；检查点换代后旧游标固定 409。 */
export const LEGACY_CURSOR_SAFETY_MS = 10 * 60_000;
const LEGACY_CURSOR_PREFIX = 'attnlegacycursor1';

export interface LegacySnapshotData {
  v: 1;
  revision: string;
  quiet: boolean;
  counts: CodeAttentionCountsDto;
  pending: CodeAttentionEventDto[];
  recent: CodeAttentionGroupDto[];
  ignored: CodeAttentionEventDto[];
  dataEpoch: string;
  permissionGeneration: string;
  capturedAt: string;
  /** 本版最早未释放提交时点（写入事务时点），与最高观察到版本一起随快照持久保存供观测。 */
  committedAt?: string;
  observedSourceVersion?: string;
  truncated: {
    pending: boolean;
    ignored: boolean;
    recent: boolean;
    recentItems: boolean;
  };
}

export interface LegacyCheckpointMeta {
  committedAt?: string;
  observedSourceVersion?: string;
}

export interface LegacyCheckpointDeliveryHub {
  isDeliveryOpen(): boolean;
  sendLegacyAttentionCheckpoint(
    userId: string,
    payload: { revision: string; affectedIds: string[]; refetchAll: boolean; dataEpoch: string }
  ): void;
}

export interface LegacyCompatibilityDeps {
  buildSnapshot(ownerId: string): Promise<LegacySnapshotData>;
  /** 每次旧端读取都独立核验授权、归档截止、到期与会话来源资格；失效返回 false 立即废弃旧快照。 */
  validateSnapshot(ownerId: string, snapshot: LegacySnapshotData): Promise<boolean>;
}

interface CheckpointRow extends Record<string, unknown> {
  owner_user_id: string;
  data_epoch: string;
  legacy_mode: boolean;
  revision: string;
  published_at: string;
  valid_until: string;
  published_at_ms: string;
  valid_until_ms: string;
  now_ms?: string;
  snapshot: unknown;
  snapshot_digest: string | null;
}

interface CheckpointView {
  revision: string;
  quiet: boolean;
  counts: CodeAttentionCountsDto;
  pending: CodeAttentionEventDto[];
  recent: CodeAttentionGroupDto[];
  ignored: CodeAttentionEventDto[];
  dataEpoch: string;
  snapshot: LegacySnapshotData;
  publishedAtMs: number;
  validUntilMs: number;
}

interface PendingChangeEntry {
  revision: string;
  committedAt: string;
  committedAtMs: number;
  observedSourceVersion: string;
  affectedIds: string[];
  refetchAll: boolean;
  dataEpoch: string;
}

interface PendingRelease {
  entries: PendingChangeEntry[];
  timer: ReturnType<typeof setTimeout> | null;
  publishing: boolean;
}

interface CursorPayload {
  v: 1;
  ownerId: string;
  scope: string;
  revision: string;
  offset: number;
  exp: number;
}

function staleCursorError(): AppError {
  return new AppError({
    statusCode: 409, code: 'ATTENTION_CURSOR_STALE',
    message: 'Attention snapshot has changed', userMessage: '收件箱已更新，请重新打开列表',
  });
}

function missingError(): AppError {
  return new AppError({
    statusCode: 404, code: ErrorCode.NOT_FOUND,
    message: 'Attention resource not found', userMessage: '未找到该收件箱事项或会话',
  });
}

/** 递归按键排序生成规范 JSON；JSONB 回读顺序与写入对象顺序不同，摘要必须基于规范形式。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>).sort()
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

function digestSnapshot(snapshot: unknown): string {
  return createHash('sha256').update(canonicalJson(snapshot), 'utf8').digest('hex');
}

/** 读取当前协议能力头：只有显式携带当前协议标记的请求才绕过旧端检查点。 */
export function isCurrentAttentionProtocol(headers: Record<string, unknown> | undefined): boolean {
  if (!headers) return false;
  const raw = headers[ATTENTION_CLIENT_PROTOCOL_HEADER];
  const values = Array.isArray(raw) ? raw : [raw];
  return values.some((value) => typeof value === 'string'
    && value.split(',').map((part) => part.trim()).includes(String(ATTENTION_CLIENT_PROTOCOL)));
}

/** 当前主人是否已登记旧端兼容模式（仅对当前数据代的记录生效）。 */
export async function isLegacyAttentionOwner(db: DbContext, ownerId: string): Promise<boolean> {
  try {
    const rows = await db.query<{ legacy_mode: boolean }>(
      `SELECT c.legacy_mode
         FROM code_attention_legacy_checkpoints c
         JOIN backup_restore_data_epoch b ON b.singleton
        WHERE c.owner_user_id = $1 AND c.data_epoch = b.data_epoch AND c.legacy_mode = TRUE
        LIMIT 1`,
      [ownerId]
    );
    return rows.length > 0;
  } catch {
    // 迁移尚未应用或旧库启动时不把普通请求误判为旧端。
    return false;
  }
}

/** 固定节拍发布与检查点服务。 */
export class CodeAttentionCompatibilityService {
  private readonly db: DbContext;
  private readonly hub: LegacyCheckpointDeliveryHub;
  private readonly deps: LegacyCompatibilityDeps;
  private readonly pending = new Map<string, PendingRelease>();
  private readonly ownerLocks = new Map<string, Promise<void>>();
  private readonly lastPublishAtMs = new Map<string, number>();
  private paused = false;
  private closed = false;
  private inFlightPublish = new Set<Promise<void>>();

  constructor(db: DbContext, hub: LegacyCheckpointDeliveryHub, deps: LegacyCompatibilityDeps) {
    this.db = db;
    this.hub = hub;
    this.deps = deps;
  }

  public start(): void {
    this.paused = false;
    this.closed = false;
  }

  public async pauseAndDrain(): Promise<void> {
    this.paused = true;
    for (const state of this.pending.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
    }
    this.pending.clear();
    while (this.inFlightPublish.size) {
      await Promise.allSettled([...this.inFlightPublish]);
    }
  }

  public resumeAfterRestore(): void {
    this.paused = false;
    this.pending.clear();
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.paused = true;
    for (const state of this.pending.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
    }
    this.pending.clear();
    while (this.inFlightPublish.size) {
      await Promise.allSettled([...this.inFlightPublish]);
    }
  }

  /** 旧协议操作被保护版观察到：登记主人当前代为旧端兼容模式并清理旧代检查点。 */
  public async markLegacyClient(ownerId: string): Promise<void> {
    const [owner] = await this.db.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE id = $1 AND role = 'owner' AND status = 'active'`,
      [ownerId]
    );
    if (!owner) return;
    const epoch = await readDataEpoch(this.db);
    // 旧 read 的固定 422 无业务查询/事务副作用；兼容模式标记只写派生控制记录，不触达事项、版本或信号。
    await this.db.query(
      `DELETE FROM code_attention_legacy_checkpoints
        WHERE owner_user_id = $1 AND data_epoch <> $2::uuid`,
      [ownerId, epoch]
    );
    await this.db.query(
      `INSERT INTO code_attention_legacy_checkpoints
         (owner_user_id, data_epoch, legacy_mode, updated_at)
       VALUES ($1, $2::uuid, TRUE, NOW())
       ON CONFLICT (owner_user_id, data_epoch) DO UPDATE SET
         legacy_mode = TRUE, updated_at = NOW()`,
      [ownerId, epoch]
    );
  }

  private async withOwnerLock<T>(ownerId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.ownerLocks.get(ownerId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.ownerLocks.set(ownerId, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      void tail.then(() => {
        if (this.ownerLocks.get(ownerId) === tail) this.ownerLocks.delete(ownerId);
      });
    }
  }

  private async loadCheckpointRow(ownerId: string, epoch: string): Promise<CheckpointRow | null> {
    const [row] = await this.db.query<CheckpointRow>(
      `SELECT owner_user_id::text AS owner_user_id, data_epoch::text AS data_epoch, legacy_mode,
              revision::text AS revision,
              to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS published_at,
              to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_until,
              (EXTRACT(EPOCH FROM published_at) * 1000)::bigint::text AS published_at_ms,
              (EXTRACT(EPOCH FROM valid_until) * 1000)::bigint::text AS valid_until_ms,
              (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint::text AS now_ms,
              snapshot, snapshot_digest
         FROM code_attention_legacy_checkpoints
        WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
      [ownerId, epoch]
    );
    return row ?? null;
  }

  private parseSnapshotRow(row: CheckpointRow): LegacySnapshotData | null {
    if (!row.snapshot || typeof row.snapshot !== 'object' || Array.isArray(row.snapshot)) return null;
    if (!row.snapshot_digest) return null;
    if (digestSnapshot(row.snapshot) !== row.snapshot_digest) return null;
    const snapshot = row.snapshot as LegacySnapshotData;
    if (snapshot.v !== 1 || typeof snapshot.revision !== 'string' || snapshot.dataEpoch !== row.data_epoch) {
      return null;
    }
    return snapshot;
  }

  private toView(row: CheckpointRow, snapshot: LegacySnapshotData): CheckpointView {
    return {
      revision: snapshot.revision,
      quiet: snapshot.quiet,
      counts: snapshot.counts,
      pending: snapshot.pending,
      recent: snapshot.recent,
      ignored: snapshot.ignored,
      dataEpoch: snapshot.dataEpoch,
      snapshot,
      publishedAtMs: Number(row.published_at_ms),
      validUntilMs: Number(row.valid_until_ms),
    };
  }

  private async upsertCheckpoint(
    ownerId: string,
    snapshot: LegacySnapshotData,
    legacyMode = true
  ): Promise<CheckpointView> {
    const digest = digestSnapshot(snapshot);
    const [row] = await this.db.query<CheckpointRow>(
      `INSERT INTO code_attention_legacy_checkpoints
         (owner_user_id, data_epoch, legacy_mode, revision, published_at, valid_until,
          snapshot, snapshot_digest, updated_at)
       VALUES ($1, $2::uuid, $3, $4::bigint, clock_timestamp(),
               clock_timestamp() + make_interval(secs => $5::double precision),
               $6::jsonb, $7, NOW())
       ON CONFLICT (owner_user_id, data_epoch) DO UPDATE SET
         legacy_mode = EXCLUDED.legacy_mode,
         revision = EXCLUDED.revision,
         published_at = EXCLUDED.published_at,
         valid_until = EXCLUDED.valid_until,
         snapshot = EXCLUDED.snapshot,
         snapshot_digest = EXCLUDED.snapshot_digest,
         updated_at = NOW()
       RETURNING owner_user_id::text AS owner_user_id, data_epoch::text AS data_epoch, legacy_mode,
         revision::text AS revision,
         to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS published_at,
         to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_until,
         (EXTRACT(EPOCH FROM published_at) * 1000)::bigint::text AS published_at_ms,
         (EXTRACT(EPOCH FROM valid_until) * 1000)::bigint::text AS valid_until_ms,
         snapshot, snapshot_digest`,
      [
        ownerId, snapshot.dataEpoch, legacyMode, snapshot.revision,
        ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS / 1000, JSON.stringify(snapshot), digest,
      ]
    );
    if (!row) throw new Error('Failed to persist legacy attention checkpoint');
    this.lastPublishAtMs.set(ownerId, Number(row.published_at_ms));
    return this.toView(row, snapshot);
  }

  private async buildAndPersist(
    ownerId: string,
    options: { legacyMode: boolean; committedAt?: string; observedSourceVersion?: string; notify?: boolean }
  ): Promise<CheckpointView> {
    const previous = await this.currentEpochAndPrevious(ownerId);
    const built = await this.deps.buildSnapshot(ownerId);
    const snapshot: LegacySnapshotData = {
      ...built,
      ...(options.committedAt ? { committedAt: options.committedAt } : {}),
      ...(options.observedSourceVersion ? { observedSourceVersion: options.observedSourceVersion } : {}),
    };
    const view = await this.upsertCheckpoint(ownerId, snapshot, options.legacyMode);
    if (
      options.notify !== false &&
      previous &&
      previous.revision !== snapshot.revision &&
      this.hub.isDeliveryOpen() &&
      !this.paused && !this.closed
    ) {
      this.hub.sendLegacyAttentionCheckpoint(ownerId, {
        revision: snapshot.revision,
        affectedIds: [],
        refetchAll: true,
        dataEpoch: snapshot.dataEpoch,
      });
    }
    return view;
  }

  private async currentEpochAndPrevious(ownerId: string): Promise<LegacySnapshotData | null> {
    const epoch = await readDataEpoch(this.db);
    const row = await this.loadCheckpointRow(ownerId, epoch);
    if (!row) return null;
    return this.parseSnapshotRow(row);
  }

  /** 旧端读取：有效检查点窗口内读同一旧清单/计数；授权/归档/到期失效则立即重建。 */
  private async ensureReadableCheckpoint(ownerId: string): Promise<CheckpointView> {
    if (this.closed) throw new Error('Attention compatibility service is closed');
    return this.withOwnerLock(ownerId, async () => {
      const epoch = await readDataEpoch(this.db);
      const row = await this.loadCheckpointRow(ownerId, epoch);
      const nowMs = row?.now_ms ? Number(row.now_ms) : Date.now();
      if (row?.legacy_mode && row.snapshot && row.snapshot_digest) {
        const snapshot = this.parseSnapshotRow(row);
        if (snapshot && row.valid_until_ms && Number(row.valid_until_ms) > nowMs) {
          const valid = await this.deps.validateSnapshot(ownerId, snapshot);
          if (valid) {
            this.lastPublishAtMs.set(ownerId, Number(row.published_at_ms));
            return this.toView(row, snapshot);
          }
        }
      }
      const pending = this.drainPendingEntries(ownerId);
      const oldest = pending.length ? pending[0] : null;
      const observed = pending.reduce(
        (max, entry) => (BigInt(entry.revision) > BigInt(max) ? entry.revision : max),
        pending[0]?.revision ?? '0'
      );
      return this.buildAndPersist(ownerId, {
        legacyMode: true,
        committedAt: oldest?.committedAt,
        observedSourceVersion: observed !== '0' ? observed : undefined,
        notify: Boolean(row?.snapshot),
      });
    });
  }

  private drainPendingEntries(ownerId: string): PendingChangeEntry[] {
    const state = this.pending.get(ownerId);
    if (!state) return [];
    const entries = state.entries.sort((left, right) => {
      const a = BigInt(left.revision);
      const b = BigInt(right.revision);
      return a < b ? -1 : a > b ? 1 : 0;
    });
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.entries = [];
    return entries;
  }

  /** 接收内部提交后的失效信号；仅对旧端连接在固定节拍合并发布最高版本与最老未释放时点。 */
  public queueLegacyChange(
    ownerId: string,
    change: {
      revision: string; affectedIds: string[]; refetchAll: boolean; dataEpoch?: string;
    },
    meta: LegacyCheckpointMeta = {}
  ): void {
    if (this.paused || this.closed) return;
    if (!/^\d{1,19}$/.test(String(change.revision))) return;
    const committedAt = typeof meta.committedAt === 'string' && meta.committedAt ? meta.committedAt : new Date().toISOString();
    const committedAtMs = Number.isFinite(Date.parse(committedAt)) ? Date.parse(committedAt) : Date.now();
    const entry: PendingChangeEntry = {
      revision: String(change.revision),
      committedAt,
      committedAtMs,
      observedSourceVersion: typeof meta.observedSourceVersion === 'string' && meta.observedSourceVersion
        ? meta.observedSourceVersion : String(change.revision),
      affectedIds: [...change.affectedIds],
      refetchAll: Boolean(change.refetchAll),
      dataEpoch: change.dataEpoch ?? '',
    };
    let state = this.pending.get(ownerId);
    if (!state) {
      state = { entries: [], timer: null, publishing: false };
      this.pending.set(ownerId, state);
    }
    state.entries.push(entry);
    if (!state.publishing && !state.timer) this.scheduleOwner(ownerId);
  }

  private scheduleOwner(ownerId: string): void {
    const state = this.pending.get(ownerId);
    if (!state || state.timer || state.publishing || this.paused || this.closed) return;
    if (!state.entries.length) return;
    const last = this.lastPublishAtMs.get(ownerId);
    const dueAt = last === undefined ? Date.now() : last + ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS;
    const delay = Math.max(0, dueAt - Date.now());
    state.timer = setTimeout(() => {
      const current = this.pending.get(ownerId);
      if (current) current.timer = null;
      const task = this.publishOwner(ownerId);
      this.inFlightPublish.add(task);
      void task.finally(() => { this.inFlightPublish.delete(task); });
    }, delay);
    state.timer.unref?.();
  }

  private async publishOwner(ownerId: string): Promise<void> {
    const state = this.pending.get(ownerId);
    if (!state || this.paused || this.closed || state.publishing) return;
    if (!state.entries.length) { this.pending.delete(ownerId); return; }
    if (!this.hub.isDeliveryOpen()) {
      // 维护/暂停期间不发布旧帧；恢复后由重新连接与读取建立新检查点。
      return;
    }
    state.publishing = true;
    try {
      await this.withOwnerLock(ownerId, async () => {
        if (this.paused || this.closed) return;
        const currentState = this.pending.get(ownerId);
        if (!currentState || !currentState.entries.length) return;
        const batch = [...currentState.entries].sort((left, right) => {
          const a = BigInt(left.revision);
          const b = BigInt(right.revision);
          return a < b ? -1 : a > b ? 1 : 0;
        });
        const maxRevision = batch.reduce(
          (max, entry) => (BigInt(entry.revision) > BigInt(max) ? entry.revision : max),
          batch[0]!.revision
        );
        const oldest = batch.reduce(
          (min, entry) => (entry.committedAtMs < min.committedAtMs ? entry : min), batch[0]!
        );
        const observed = batch.reduce(
          (max, entry) => (BigInt(entry.observedSourceVersion) > BigInt(max) ? entry.observedSourceVersion : max),
          batch[0]!.observedSourceVersion
        );
        const affectedSet = new Set<string>();
        let refetchAll = false;
        for (const entry of batch) {
          if (entry.refetchAll) refetchAll = true;
          for (const id of entry.affectedIds) affectedSet.add(id);
        }
        const affectedIds = [...affectedSet];
        const full = refetchAll || affectedIds.length > 100;
        const epoch = await readDataEpoch(this.db);
        const previousRow = await this.loadCheckpointRow(ownerId, epoch);
        const previous = previousRow ? this.parseSnapshotRow(previousRow) : null;
        // 先冻结本批待发布内容；构建期间新到的更高版本留在队列进入下一轮。
        currentState.entries = currentState.entries.filter((entry) =>
          BigInt(entry.revision) > BigInt(maxRevision)
        ).sort((left, right) => (BigInt(left.revision) < BigInt(right.revision) ? -1 : 1));
        const built = await this.deps.buildSnapshot(ownerId);
        if (this.paused || this.closed) return;
        const snapshot: LegacySnapshotData = {
          ...built,
          committedAt: oldest.committedAt,
          observedSourceVersion: observed,
        };
        // 若构建期间已有更高版本写入，构建快照可能已包含它们；以快照实际版本为准推进。
        const view = await this.upsertCheckpoint(ownerId, snapshot, true);
        const remaining = currentState.entries.filter((entry) => BigInt(entry.revision) > BigInt(view.revision));
        currentState.entries = remaining;
        const previousRevision = previous?.revision ?? null;
        const advanced = previousRevision === null || BigInt(view.revision) > BigInt(previousRevision);
        if (advanced && this.hub.isDeliveryOpen()) {
          this.hub.sendLegacyAttentionCheckpoint(ownerId, {
            revision: view.revision,
            affectedIds: full ? [] : affectedIds,
            refetchAll: full,
            dataEpoch: snapshot.dataEpoch,
          });
        }
        if (!currentState.entries.length) {
          this.pending.delete(ownerId);
          return;
        }
        // 仍有更高版本：按下一节拍继续合并，不打断本轮已提交版本。
        this.scheduleOwner(ownerId);
      });
    } finally {
      state.publishing = false;
      const remaining = this.pending.get(ownerId);
      if (remaining && !remaining.entries.length) this.pending.delete(ownerId);
      else if (remaining && !remaining.timer && !this.paused && !this.closed) this.scheduleOwner(ownerId);
    }
  }

  private cursorSecret(): string {
    return `${resolveProtocolSigningSecret(this.db)}:legacy-cursor-v1`;
  }

  private sealCursor(payload: CursorPayload): string {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const mac = createHmac('sha256', this.cursorSecret()).update(`${LEGACY_CURSOR_PREFIX}:${body}`)
      .digest('base64url');
    return `${LEGACY_CURSOR_PREFIX}.${body}.${mac}`;
  }

  private openCursor(
    token: string | undefined, ownerId: string, scope: string, revision: string
  ): number {
    if (!token) return 0;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== LEGACY_CURSOR_PREFIX) throw staleCursorError();
    try {
      const expected = Buffer.from(createHmac('sha256', this.cursorSecret())
        .update(`${LEGACY_CURSOR_PREFIX}:${parts[1]}`).digest('base64url'), 'base64url');
      const actual = Buffer.from(parts[2]!, 'base64url');
      if (actual.toString('base64url') !== parts[2] || expected.length !== actual.length ||
          !timingSafeEqual(expected, actual)) throw staleCursorError();
      const raw = Buffer.from(parts[1]!, 'base64url');
      if (raw.toString('base64url') !== parts[1]) throw staleCursorError();
      const parsed = JSON.parse(raw.toString('utf8')) as CursorPayload;
      if (parsed.v !== 1 || parsed.ownerId !== ownerId || parsed.scope !== scope ||
          parsed.revision !== revision || !Number.isInteger(parsed.offset) || parsed.offset < 0 ||
          typeof parsed.exp !== 'number' || Date.now() > parsed.exp) throw staleCursorError();
      return parsed.offset;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw staleCursorError();
    }
  }

  private makeCursor(ownerId: string, scope: string, revision: string, offset: number): string {
    return this.sealCursor({
      v: 1, ownerId, scope, revision, offset,
      exp: Date.now() + LEGACY_CURSOR_SAFETY_MS,
    });
  }

  private async withWatermarkResult<T extends object>(
    actor: AttentionProtocolActor,
    result: T,
    revision: string,
    page: { kind: string; id: string; items: Array<{ kind: string; sourceId: string | null; sourceEventId: string }> }
  ): Promise<T & Partial<AttentionWatermarkDto> & {
    dataEpoch?: string; permissionGeneration?: string; pageProof?: string; pageProofExpiresAt?: string;
  }> {
    if (actor.role !== 'owner') return result;
    const secret = resolveProtocolSigningSecret(this.db);
    return this.db.withTransaction(async (tx) => {
      const watermark = await issueAttentionWatermarkTx(
        tx, secret,
        { subjectId: actor.subjectId, sid: actor.sid, role: actor.role, tokenVersion: actor.tokenVersion },
        { watermark: revision }
      );
      const proof = await issueAttentionPageProofTx(
        tx, secret,
        { subjectId: actor.subjectId, sid: actor.sid, role: actor.role, tokenVersion: actor.tokenVersion },
        { dataEpoch: watermark.dataEpoch, permissionGeneration: watermark.permissionGeneration },
        { kind: page.kind, id: page.id, revision, items: page.items }
      );
      const combined = {
        ...result,
        dataEpoch: watermark.dataEpoch,
        permissionGeneration: watermark.permissionGeneration,
        watermark: watermark.watermark,
        watermarkSignature: watermark.watermarkSignature,
        watermarkSnapshotAt: watermark.watermarkSnapshotAt,
        watermarkValidUntil: watermark.watermarkValidUntil,
      };
      Object.defineProperty(combined, 'pageProof', { value: proof.pageProof, enumerable: false, configurable: true });
      Object.defineProperty(combined, 'pageProofExpiresAt', {
        value: proof.pageProofExpiresAt, enumerable: false, configurable: true,
      });
      return combined;
    });
  }

  private filterEvents(items: CodeAttentionEventDto[], sessionId: string | undefined): CodeAttentionEventDto[] {
    return sessionId ? items.filter((item) => item.sessionId === sessionId) : items;
  }

  private groupPreviewDto(
    group: CodeAttentionGroupDto, items: CodeAttentionEventDto[], rendered: number,
    ownerId: string, revision: string
  ): CodeAttentionGroupDto {
    const slice = items.slice(0, rendered);
    return {
      ...group,
      items: slice,
      cursor: items.length > slice.length
        ? this.makeCursor(ownerId, `legacy-group:${group.id}`, revision, slice.length)
        : null,
    };
  }

  private flattenPageItems(items: CodeAttentionEventDto[]): Array<{ kind: string; sourceId: string | null; sourceEventId: string }> {
    return items.filter((item) => item.readAt === null && item.ignoredAt === null).map((item) => ({
      kind: item.kind, sourceId: item.sourceId ?? null, sourceEventId: item.id,
    }));
  }

  public async list(
    ownerId: string,
    query: { view: 'all' | 'pending' | 'recent' | 'ignored'; sessionId?: string; limit: number; cursor?: string },
    actor: AttentionProtocolActor
  ) {
    const checkpoint = await this.ensureReadableCheckpoint(ownerId);
    if (query.view === 'all' && query.cursor) throw staleCursorError();
    const scope = `legacy-list:${query.view}:${query.sessionId ?? ''}`;
    const limit = query.limit;
    const pending = this.filterEvents(checkpoint.pending, query.sessionId);
    const ignored = this.filterEvents(checkpoint.ignored, query.sessionId);
    const groups = (query.sessionId
      ? checkpoint.recent.filter((group) => group.sessionId === query.sessionId)
      : checkpoint.recent).map((group) => ({
      ...group,
      items: this.filterEvents(group.items, query.sessionId),
    }));
    let result: CodeAttentionListDto;
    if (query.view === 'all') {
      result = {
        revision: checkpoint.revision,
        quiet: checkpoint.quiet,
        counts: checkpoint.counts,
        pending: pending.slice(0, limit),
        recent: checkpoint.quiet ? [] : groups.slice(0, limit).map((group) =>
          this.groupPreviewDto(group, group.items, limit, ownerId, checkpoint.revision)),
        ignored: ignored.slice(0, limit),
        nextCursor: null,
      };
    } else if (query.view === 'pending' || query.view === 'ignored') {
      const rows = query.view === 'pending' ? pending : ignored;
      const offset = this.openCursor(query.cursor, ownerId, scope, checkpoint.revision);
      const page = rows.slice(offset, offset + limit);
      const last = page.at(-1);
      const next = offset + limit < rows.length && last
        ? this.makeCursor(ownerId, scope, checkpoint.revision, offset + limit)
        : null;
      result = {
        revision: checkpoint.revision,
        quiet: checkpoint.quiet,
        counts: checkpoint.counts,
        pending: query.view === 'pending' ? page : [],
        recent: [],
        ignored: query.view === 'ignored' ? page : [],
        nextCursor: next,
      };
    } else if (checkpoint.quiet) {
      if (query.cursor) throw staleCursorError();
      result = {
        revision: checkpoint.revision,
        quiet: true,
        counts: checkpoint.counts,
        pending: [],
        recent: [],
        ignored: [],
        nextCursor: null,
      };
    } else {
      const offset = this.openCursor(query.cursor, ownerId, scope, checkpoint.revision);
      const page = groups.slice(offset, offset + limit);
      const last = page.at(-1);
      const next = offset + limit < groups.length && last
        ? this.makeCursor(ownerId, scope, checkpoint.revision, offset + limit)
        : null;
      result = {
        revision: checkpoint.revision,
        quiet: checkpoint.quiet,
        counts: checkpoint.counts,
        pending: [],
        recent: page.map((group) => this.groupPreviewDto(group, group.items, limit, ownerId, checkpoint.revision)),
        ignored: [],
        nextCursor: next,
      };
    }
    const items = this.flattenPageItems([
      ...result.pending,
      ...result.recent.flatMap((group) => group.items),
    ]);
    // ignored 视图的未读忽略项也可被新版精确入口消耗；旧端只读快照页。
    const proofItems = items.length ? items : this.flattenPageItems(result.ignored);
    return this.withWatermarkResult(actor, result, checkpoint.revision, {
      kind: 'legacy-list', id: `legacy:${query.view}:${query.sessionId ?? ''}`, items: proofItems,
    });
  }

  public async counts(
    ownerId: string,
    actor: AttentionProtocolActor
  ) {
    const checkpoint = await this.ensureReadableCheckpoint(ownerId);
    const result = {
      revision: checkpoint.revision,
      quiet: checkpoint.quiet,
      counts: checkpoint.counts,
    };
    return this.withWatermarkResult(actor, result, checkpoint.revision, {
      kind: 'legacy-counts', id: `legacy-counts:${checkpoint.revision}`, items: [],
    });
  }

  public async group(
    ownerId: string,
    id: string,
    query: { revision: string; limit: number; cursor?: string },
    actor: AttentionProtocolActor
  ) {
    const checkpoint = await this.ensureReadableCheckpoint(ownerId);
    if (query.revision !== checkpoint.revision) throw staleCursorError();
    const group = checkpoint.recent.find((item) => item.id === id);
    if (!group) throw missingError();
    const scope = `legacy-group:${id}`;
    const offset = this.openCursor(query.cursor, ownerId, scope, checkpoint.revision);
    const page = group.items.slice(offset, offset + query.limit);
    const cursor = offset + query.limit < group.items.length
      ? this.makeCursor(ownerId, scope, checkpoint.revision, offset + query.limit)
      : null;
    const result: CodeAttentionGroupDto = {
      id: group.id,
      sessionId: group.sessionId,
      kind: group.kind,
      firstAt: group.firstAt,
      lastAt: group.lastAt,
      sourceCount: group.sourceCount,
      unreadCount: group.unreadCount,
      items: page,
      cursor,
    };
    return this.withWatermarkResult(actor, result, checkpoint.revision, {
      kind: 'legacy-group', id: `legacy-group:${id}`,
      items: this.flattenPageItems(page),
    });
  }
}

// 防止未使用类型导入被误删；共享协议错误常量供测试/路由引用。
export const LEGACY_COMPAT_ERRORS = ATTENTION_COMPAT_ERRORS;
export type _LegacyUnusedWatermark = AttentionWatermarkDto;
