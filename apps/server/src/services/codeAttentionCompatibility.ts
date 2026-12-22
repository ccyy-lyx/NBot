/**
 * M2 S21 收件箱兼容层（apps/server）
 * 职责：识别旧端兼容模式、维护与发布每主人每代固定检查点、按检查点版本提供旧端同一版清单/计数、
 * 校验授权/归档截止/到期并立即废弃失权视图、合并连续更新的最高版本并保留最老未释放提交时点。
 * 本文件仅处理服务端；外部帧仍只携带旧端必需字段，内部元数据不进入线上 payload。
 */
import { createHash } from 'node:crypto';
import {
  ErrorCode,
  UuidSchema,
  type CodeAttentionCountsDto,
  type CodeAttentionEventDto,
  type CodeAttentionGroupDto,
  type CodeAttentionListDto,
} from '@nbot/shared';
import { z } from 'zod';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { isUnambiguousLogicalTemporalText } from './backupRestoreSql.js';
import {
  issueAttentionWatermarkTx,
  readDataEpoch,
  resolveProtocolSigningSecret,
  type AttentionProtocolActor,
  type AttentionWatermarkDto,
} from './codeAttentionProtocol.js';
import { issueAttentionPageProofTx } from './codeAttentionVisits.js';

/** S21 当前协议客户端能力标记：HTTP 请求头与 WS 鉴权能力字段同名常量。 */
export const ATTENTION_CLIENT_PROTOCOL_HEADER = 'x-nbot-attention-protocol';
export const ATTENTION_CLIENT_PROTOCOL = 1;

/** S21 旧端固定检查点发布节拍初值（毫秒）；保护版与配套回退版共用。 */
export const ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS = 1_500;

/** S21 兼容错误码：与 S19 旧写升级字典分开，保持既有字典断言不变。 */
export const ATTENTION_COMPAT_ERRORS = {
  DATA_EPOCH_STALE: 'ATTENTION_DATA_EPOCH_STALE',
  REFRESH_STALE: 'ATTENTION_REFRESH_STALE',
} as const;

/** S21 新协议刷新明确标记；旧协议刷新不带该标记，换代后固定 AUTH_REVOKED。 */
export const ATTENTION_REFRESH_PROTOCOL = 1;

/** S21 新协议有界续期：沿原刷新凭据、同登录 sid、同数据代与有界原意图换发访问令牌。 */
export const AttentionRefreshReqSchema = z.object({
  refreshToken: z.string().min(16).max(4096),
  refreshProtocol: z.literal(ATTENTION_REFRESH_PROTOCOL),
  sid: UuidSchema.transform((id) => id.toLowerCase()),
  dataEpoch: UuidSchema.transform((id) => id.toLowerCase()),
  intentId: UuidSchema.transform((id) => id.toLowerCase()),
}).strict();
export type AttentionRefreshReq = z.infer<typeof AttentionRefreshReqSchema>;

export interface AttentionRefreshResp {
  refreshProtocol: typeof ATTENTION_REFRESH_PROTOCOL;
  sid: string;
  dataEpoch: string;
  intentId: string;
}

/** 同代挂起动作的原意图有界重试：同一登录、同一数据代内最多使用次数与有效窗。 */
export const ATTENTION_REFRESH_INTENT_MAX_USES = 3;
export const ATTENTION_REFRESH_INTENT_TTL_MS = 10 * 60_000;

/** 旧端有界首屏上限：按请求会话在 SQL 侧先筛选再截断，后续页走真实同版分页。 */
export const LEGACY_SNAPSHOT_EVENT_LIMIT = 200;
export const LEGACY_SNAPSHOT_GROUP_LIMIT = 100;
export const LEGACY_SNAPSHOT_GROUP_ITEM_LIMIT = 50;

/** 检查点后台发布失败的有界重试：保留批次直到成功持久化，耗尽后失效检查点并释放。 */
const LEGACY_PUBLISH_MAX_ATTEMPTS = 3;
const LEGACY_PUBLISH_RETRY_DELAYS_MS = [50, 150];

/** 单个检查点缓存的会话范围上限，防止任意会话参数无限扩张；未命中范围按当前版本重建。 */
const LEGACY_MAX_SCOPES = 8;

export interface LegacyAnchor { id: string; at: string }

/** 单个旧端读取范围的有界首屏视图；锚点仅内部续页使用，不进入公开 DTO。 */
export interface LegacyScopeData {
  pending: CodeAttentionEventDto[];
  pendingAnchors: LegacyAnchor[];
  ignored: CodeAttentionEventDto[];
  ignoredAnchors: LegacyAnchor[];
  recent: CodeAttentionGroupDto[];
  recentAnchors: LegacyAnchor[];
  /** 每组已存预览项的真实微秒锚点（与 items 顺序对齐）；旧快照缺省时仅可兑现已证末页。 */
  recentItemAnchors?: Record<string, LegacyAnchor[]>;
  truncated: {
    pending: boolean;
    ignored: boolean;
    recent: boolean;
    recentItems: boolean;
  };
}

/** 快照构建结果：只含本范围首屏与同版元数据。 */
export interface LegacySnapshotBuild {
  revision: string;
  quiet: boolean;
  counts: CodeAttentionCountsDto;
  dataEpoch: string;
  permissionGeneration: string;
  capturedAt: string;
  scope: LegacyScopeData;
}

/** 持久化检查点快照：同主人同代多个读取范围共享同一版本与元数据。 */
export interface LegacySnapshotData extends Omit<LegacySnapshotBuild, 'scope'> {
  v: 1;
  scopes: Record<string, LegacyScopeData>;
  /** 本版最早未释放提交时点与最高观察版本，供发布时序观测。 */
  committedAt?: string;
  observedSourceVersion?: string;
}

export interface LegacyCheckpointMeta {
  committedAt?: string;
  observedSourceVersion?: string;
  /** 形成事件时的权限代；与发送时/检查点当前权限代不一致时只能发空 ID 全量失效。 */
  permissionGeneration?: string;
}

export interface LegacyCheckpointDeliveryHub {
  isDeliveryOpen(): boolean;
  sendLegacyAttentionCheckpoint(
    userId: string,
    payload: {
      revision: string; affectedIds: string[]; refetchAll: boolean; dataEpoch: string;
      permissionGeneration?: string;
    }
  ): void;
}

export type LegacyListQuery = {
  view: 'all' | 'pending' | 'recent' | 'ignored'; sessionId?: string; limit: number; cursor?: string;
};

export interface LegacyCompatibilityDeps {
  /** 按真实会话资格在 SQL 侧筛选后构建有界首屏（先筛选再截断，避免假终点）。 */
  buildSnapshot(ownerId: string, sessionId?: string): Promise<LegacySnapshotBuild>;
  /** 每次旧端读取都独立核验授权、归档截止、到期与来源资格；失效返回 false 立即废弃旧快照。 */
  validateSnapshot(ownerId: string, snapshot: LegacySnapshotData, sessionId?: string): Promise<boolean>;
  /** 只复核检查点权威上下文（主人/登录、数据代、权限代、免打扰与投影有效期），不依赖读取范围。 */
  validateSnapshotAuthority(ownerId: string, snapshot: LegacySnapshotData): Promise<boolean>;
  /** 深分页读取：真实获权、同版绑定；版本已变化时按原契约拒绝。 */
  readLiveList(ownerId: string, query: LegacyListQuery): Promise<CodeAttentionListDto>;
  /** 会话筛选首查保留原入口资格检查与 404 语义。 */
  sessionAvailable(ownerId: string, sessionId: string): Promise<boolean>;
  /** 组内续页读取；版本不一致按原契约 409，不返回跨版本拼接。 */
  readGroup(
    ownerId: string, id: string, query: { revision: string; limit: number; cursor?: string }
  ): Promise<CodeAttentionGroupDto>;
  /** 用首屏末项的真实微秒锚点签发与深分页同一格式的游标。 */
  sealListCursor(ownerId: string, scope: string, revision: string, anchor: LegacyAnchor): string;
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
  dataEpoch: string;
  scope: LegacyScopeData;
  snapshot: LegacySnapshotData;
  publishedAtMs: number;
  validUntilMs: number;
}

interface PendingChangeEntry {
  revision: string;
  /** 真实事务提交时点；缺失/非法时不得以当前应用时钟补造，发布时按不可证明新鲜处理。 */
  committedAt: string | null;
  committedAtMs: number | null;
  observedSourceVersion: string;
  affectedIds: string[];
  refetchAll: boolean;
  dataEpoch: string;
  /** 形成该失效信号时的权限代；实际交接必须与当前权威代一致，否则只发空 ID 全量失效。 */
  permissionGeneration: string;
}

interface PendingRelease {
  entries: PendingChangeEntry[];
  timer: ReturnType<typeof setTimeout> | null;
  publishing: boolean;
  failures: number;
}

function syncFailureError(): AppError {
  return new AppError({
    statusCode: 503,
    code: ErrorCode.INTERNAL_ERROR,
    message: 'Attention compatibility checkpoint is temporarily unavailable',
    userMessage: '收件箱同步暂时失败，请稍后重试',
  });
}

function missingError(): AppError {
  return new AppError({
    statusCode: 404, code: ErrorCode.NOT_FOUND,
    message: 'Attention resource not found', userMessage: '未找到该收件箱事项或会话',
  });
}

function staleCursorError(): AppError {
  return new AppError({
    statusCode: 409, code: 'ATTENTION_CURSOR_STALE',
    message: 'Attention snapshot has changed', userMessage: '收件箱已更新，请重新打开列表',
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
    if (snapshot.v !== 1 || typeof snapshot.revision !== 'string' || snapshot.dataEpoch !== row.data_epoch ||
        typeof snapshot.scopes !== 'object' || snapshot.scopes === null) {
      return null;
    }
    return snapshot;
  }

  private toView(row: CheckpointRow, snapshot: LegacySnapshotData, scopeKey: string): CheckpointView | null {
    const scope = snapshot.scopes[scopeKey];
    if (!scope) return null;
    return {
      revision: snapshot.revision,
      quiet: snapshot.quiet,
      counts: snapshot.counts,
      dataEpoch: snapshot.dataEpoch,
      scope,
      snapshot,
      publishedAtMs: Number(row.published_at_ms),
      validUntilMs: Number(row.valid_until_ms),
    };
  }

  /**
   * 同主人同代单调发布：数据库条件更新保证较晚完成的旧快照不能覆盖较新版本；
   * 未推进时返回现有行并标记 advanced=false，调用方不得发送旧版本帧。
   */
  private async upsertCheckpoint(
    ownerId: string,
    snapshot: LegacySnapshotData,
    legacyMode = true,
    allowEqualRevision = true
  ): Promise<{ view: LegacySnapshotData; advanced: boolean; publishedAtMs: number }> {
    const digest = digestSnapshot(snapshot);
    const revisionCondition = allowEqualRevision
      ? 'EXCLUDED.revision >= code_attention_legacy_checkpoints.revision'
      : 'EXCLUDED.revision > code_attention_legacy_checkpoints.revision';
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
         WHERE ${revisionCondition}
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
    if (row) {
      const stored = this.parseSnapshotRow(row) ?? snapshot;
      return { view: stored, advanced: true, publishedAtMs: Number(row.published_at_ms) };
    }
    // 另一实例已发布更高版本：读取现有行，保持单调，不重开旧窗口。
    const existing = await this.loadCheckpointRow(ownerId, snapshot.dataEpoch);
    const existingSnapshot = existing ? this.parseSnapshotRow(existing) : null;
    if (!existing || !existingSnapshot) {
      throw new Error('Failed to persist legacy attention checkpoint');
    }
    return { view: existingSnapshot, advanced: false, publishedAtMs: Number(existing.published_at_ms) };
  }

  /**
   * 构建指定读取范围的有界首屏并持久化；同版本合并范围，版本前进则开启新快照。
   * 失败向上抛出，由调用方给出明确同步失败并保留待发布批次。
   */
  private async buildAndPersist(
    ownerId: string,
    scopeKey: string,
    options: {
      legacyMode: boolean; committedAt?: string; observedSourceVersion?: string; allowEqualRevision?: boolean;
    }
  ): Promise<{ view: LegacySnapshotData; advanced: boolean }> {
    const built = await this.deps.buildSnapshot(ownerId, scopeKey || undefined);
    const epoch = await readDataEpoch(this.db);
    const existingRow = await this.loadCheckpointRow(ownerId, epoch);
    const existing = existingRow ? this.parseSnapshotRow(existingRow) : null;
    const sameRevision = existing !== null && BigInt(existing.revision) === BigInt(built.revision);
    const scopes: Record<string, LegacyScopeData> = sameRevision
      ? { ...existing!.scopes, [scopeKey]: built.scope }
      : { [scopeKey]: built.scope };
    if (Object.keys(scopes).length > LEGACY_MAX_SCOPES) {
      // 只保留本范围与最近使用的少量范围，避免任意会话参数无界扩张缓存。
      const kept: Record<string, LegacyScopeData> = { [scopeKey]: built.scope };
      for (const key of Object.keys(scopes).sort()) {
        if (key === scopeKey || Object.keys(kept).length >= LEGACY_MAX_SCOPES) continue;
        kept[key] = scopes[key]!;
      }
      for (const key of Object.keys(kept)) scopes[key] = kept[key]!;
      for (const key of Object.keys(scopes)) if (!(key in kept)) delete scopes[key];
    }
    const snapshot: LegacySnapshotData = {
      v: 1,
      revision: built.revision,
      quiet: built.quiet,
      counts: built.counts,
      dataEpoch: built.dataEpoch,
      permissionGeneration: built.permissionGeneration,
      capturedAt: built.capturedAt,
      ...(options.committedAt ? { committedAt: options.committedAt } : {}),
      ...(options.observedSourceVersion ? { observedSourceVersion: options.observedSourceVersion } : {}),
      scopes,
    };
    const { view, advanced } = await this.upsertCheckpoint(
      ownerId, snapshot, options.legacyMode, options.allowEqualRevision !== false
    );
    return { view, advanced };
  }

  /** 旧端读取：有效检查点窗口内读同一版本；授权/归档/到期失效则立即重建，失败给明确同步失败。 */
  private async ensureReadableCheckpoint(ownerId: string, scopeKey: string): Promise<CheckpointView> {
    if (this.closed) throw syncFailureError();
    return this.withOwnerLock(ownerId, async () => {
      const epoch = await readDataEpoch(this.db);
      const row = await this.loadCheckpointRow(ownerId, epoch);
      const nowMs = row?.now_ms ? Number(row.now_ms) : Date.now();
      if (row?.legacy_mode && row.snapshot && row.snapshot_digest) {
        const snapshot = this.parseSnapshotRow(row);
        if (snapshot && row.valid_until_ms && Number(row.valid_until_ms) > nowMs) {
          const view = this.toView(row, snapshot, scopeKey);
          if (view) {
            const valid = await this.deps.validateSnapshot(ownerId, snapshot, scopeKey || undefined);
            if (valid) return view;
          }
        }
      }
      try {
        const { view: built } = await this.buildAndPersist(ownerId, scopeKey, { legacyMode: true });
        const refreshed = await this.loadCheckpointRow(ownerId, epoch);
        const view = refreshed ? this.toView(refreshed, built, scopeKey) : null;
        if (!view) throw new Error('Legacy checkpoint scope missing after rebuild');
        return view;
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw syncFailureError();
      }
    });
  }

  /** 接收内部提交后的失效信号；仅对旧端连接在固定节拍合并发布最高版本与最老未释放时点。 */
  public queueLegacyChange(
    ownerId: string,
    change: {
      revision: string; affectedIds: string[]; refetchAll: boolean; dataEpoch?: string;
      permissionGeneration?: string;
    },
    meta: LegacyCheckpointMeta = {}
  ): void {
    if (this.paused || this.closed) return;
    if (!/^\d{1,19}$/.test(String(change.revision))) return;
    // 只接受真实事务提交时点；缺时点或非法时点保持空值，禁止 future/catch-up 用 new Date() 掩盖队列延迟。
    const committedAt = typeof meta.committedAt === 'string' && meta.committedAt
      && Number.isFinite(Date.parse(meta.committedAt)) ? meta.committedAt : null;
    const committedAtMs = committedAt === null ? null : Date.parse(committedAt);
    const entry: PendingChangeEntry = {
      revision: String(change.revision),
      committedAt,
      committedAtMs,
      observedSourceVersion: typeof meta.observedSourceVersion === 'string' && meta.observedSourceVersion
        ? meta.observedSourceVersion : String(change.revision),
      affectedIds: [...change.affectedIds],
      refetchAll: Boolean(change.refetchAll),
      dataEpoch: change.dataEpoch ?? '',
      permissionGeneration: change.permissionGeneration ?? '',
    };
    let state = this.pending.get(ownerId);
    if (!state) {
      state = { entries: [], timer: null, publishing: false, failures: 0 };
      this.pending.set(ownerId, state);
    }
    state.entries.push(entry);
    if (!state.publishing && !state.timer) this.scheduleOwner(ownerId);
  }

  private scheduleOwner(ownerId: string, delayOverride?: number): void {
    const state = this.pending.get(ownerId);
    if (!state || state.timer || state.publishing || this.paused || this.closed) return;
    if (!state.entries.length) return;
    const delay = Math.max(0, delayOverride ?? ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS);
    state.timer = setTimeout(() => {
      const current = this.pending.get(ownerId);
      if (current) current.timer = null;
      const task = this.publishOwner(ownerId);
      this.inFlightPublish.add(task);
      void task.finally(() => { this.inFlightPublish.delete(task); });
    }, delay);
    state.timer.unref?.();
  }

  /** 后台发布：成功持久化后才移除批次；错误脱敏捕获并按有界重试，绝不产生未处理拒绝。 */
  private async publishOwner(ownerId: string): Promise<void> {
    const state = this.pending.get(ownerId);
    if (!state || this.paused || this.closed || state.publishing) return;
    if (!state.entries.length) { this.pending.delete(ownerId); return; }
    if (!this.hub.isDeliveryOpen()) return;
    state.publishing = true;
    let retryDelay: number | null = null;
    try {
      await this.withOwnerLock(ownerId, async () => {
        if (this.paused || this.closed) return;
        const currentState = this.pending.get(ownerId);
        if (!currentState || !currentState.entries.length) return;
        const epoch = await readDataEpoch(this.db);
        const previousRow = await this.loadCheckpointRow(ownerId, epoch);
        // 跨实例共用发布节拍：以数据库中实际 published_at 为基准等待下一拍，不靠进程内时钟。
        if (previousRow?.published_at_ms) {
          const due = Number(previousRow.published_at_ms) + ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS;
          if (Date.now() < due) { retryDelay = due - Date.now(); return; }
        }
        const batch = [...currentState.entries].sort((left, right) => {
          const a = BigInt(left.revision);
          const b = BigInt(right.revision);
          return a < b ? -1 : a > b ? 1 : 0;
        });
        const maxRevision = batch.reduce(
          (max, entry) => (BigInt(entry.revision) > BigInt(max) ? entry.revision : max),
          batch[0]!.revision
        );
        // 合并保留最老未释放事务提交时点；无任何可信时点时保持缺失，不能补当前时间冒充及时。
        const timed = batch.filter((entry): entry is PendingChangeEntry & { committedAt: string; committedAtMs: number } =>
          entry.committedAt !== null && entry.committedAtMs !== null
        );
        const missingCommittedAt = timed.length !== batch.length;
        const oldest = timed.reduce(
          (min, entry) => (entry.committedAtMs < min.committedAtMs ? entry : min), timed[0]!
        );
        const observed = batch.reduce(
          (max, entry) => (BigInt(entry.observedSourceVersion) > BigInt(max) ? entry.observedSourceVersion : max),
          batch[0]!.observedSourceVersion
        );
        const affectedSet = new Set<string>();
        for (const entry of batch) for (const id of entry.affectedIds) affectedSet.add(id);
        const pendingAffectedIds = [...affectedSet];
        // 快照构建失败时批次仍在队列中，按有界重试；成功持久化后才更新队列。
        const { view, advanced } = await this.buildAndPersist(ownerId, '', {
          legacyMode: true,
          ...(oldest ? { committedAt: oldest.committedAt } : {}),
          observedSourceVersion: observed,
          allowEqualRevision: false,
        });
        const remaining = currentState.entries
          .filter((entry) => BigInt(entry.revision) > BigInt(view.revision))
          .sort((left, right) => (BigInt(left.revision) < BigInt(right.revision) ? -1 : 1));
        currentState.entries = remaining;
        currentState.failures = 0;
        if (advanced && BigInt(view.revision) >= BigInt(maxRevision)) {
          // 形成帧时的权限代/数据代与当前快照不一致或缺少形成时点：废弃旧 ID，只发空数组全量失效。
          const permissionChanged = batch.some((entry) =>
            !entry.permissionGeneration || entry.permissionGeneration !== view.permissionGeneration
          );
          const epochChanged = batch.some((entry) => !entry.dataEpoch || entry.dataEpoch !== view.dataEpoch);
          const full = permissionChanged || epochChanged || missingCommittedAt ||
            batch.some((entry) => entry.refetchAll) || pendingAffectedIds.length > 100;
          if (this.hub.isDeliveryOpen()) {
            this.hub.sendLegacyAttentionCheckpoint(ownerId, {
              revision: view.revision,
              affectedIds: full ? [] : pendingAffectedIds,
              refetchAll: full,
              dataEpoch: view.dataEpoch,
              permissionGeneration: view.permissionGeneration,
            });
          }
        }
        if (currentState.entries.length) retryDelay = ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS;
      });
    } catch (error) {
      const current = this.pending.get(ownerId);
      const failures = (current?.failures ?? 0) + 1;
      if (current) current.failures = failures;
      // 只记录固定类别，不回显错误对象自由文本；批次保持在队列中等待有界重试。
      this.logPublishFailure(ownerId, failures, error);
      if (failures >= LEGACY_PUBLISH_MAX_ATTEMPTS) {
        if (current) {
          current.entries = [];
          current.failures = 0;
        }
        await this.invalidateCheckpoint(ownerId).catch(() => {});
      } else {
        retryDelay = LEGACY_PUBLISH_RETRY_DELAYS_MS[failures - 1] ?? 150;
      }
    } finally {
      state.publishing = false;
      const remaining = this.pending.get(ownerId);
      if (remaining && !remaining.entries.length) this.pending.delete(ownerId);
      else if (remaining && !remaining.timer && !this.paused && !this.closed) {
        this.scheduleOwner(ownerId, retryDelay ?? ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS);
      }
    }
  }

  /** 发布持续失败时让检查点在下一个读取窗口失效，旧端下次 HTTP 读取按当前权威事实重建。 */
  private async invalidateCheckpoint(ownerId: string): Promise<void> {
    const epoch = await readDataEpoch(this.db);
    await this.db.query(
      `UPDATE code_attention_legacy_checkpoints
          SET valid_until = clock_timestamp(), updated_at = clock_timestamp()
        WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
      [ownerId, epoch]
    );
  }

  private logPublishFailure(ownerId: string, attempt: number, error: unknown): void {
    const category = error instanceof AppError ? `app:${error.code}` : 'internal';
    // 仅输出固定类别与计数；不输出快照正文、SQL 或凭据。
    console.warn(`[attention-compat] checkpoint publish failed owner=${ownerId} attempt=${attempt} category=${category}`);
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

  private flattenPageItems(items: CodeAttentionEventDto[]): Array<{ kind: string; sourceId: string | null; sourceEventId: string }> {
    return items.filter((item) => item.readAt === null && item.ignoredAt === null).map((item) => ({
      kind: item.kind, sourceId: item.sourceId ?? null, sourceEventId: item.id,
    }));
  }

  /** 从同版本有界首屏生成本页；超过首屏上限时用真实微秒锚点签发深分页游标。 */
  private pageFromScope(
    ownerId: string,
    scopeKey: string,
    view: LegacyListQuery['view'],
    limit: number,
    checkpoint: CheckpointView
  ): CodeAttentionListDto {
    const scope = checkpoint.scope;
    const slicePage = <T>(rows: T[], anchors: LegacyAnchor[], cursorScope: string, truncated: boolean) => {
      const page = rows.slice(0, limit);
      const last = anchors[page.length - 1];
      // 有界首屏被截断时，最后一页也要签发深分页游标，不能把「本缓存到底」误报成列表终点。
      const more = rows.length > page.length || (truncated && page.length === rows.length && page.length > 0);
      const next = more && last
        ? this.deps.sealListCursor(ownerId, cursorScope, checkpoint.revision, last)
        : null;
      return { page, next };
    };
    if (view === 'all') {
      return {
        revision: checkpoint.revision,
        quiet: checkpoint.quiet,
        counts: checkpoint.counts,
        pending: scope.pending.slice(0, limit),
        recent: checkpoint.quiet ? [] : scope.recent.slice(0, limit).map((group) => ({
          ...group,
          items: group.items.slice(0, limit),
        })),
        ignored: scope.ignored.slice(0, limit),
        nextCursor: null,
      };
    }
    if (view === 'pending' || view === 'ignored') {
      const rows = view === 'pending' ? scope.pending : scope.ignored;
      const anchors = view === 'pending' ? scope.pendingAnchors : scope.ignoredAnchors;
      const { page, next } = slicePage(
        rows, anchors, `${view}:${scopeKey}`,
        view === 'pending' ? scope.truncated.pending : scope.truncated.ignored
      );
      return {
        revision: checkpoint.revision,
        quiet: checkpoint.quiet,
        counts: checkpoint.counts,
        pending: view === 'pending' ? page : [],
        recent: [],
        ignored: view === 'ignored' ? page : [],
        nextCursor: next,
      };
    }
    if (checkpoint.quiet) {
      return {
        revision: checkpoint.revision,
        quiet: true,
        counts: checkpoint.counts,
        pending: [],
        recent: [],
        ignored: [],
        nextCursor: null,
      };
    }
    const page = scope.recent.slice(0, limit).map((group) => ({
      ...group,
      items: group.items.slice(0, limit),
    }));
    const last = scope.recentAnchors[page.length - 1];
    const more = scope.recent.length > page.length ||
      (scope.truncated.recent && page.length === scope.recent.length && page.length > 0);
    const next = more && last
      ? this.deps.sealListCursor(ownerId, `recent:${scopeKey}`, checkpoint.revision, last)
      : null;
    return {
      revision: checkpoint.revision,
      quiet: checkpoint.quiet,
      counts: checkpoint.counts,
      pending: [],
      recent: page,
      ignored: [],
      nextCursor: next,
    };
  }

  public async list(ownerId: string, query: LegacyListQuery, actor: AttentionProtocolActor) {
    const scopeKey = query.sessionId ?? '';
    if (query.sessionId && !(await this.deps.sessionAvailable(ownerId, query.sessionId))) {
      throw missingError();
    }
    const checkpoint = await this.ensureReadableCheckpoint(ownerId, scopeKey);
    let data: CodeAttentionListDto;
    if (query.cursor) {
      // 深分页必须仍在检查点版本内；版本已前进时按原契约 409，由旧 Hook 重取首屏。
      try {
        data = await this.deps.readLiveList(ownerId, query);
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw syncFailureError();
      }
      if (BigInt(data.revision) !== BigInt(checkpoint.revision)) throw staleCursorError();
    } else {
      data = this.pageFromScope(ownerId, scopeKey, query.view, query.limit, checkpoint);
    }
    const items = this.flattenPageItems([
      ...data.pending,
      ...data.recent.flatMap((group) => group.items),
    ]);
    const proofItems = items.length ? items : this.flattenPageItems(data.ignored);
    return this.withWatermarkResult(actor, data, data.revision, {
      kind: 'legacy-list', id: `legacy:${query.view}:${scopeKey}`, items: proofItems,
    });
  }

  public async counts(ownerId: string, actor: AttentionProtocolActor) {
    const checkpoint = await this.ensureReadableCheckpoint(ownerId, '');
    const result = {
      revision: checkpoint.revision,
      quiet: checkpoint.quiet,
      counts: checkpoint.counts,
    };
    return this.withWatermarkResult(actor, result, checkpoint.revision, {
      kind: 'legacy-counts', id: `legacy-counts:${checkpoint.revision}`, items: [],
    });
  }

  /** 读取当前代有效且完整的旧端检查点；缺失、过期、摘要损坏或权威上下文变化均不返回旧数据。 */
  private async loadValidLegacyCheckpoint(
    ownerId: string
  ): Promise<{ snapshot: LegacySnapshotData } | null> {
    if (this.closed) throw syncFailureError();
    const epoch = await readDataEpoch(this.db);
    const row = await this.loadCheckpointRow(ownerId, epoch);
    if (!row?.legacy_mode || !row.snapshot || !row.snapshot_digest) return null;
    const snapshot = this.parseSnapshotRow(row);
    if (!snapshot) return null;
    const nowMs = row.now_ms ? Number(row.now_ms) : Date.now();
    if (!row.valid_until_ms || !(Number(row.valid_until_ms) > nowMs)) return null;
    if (!(await this.deps.validateSnapshotAuthority(ownerId, snapshot))) return null;
    return { snapshot };
  }

  /** 从同版检查点范围精确兑现整页：按 sourceCount、已存行数与截断信息证明后页，不伪造末页。 */
  private buildCheckpointGroupPage(
    ownerId: string,
    group: CodeAttentionGroupDto,
    scope: LegacyScopeData,
    limit: number,
    revision: string
  ): CodeAttentionGroupDto | null {
    const sourceCount = Number(group.sourceCount);
    if (!Number.isInteger(sourceCount) || sourceCount < 0 || !Array.isArray(group.items)) return null;
    const stored = group.items;
    const storedCount = stored.length;
    if (storedCount > sourceCount) return null;
    if (!scope.truncated.recentItems && storedCount !== sourceCount) return null;
    const complete = storedCount === sourceCount;
    if (!complete && limit > storedCount) return null;
    const pageCount = Math.min(limit, storedCount);
    const items = stored.slice(0, pageCount);
    const more = limit < storedCount || !complete;
    let cursor: string | null = null;
    if (more) {
      const anchors = scope.recentItemAnchors?.[group.id];
      if (!anchors || anchors.length !== storedCount || !items.length) return null;
      for (let index = 0; index < storedCount; index += 1) {
        const anchor = anchors[index];
        const item = stored[index];
        if (!anchor || !item || anchor.id !== item.id || typeof anchor.at !== 'string'
            || !isUnambiguousLogicalTemporalText('timestamp with time zone', anchor.at, 1)) {
          return null;
        }
      }
      cursor = this.deps.sealListCursor(ownerId, `group:${group.id}`, revision, anchors[pageCount - 1]!);
    }
    return { ...group, items, cursor };
  }

  private async readLiveLegacyGroup(
    ownerId: string,
    id: string,
    query: { revision: string; limit: number; cursor?: string },
    actor: AttentionProtocolActor
  ) {
    try {
      const group = await this.deps.readGroup(ownerId, id, query);
      return this.withWatermarkResult(actor, group, query.revision, {
        kind: 'legacy-group', id: `legacy-group:${id}`,
        items: this.flattenPageItems(group.items),
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw syncFailureError();
    }
  }

  public async group(
    ownerId: string,
    id: string,
    query: { revision: string; limit: number; cursor?: string },
    actor: AttentionProtocolActor
  ) {
    // 旧端分组只在有效检查点同版窗口内兑现；版本不符、检查点失效或深页无法同版还原均固定 409。
    const checkpoint = await this.loadValidLegacyCheckpoint(ownerId);
    if (!checkpoint || checkpoint.snapshot.revision !== query.revision) throw staleCursorError();
    if (query.cursor) return this.readLiveLegacyGroup(ownerId, id, query, actor);
    const containing = Object.entries(checkpoint.snapshot.scopes).filter(([, scope]) =>
      Array.isArray(scope.recent) && scope.recent.some((group) => group.id === id));
    if (!containing.length) return this.readLiveLegacyGroup(ownerId, id, query, actor);
    let validScopeFound = false;
    for (const [scopeKey, scopeData] of containing) {
      const valid = await this.deps.validateSnapshot(ownerId, checkpoint.snapshot, scopeKey || undefined);
      if (!valid) continue;
      validScopeFound = true;
      const stored = scopeData.recent.find((group) => group.id === id)!;
      const page = this.buildCheckpointGroupPage(
        ownerId, stored, scopeData, query.limit, checkpoint.snapshot.revision
      );
      if (!page) continue;
      return this.withWatermarkResult(actor, page, checkpoint.snapshot.revision, {
        kind: 'legacy-group', id: `legacy-group:${id}`,
        items: this.flattenPageItems(page.items),
      });
    }
    if (!validScopeFound) throw staleCursorError();
    return this.readLiveLegacyGroup(ownerId, id, query, actor);
  }
}

// 防止未使用类型导入被误删；共享协议错误常量供测试/路由引用。
export const LEGACY_COMPAT_ERRORS = ATTENTION_COMPAT_ERRORS;
export type _LegacyUnusedWatermark = AttentionWatermarkDto;
