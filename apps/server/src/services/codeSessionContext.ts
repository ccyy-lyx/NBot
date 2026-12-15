/** 会话规则透视，统一负责范围计算、脱敏快照读写与刷新代际。 */
import { createHash, createHmac } from 'node:crypto';
import {
  CodeAgentIdSchema, CodeWorkflowModeSchema, CONTEXT_SCAN_LIMITS, ContextFailureSchema, ContextReadEvidenceSchema,
  ContextScanResponseSchema, ContextScanSummarySchema, WorkflowSkillIdSchema,
  type CodeSessionContext, type ContextFailure, type ContextReadEvidence, type ContextScanRequest, type ContextScanSummary,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError, authRevokedError } from '../lib/errors.js';
import type { AuthenticatedUser } from './authService.js';
import { lockCodeDispatchSlot, withCodeSessionDispatch } from './codeDispatchState.js';
import { resolveSessionWorkdir } from './codeTurnContext.js';
import type { WorkerHub } from '../ws/workerHub.js';

type ContextScope = Omit<ContextScanRequest, 'v' | 'scanGeneration'> & {
  settingsKey: string;
  nodeId: string;
  installId: string | null;
  workdirKind: CodeSessionContext['workdirKind'];
  archived: boolean;
};

type CachedContext = {
  scope_key: string;
  settings_key: string;
  worker_node_id: string;
  scan_generation: string;
  last_failure_code: string | null;
  snapshot: unknown;
  read_evidence: Record<string, unknown> | null;
};

const contextErrors = {
  CONTEXT_DIR_FORBIDDEN: [403, '当前工作目录已撤销授权或不在授权范围内'],
  CONTEXT_SCAN_IN_PROGRESS: [409, '正在扫描此会话的规则，请稍后再试'],
  CONTEXT_SCOPE_CHANGED: [409, '会话工作目录或设置已变化，请重新打开本次加载'],
  CONFLICT: [409, '请先恢复已归档的会话'],
  NOT_FOUND: [404, '未找到该 Code 会话'],
} as const;

export function contextError(code: keyof typeof contextErrors): AppError {
  const [statusCode, userMessage] = contextErrors[code];
  return new AppError({ statusCode, code, message: code, userMessage });
}

/** 使用与实际派发相同的 worktree 解析。目录和安装只参与服务器侧的有密钥摘要。 */
export async function loadContextScope(tx: DbTx, sessionId: string, secret: string): Promise<ContextScope> {
  const [row] = await tx.query<{
    project_id: string; worker_node_id: string; install_id: string | null; abs_path: string;
    agent_id: unknown; workflow_mode: unknown; active_workflow_skill: unknown; archived_at: unknown; bundle_version: string | null;
  }>(`SELECT s.project_id, p.worker_node_id, n.install_id, p.abs_path, s.agent_id, s.workflow_mode,
             s.active_workflow_skill, s.archived_at, b.bundle_version
        FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id JOIN worker_nodes n ON n.id=p.worker_node_id
        LEFT JOIN workflow_bundle_state b ON b.id=1 WHERE s.id=$1`, [sessionId]);
  if (!row) throw contextError('NOT_FOUND');
  const cwd = await resolveSessionWorkdir(tx, sessionId);
  const agentId = CodeAgentIdSchema.parse(row.agent_id);
  const workflowMode = CodeWorkflowModeSchema.parse(row.workflow_mode ?? 'nbot');
  const workflowSkill = WorkflowSkillIdSchema.parse(row.active_workflow_skill ?? 'auto');
  const scopeKey = createHmac('sha256', secret).update(JSON.stringify([
    sessionId, row.project_id, row.worker_node_id, row.install_id, row.abs_path, cwd,
  ])).digest('hex');
  const settingsKey = createHash('sha256').update(JSON.stringify([agentId, workflowMode, workflowSkill, row.bundle_version])).digest('hex');
  return { sessionId, cwd, projectId: row.project_id, nodeId: row.worker_node_id, installId: row.install_id,
    workdirKind: cwd === row.abs_path ? 'project' : 'worktree', agentId, workflowMode, workflowSkill, scopeKey, settingsKey,
    archived: Boolean(row.archived_at) };
}

async function readCache(tx: DbTx, sessionId: string): Promise<CachedContext | undefined> {
  const [row] = await tx.query<CachedContext>(`SELECT scope_key, settings_key, worker_node_id, scan_generation::text,
    last_failure_code, snapshot, read_evidence FROM code_session_context_cache WHERE code_session_id=$1`, [sessionId]);
  return row;
}

function matchesScope(row: CachedContext | undefined, scope: ContextScope): row is CachedContext {
  return Boolean(row && row.scope_key === scope.scopeKey && row.settings_key === scope.settingsKey && row.worker_node_id === scope.nodeId);
}

/** 证据仅按当前规则 ID 合并，丢弃旧范围以及不属于快照的自由字段。 */
function mergeReadEvidence(summary: ContextScanSummary, previous: CachedContext['read_evidence']) {
  const evidence: Record<string, ContextReadEvidence> = {};
  const merge = <T extends { id: string; read: ContextReadEvidence | null }>(entry: T): T => {
    const older = ContextReadEvidenceSchema.safeParse(previous?.[entry.id]);
    const read = older.success && (!entry.read || Date.parse(older.data.lastReadAt) > Date.parse(entry.read.lastReadAt))
      ? older.data : entry.read;
    if (read) evidence[entry.id] = read;
    return { ...entry, read };
  };
  return { snapshot: { ...summary, files: summary.files.map(merge), addons: summary.addons.map(merge) }, evidence };
}

export async function assertContextOwner(tx: DbTx, owner: AuthenticatedUser): Promise<void> {
  // 在读取和写入前复验，防止请求等待 Worker 时账号被停用。
  const [active] = await tx.query(`SELECT id FROM users WHERE id=$1 AND role='owner' AND status='active'
    AND token_version=$2 FOR SHARE`, [owner.id, owner.tokenVersion]);
  if (!active) throw authRevokedError();
}

export class CodeSessionContextService {
  private readonly inFlight = new Set<string>();

  constructor(private readonly db: DbContext, private readonly worker: WorkerHub) {}

  private connection(scope: ContextScope) {
    const connection = this.worker.captureCodeContextConnection();
    if (!connection) return { workerState: 'offline', failure: 'WORKER_OFFLINE' } as const;
    if (connection.nodeId !== scope.nodeId || (connection.installId && connection.installId !== scope.installId)) {
      return { workerState: 'offline', failure: 'WORKER_INSTALL_MISMATCH' } as const;
    }
    if (!connection.installId) return { workerState: 'unsupported', failure: 'CONTEXT_UNSUPPORTED' } as const;
    return { workerState: 'online', identity: connection.identity } as const;
  }

  private async dto(tx: DbTx, scope: ContextScope, source: 'cache' | 'fresh', failure?: ContextFailure): Promise<CodeSessionContext> {
    const row = await readCache(tx, scope.sessionId);
    const cached = matchesScope(row, scope) ? row : undefined;
    const lastFailure = ContextFailureSchema.safeParse(cached?.last_failure_code);
    const summary = ContextScanSummarySchema.safeParse(cached?.snapshot);
    const snapshot = summary.success && cached?.last_failure_code !== 'CONTEXT_DIR_FORBIDDEN' ? summary.data : null;
    return { sessionId: scope.sessionId, scopeKey: scope.scopeKey, source: snapshot ? source : 'none',
      workerState: this.connection(scope).workerState, workdirKind: scope.workdirKind, snapshot, addons: snapshot?.addons ?? [],
      prefs: { revision: '0', sessionExcludedIds: [] }, failure: failure ?? (lastFailure.success ? lastFailure.data : null),
      latestDelivery: null };
  }

  /** GET 读取匹配范围的缓存，打开页面不会触发 Worker 或写入时间。 */
  public get(sessionId: string, owner: AuthenticatedUser): Promise<CodeSessionContext> {
    return this.db.withTransaction(async (tx) => {
      await assertContextOwner(tx, owner);
      const scope = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
      const result = await this.dto(tx, scope, 'cache');
      const current = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
      if (current.scopeKey !== scope.scopeKey || current.settingsKey !== scope.settingsKey) throw contextError('CONTEXT_SCOPE_CHANGED');
      return result;
    });
  }

  /** 刷新期间不持有数据库事务，回填前重新验证权限、目录、设置、安装和序列。 */
  public async scan(sessionId: string, owner: AuthenticatedUser): Promise<CodeSessionContext> {
    const gate = <T>(work: (tx: DbTx) => Promise<T>) => withCodeSessionDispatch(this.db, sessionId, () => this.db.withTransaction(work));
    let flightKey: string | undefined;
    try {
      const attempt = await gate(async (tx) => {
        if (!await lockCodeDispatchSlot(tx, sessionId)) throw contextError('NOT_FOUND');
        await assertContextOwner(tx, owner);
        const scope = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
        if (scope.archived) throw contextError('CONFLICT');
        const key = `${scope.scopeKey}:${scope.settingsKey}`;
        if (this.inFlight.has(key)) throw contextError('CONTEXT_SCAN_IN_PROGRESS');
        this.inFlight.add(key);
        flightKey = key;
        const connection = this.connection(scope);
        const [row] = await tx.query<{ scan_generation: string }>(`INSERT INTO code_session_context_cache AS cache
          (code_session_id, scope_key, settings_key, worker_node_id, last_attempt_at, scan_generation)
          VALUES ($1,$2,$3,$4,NOW(),1)
          ON CONFLICT (code_session_id) DO UPDATE SET scope_key=$2, settings_key=$3, worker_node_id=$4,
            last_attempt_at=NOW(), scan_generation=cache.scan_generation+1,
            snapshot=CASE WHEN cache.scope_key=$2 AND cache.settings_key=$3 AND cache.worker_node_id=$4 THEN cache.snapshot END,
            last_scanned_at=CASE WHEN cache.scope_key=$2 AND cache.settings_key=$3 AND cache.worker_node_id=$4 THEN cache.last_scanned_at END,
            last_failure_code=CASE WHEN cache.scope_key=$2 AND cache.settings_key=$3 AND cache.worker_node_id=$4 THEN cache.last_failure_code END,
            read_evidence=CASE WHEN cache.scope_key=$2 AND cache.settings_key=$3 AND cache.worker_node_id=$4 THEN cache.read_evidence ELSE '{}'::jsonb END
          RETURNING scan_generation::text`, [sessionId, scope.scopeKey, scope.settingsKey, scope.nodeId]);
        return { scope, connection, generation: row.scan_generation };
      });
      const { scope, connection, generation } = attempt;
      const result = connection.workerState === 'online' ? await this.requestScan(scope, generation, connection.identity)
        : { failure: connection.failure };
      if (result.failure === 'CONTEXT_SCOPE_CHANGED') throw contextError('CONTEXT_SCOPE_CHANGED');

      const data = await gate(async (tx) => {
        await assertContextOwner(tx, owner);
        const locked = await lockCodeDispatchSlot(tx, sessionId);
        if (!locked) throw contextError('NOT_FOUND');
        if (locked.archived_at) throw contextError('CONFLICT');
        const current = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
        const row = await readCache(tx, sessionId);
        if (!matchesScope(row, scope) || row.scan_generation !== generation || current.scopeKey !== scope.scopeKey ||
            current.settingsKey !== scope.settingsKey) throw contextError('CONTEXT_SCOPE_CHANGED');
        const live = this.connection(current);
        const usable = connection.workerState === 'online' && live.workerState === 'online' && live.identity === connection.identity;
        const summary = usable ? result.summary : undefined;
        const failure = summary ? undefined : (connection.workerState === 'online' && !usable ?
          (live.workerState === 'online' ? 'CONTEXT_SCOPE_CHANGED' : live.failure) : result.failure);
        const saved = summary ? mergeReadEvidence(summary, row.read_evidence) : null;
        const clear = failure === 'CONTEXT_DIR_FORBIDDEN';
        const updated = await tx.query(`UPDATE code_session_context_cache SET last_failure_code=$6,
          snapshot=CASE WHEN $7::jsonb IS NOT NULL THEN $7::jsonb WHEN $9::boolean THEN NULL ELSE snapshot END,
          last_scanned_at=CASE WHEN $8::timestamptz IS NOT NULL THEN $8::timestamptz WHEN $9::boolean THEN NULL ELSE last_scanned_at END,
          read_evidence=CASE WHEN $10::jsonb IS NOT NULL THEN $10::jsonb WHEN $9::boolean THEN '{}'::jsonb ELSE read_evidence END
          WHERE code_session_id=$1 AND scope_key=$2 AND settings_key=$3 AND worker_node_id=$4 AND scan_generation=$5 RETURNING code_session_id`,
        [sessionId, scope.scopeKey, scope.settingsKey, scope.nodeId, generation, failure ?? null,
          saved ? JSON.stringify(saved.snapshot) : null, summary?.lastScannedAt ?? null, clear, saved ? JSON.stringify(saved.evidence) : null]);
        if (!updated.length) throw contextError('CONTEXT_SCOPE_CHANGED');
        return this.dto(tx, current, summary ? 'fresh' : 'cache', failure);
      });
      await assertContextOwner(this.db, owner);
      const latest = await loadContextScope(this.db, sessionId, this.worker.getExpectedToken());
      if (latest.scopeKey !== scope.scopeKey || latest.settingsKey !== scope.settingsKey) throw contextError('CONTEXT_SCOPE_CHANGED');
      this.worker.publishCodeContext(owner.id, { sessionId, scopeKey: data.scopeKey, change: 'scanned' });
      if (data.failure === 'CONTEXT_DIR_FORBIDDEN') throw contextError('CONTEXT_DIR_FORBIDDEN');
      return data;
    } finally {
      if (flightKey) this.inFlight.delete(flightKey);
    }
  }

  private async requestScan(scope: ContextScope, generation: string, identity: object):
    Promise<{ summary?: ContextScanSummary; failure?: ContextFailure }> {
    const { sessionId, projectId, cwd, scopeKey, agentId, workflowMode, workflowSkill } = scope;
    const params = { v: 1, sessionId, projectId, cwd, scopeKey, agentId, workflowMode, workflowSkill, scanGeneration: generation } as const;
    try {
      const response = await this.worker.callWorkerRpc('code.context_scan', params, CONTEXT_SCAN_LIMITS.durationMs + 1_000, identity);
      const json = JSON.stringify(response);
      if (!json || Buffer.byteLength(json) > CONTEXT_SCAN_LIMITS.rpcBytes) return { failure: 'CONTEXT_UNSUPPORTED' };
      const parsed = ContextScanResponseSchema.safeParse(response);
      if (!parsed.success) return { failure: 'CONTEXT_UNSUPPORTED' };
      if (parsed.data.scopeKey !== scopeKey || parsed.data.scanGeneration !== generation) return { failure: 'CONTEXT_SCOPE_CHANGED' };
      if ('failure' in parsed.data) return { failure: parsed.data.failure };
      if (parsed.data.summary.files.some(({ read }) => read && read.purpose !== 'scan') ||
          parsed.data.summary.addons.some(({ read }) => read !== null)) return { failure: 'CONTEXT_UNSUPPORTED' };
      return { summary: parsed.data.summary };
    } catch (error) {
      return { failure: error instanceof AppError && error.statusCode === 504 ? 'CONTEXT_SCAN_TIMEOUT' :
        error instanceof AppError && error.code === 'WORKER_OFFLINE' ? 'WORKER_OFFLINE' : 'CONTEXT_UNSUPPORTED' };
    }
  }
}
