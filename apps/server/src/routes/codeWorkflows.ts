/**
 * 内置 coding_flow 工作流查询、校验刷新与按需安全接入路由（apps/server，全部仅主人可见）
 * 职责：
 * 1) 返回 10 项带通俗简短描述的工作流下拉元数据（auto + 8 项 wf-* + none）；
 * 2) 手动刷新内置副本时由 Worker 校验源目录必备核心文件，任一缺失即原样保留旧副本并报明缺失项；
 * 3) 按需将工作流接入目标项目时强制二次确认 confirmed=true，并跳过已存在同名规则文件绝不覆盖；
 * 4) 已接入项目按 Hub 清单做预览/确认式安全升级，只覆盖 NBot 写入且未改动的文件。
 */
import type { FastifyInstance } from 'fastify';
import {
  BUILTIN_WORKFLOW_SKILLS,
  CodeInjectionPreviewReqSchema,
  createSuccess,
  ErrorCode,
  InjectWorkflowReqSchema,
  UuidSchema,
  WorkflowRefreshReqSchema,
  WorkflowUpgradeApplyReqSchema,
  type InjectWorkflowResp,
  type WorkflowBundleDto,
  type WorkflowSkillMeta,
  type WorkflowSourceKind,
  type WorkflowUpgradeReport,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import type { WorkerHub } from '../ws/workerHub.js';

interface BundleStateRow {
  source_path: string;
  source_kind: string | null;
  bundle_version: string;
  upstream_ref: string | null;
  last_checked_at: Date | string | null;
  last_error: string | null;
  skills_json: WorkflowSkillMeta[];
  refreshed_at: Date | string;
}

interface WorkerWorkflowStatePayload {
  state?: {
    sourceKind?: unknown;
    bundleVersion?: unknown;
    sourcePath?: unknown;
    upstreamRef?: unknown;
    checkedAt?: unknown;
    lastError?: unknown;
  };
  skills?: unknown;
}

interface WorkflowStateWrite {
  sourcePath: string;
  bundleVersion: string;
  skills: WorkflowSkillMeta[];
  sourceKind: WorkflowSourceKind;
  upstreamRef: string | null;
  lastCheckedAt: string;
  lastError: string | null;
  refreshedAt: string;
}

const WORKFLOW_SOURCE_KINDS: readonly WorkflowSourceKind[] = [
  'github',
  'cache',
  'builtin',
  'local',
];
const BUNDLE_STATE_COLUMNS = `source_path, source_kind, bundle_version, upstream_ref, last_checked_at, last_error, skills_json, refreshed_at`;

function isWorkflowSourceKind(value: unknown): value is WorkflowSourceKind {
  return (
    typeof value === 'string' &&
    (WORKFLOW_SOURCE_KINDS as readonly string[]).includes(value)
  );
}

function normalizeSourceKind(value: unknown): WorkflowSourceKind {
  return isWorkflowSourceKind(value) ? value : 'builtin';
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(value);
}

function normalizeSkills(value: unknown): WorkflowSkillMeta[] {
  return Array.isArray(value) && value.length === 10
    ? (value as WorkflowSkillMeta[])
    : [...BUILTIN_WORKFLOW_SKILLS];
}

/** Worker 返回的状态可能来自旧版/异常包；不完整时返回 null 由调用方保留旧版本 */
function parseWorkerWorkflowState(
  payload: WorkerWorkflowStatePayload,
  fallbackSkills: WorkflowSkillMeta[],
  refreshedAt: string = new Date().toISOString()
): WorkflowStateWrite | null {
  const state = payload?.state;
  if (
    !state ||
    !isWorkflowSourceKind(state.sourceKind) ||
    typeof state.bundleVersion !== 'string' ||
    !state.bundleVersion.trim() ||
    typeof state.sourcePath !== 'string' ||
    !state.sourcePath.trim()
  ) {
    return null;
  }
  const sourceKind = state.sourceKind;
  const upstreamRef =
    typeof state.upstreamRef === 'string' && state.upstreamRef.trim()
      ? state.upstreamRef.slice(0, 128)
      : null;
  const checkedAt =
    typeof state.checkedAt === 'string' && Number.isFinite(Date.parse(state.checkedAt))
      ? new Date(state.checkedAt).toISOString()
      : new Date().toISOString();
  const lastError =
    typeof state.lastError === 'string' && state.lastError.trim()
      ? humanWorkflowError(new Error(state.lastError))
      : null;
  return {
    sourcePath: state.sourcePath,
    bundleVersion: state.bundleVersion,
    skills: normalizeSkills(payload.skills ?? fallbackSkills),
    sourceKind,
    upstreamRef,
    lastCheckedAt: checkedAt,
    lastError,
    refreshedAt,
  };
}

/** 把英文/堆栈/文件系统错误统一成家用人话，避免设置页出现英文路径或 ENOENT */
const WORKFLOW_ERROR_FALLBACK =
  '从 GitHub 检查更新失败，请稍后重试，已保留当前版本';
const WORKFLOW_ERROR_ALLOWED_PREFIXES = [
  '网络超时',
  'GitHub 接口限流',
  '仓库或 main 分支不存在',
  '无法连接 GitHub',
  '上游',
  '本地工作流',
  '目标电脑',
  '这台电脑',
  '工作流',
  '从 GitHub',
  '上次',
  '本机工作流状态',
  '随仓内置',
  '缓存',
];

function humanWorkflowError(value: unknown): string {
  if (value instanceof AppError && value.userMessage.trim()) {
    return value.userMessage.slice(0, 2000);
  }
  const raw = value instanceof Error ? value.message : String(value ?? '');
  const message = raw.trim().slice(0, 500);
  if (!message) return WORKFLOW_ERROR_FALLBACK;
  if (/[\r\n]/.test(message)) return WORKFLOW_ERROR_FALLBACK;
  if (/(ENOENT|EPERM|EACCES|Error:|at\s+\S+\s*\()/.test(message)) {
    return WORKFLOW_ERROR_FALLBACK;
  }
  // Windows 盘符、POSIX 绝对路径、UNC 路径都不允许出现在设置页
  if (
    /(^|[\s：:])([A-Za-z]:[\\/]|\/[^\s/]+\/|\\\\[^\\\s]+\\)/.test(message)
  ) {
    return WORKFLOW_ERROR_FALLBACK;
  }
  if (
    !WORKFLOW_ERROR_ALLOWED_PREFIXES.some((prefix) =>
      message.includes(prefix)
    )
  ) {
    return WORKFLOW_ERROR_FALLBACK;
  }
  return message;
}

function toBundleDto(row: BundleStateRow): WorkflowBundleDto {
  return {
    sourcePath: row.source_path,
    sourceKind: normalizeSourceKind(row.source_kind),
    bundleVersion: row.bundle_version,
    upstreamRef: row.upstream_ref ?? null,
    lastCheckedAt: toIsoString(row.last_checked_at),
    lastError: row.last_error ?? null,
    skills:
      Array.isArray(row.skills_json) && row.skills_json.length === 10
        ? row.skills_json
        : [...BUILTIN_WORKFLOW_SKILLS],
    refreshedAt:
      row.refreshed_at instanceof Date
        ? row.refreshed_at.toISOString()
        : String(row.refreshed_at),
  };
}

/** 失败只更新检查时间与原因，绝不覆盖并发成功写入的版本/来源/成功刷新时间 */
async function updateWorkflowCheckFailure(
  dbContext: DbContext,
  lastCheckedAt: string,
  lastError: string
): Promise<void> {
  await dbContext.query(
    `UPDATE workflow_bundle_state
        SET last_checked_at = $1::timestamptz,
            last_error = $2
      WHERE id = 1`,
    [lastCheckedAt, lastError]
  );
}

/** 统一 upsert 单例行；成功/失败都复用同一事务外更新，避免两套 SQL 漂移 */
async function upsertWorkflowState(
  dbContext: DbContext,
  input: WorkflowStateWrite
): Promise<BundleStateRow> {
  const rows = await dbContext.query<BundleStateRow & Record<string, unknown>>(
    `INSERT INTO workflow_bundle_state
       (id, source_path, source_kind, bundle_version, upstream_ref, last_checked_at, last_error, skills_json, refreshed_at)
     VALUES (1, $1, $2, $3, $4, $5::timestamptz, $6, $7::jsonb, $8::timestamptz)
     ON CONFLICT (id) DO UPDATE
       SET source_path = EXCLUDED.source_path,
           source_kind = EXCLUDED.source_kind,
           bundle_version = EXCLUDED.bundle_version,
           upstream_ref = EXCLUDED.upstream_ref,
           last_checked_at = EXCLUDED.last_checked_at,
           last_error = EXCLUDED.last_error,
           skills_json = EXCLUDED.skills_json,
           refreshed_at = EXCLUDED.refreshed_at
     RETURNING ${BUNDLE_STATE_COLUMNS}`,
    [
      input.sourcePath,
      input.sourceKind,
      input.bundleVersion,
      input.upstreamRef,
      input.lastCheckedAt,
      input.lastError,
      JSON.stringify(input.skills),
      input.refreshedAt,
    ]
  );
  return rows[0];
}

/** 确保 workflow_bundle_state 单例行已初始化（随仓默认 10 项技能元数据） */
async function ensureWorkflowBundleRow(
  dbContext: DbContext
): Promise<BundleStateRow> {
  const rows = await dbContext.query<BundleStateRow & Record<string, unknown>>(
    `SELECT ${BUNDLE_STATE_COLUMNS}
     FROM workflow_bundle_state WHERE id = 1`
  );
  if (rows[0]) {
    return rows[0];
  }
  const inserted = await dbContext.query<BundleStateRow & Record<string, unknown>>(
    `INSERT INTO workflow_bundle_state
       (id, source_path, source_kind, bundle_version, skills_json)
     VALUES (1, '../AICodingWorkFlow/coding_flow', 'builtin', 'builtin-v1', $1::jsonb)
     ON CONFLICT (id) DO UPDATE SET id = 1
     RETURNING ${BUNDLE_STATE_COLUMNS}`,
    [JSON.stringify(BUILTIN_WORKFLOW_SKILLS)]
  );
  return inserted[0];
}

interface WorkflowInjectionRow {
  project_id: string;
  bundle_version: string;
  manifest_json: unknown;
  injected_at: Date | string;
  updated_at: Date | string;
}

interface WorkflowInjectionState {
  bundleVersion: string;
  manifest: Record<string, string>;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const WORKFLOW_UPGRADE_VERSION_CODE = 'WORKFLOW_UPGRADE_VERSION_CHANGED';

/** 清单只接受顶层 AGENTS.md 与 .agents/ 下安全相对路径，防止异常数据进入分类 */
function isManagedManifestPath(filePath: string): boolean {
  if (filePath !== 'AGENTS.md' && !filePath.startsWith('.agents/')) {
    return false;
  }
  if (filePath.includes('\\') || filePath.includes('\u0000')) return false;
  return filePath
    .split('/')
    .every(
      (segment) =>
        Boolean(segment) &&
        segment !== '.' &&
        segment !== '..' &&
        !/[<>:"|?*]/.test(segment)
    );
}

/** 只保留“受管相对路径 → SHA-256”，防止异常清单污染分类与落库 */
function normalizeInjectionManifest(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const manifest: Record<string, string> = {};
  for (const [filePath, hash] of Object.entries(
    value as Record<string, unknown>
  )) {
    if (
      typeof filePath === 'string' &&
      isManagedManifestPath(filePath) &&
      typeof hash === 'string' &&
      SHA256_HEX_PATTERN.test(hash)
    ) {
      manifest[filePath] = hash.toLowerCase();
    }
  }
  return manifest;
}

async function loadWorkflowInjection(
  dbContext: DbContext,
  projectId: string
): Promise<WorkflowInjectionState | null> {
  const rows = await dbContext.query<
    WorkflowInjectionRow & Record<string, unknown>
  >(
    `SELECT project_id, bundle_version, manifest_json, injected_at, updated_at
       FROM code_workflow_injections
      WHERE project_id = $1`,
    [projectId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    bundleVersion: row.bundle_version,
    manifest: normalizeInjectionManifest(row.manifest_json),
  };
}

async function saveWorkflowInjection(
  dbContext: DbContext,
  input: {
    projectId: string;
    bundleVersion: string;
    manifest: Record<string, string>;
    createdBy: string | null;
  }
): Promise<void> {
  await dbContext.query(
    `INSERT INTO code_workflow_injections
       (project_id, bundle_version, manifest_json, injected_at, updated_at, created_by)
     VALUES ($1, $2, $3::jsonb, NOW(), NOW(), $4)
     ON CONFLICT (project_id) DO UPDATE
       SET bundle_version = EXCLUDED.bundle_version,
           manifest_json = EXCLUDED.manifest_json,
           created_by = COALESCE(EXCLUDED.created_by, code_workflow_injections.created_by),
           updated_at = NOW()`,
    [
      input.projectId,
      input.bundleVersion,
      JSON.stringify(input.manifest),
      input.createdBy,
    ]
  );
}

async function requireAuthorizedProject(
  dbContext: DbContext,
  projectId: string
): Promise<{ id: string; abs_path: string; worker_node_id: string }> {
  const rows = await dbContext.query<{ id: string; abs_path: string; worker_node_id: string }>(
    `SELECT id, abs_path, worker_node_id FROM authorized_projects WHERE id = $1`,
    [projectId]
  );
  const project = rows[0];
  if (!project) {
    throw new AppError({
      statusCode: 404,
      code: ErrorCode.NOT_FOUND,
      message: `Authorized project ${projectId} not found`,
      userMessage: '未找到该授权项目目录',
    });
  }
  return project;
}

function workflowWorkerOfflineError(): AppError {
  return new AppError({
    statusCode: 409,
    code: ErrorCode.WORKER_OFFLINE,
    message: 'Primary development worker is offline',
    userMessage: '这台电脑当前离线，请先打开并登录 NBot 后再升级工作流',
  });
}

/** 把 Worker 升级错误映射为 409 版本冲突或 400 人话失败，不泄露路径/堆栈 */
function toWorkflowUpgradeAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const separator = raw.indexOf('|');
  const code = separator >= 0 ? raw.slice(0, separator) : '';
  const message = (separator >= 0 ? raw.slice(separator + 1) : raw).trim();
  if (code === WORKFLOW_UPGRADE_VERSION_CODE) {
    return new AppError({
      statusCode: 409,
      code: ErrorCode.VALIDATION_ERROR,
      message: raw || 'Workflow bundle changed before apply',
      userMessage: message || '工作流已更新，请重新预览',
    });
  }
  const safeMessage =
    !message ||
    /[\r\n]/.test(message) ||
    /(Error:|at\s+\S+\s*\(|[A-Za-z]:[\\/]|\\\\[^\\s]+\\)/.test(message)
      ? '升级工作流失败，请检查目标电脑在线与项目目录权限后重试'
      : message.slice(0, 300);
  return new AppError({
    statusCode: 400,
    code: ErrorCode.VALIDATION_ERROR,
    message: raw || 'Workflow upgrade failed',
    userMessage: safeMessage,
  });
}

/** Worker 内存里的当前 bundle 版本；读不到时交给 upgrade 自身再次校验 */
async function readWorkerBundleVersion(
  workerHub: WorkerHub,
  target: WorkflowTarget | null
): Promise<string | null> {
  if (!target) return null;
  try {
    const payload = target.mode === 'legacy'
      ? await workerHub.callWorkerRpc<WorkerWorkflowStatePayload>('workflow.state', {}, 2000)
      : await workerHub.callWorkerRpcForNode<WorkerWorkflowStatePayload>(target.nodeId, 'workflow.state', {}, 2000);
    const version = payload?.state?.bundleVersion;
    return typeof version === 'string' && version.trim() ? version : null;
  } catch {
    return null;
  }
}

type WorkflowTarget = { mode: 'node'; nodeId: string } | { mode: 'legacy' };

export function registerCodeWorkflowRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  workerHub: WorkerHub
): void {
  // Hub 侧工作流变更单飞：检查、回滚、本地刷新共用，防止 GET 同步用旧状态覆盖新状态
  let workflowMutationInFlight = false;
  // 项目级升级单飞：同一项目不允许并发预览确认后重复写盘
  const workflowUpgradeInFlight = new Set<string>();
  const perNodeHub = () =>
    typeof workerHub.captureCodeControlConnectionForNode === 'function' &&
    typeof workerHub.callWorkerRpcForNode === 'function';
  const offlineError = (userMessage = '这台电脑当前离线，请先打开并登录 NBot') => new AppError({
    statusCode: 409,
    code: ErrorCode.WORKER_OFFLINE,
    message: 'Primary development worker is offline',
    userMessage,
  });
  /** 由授权项目反查原节点目标；真实 Hub 无连接即 null，旧测试桩（在线但无节点身份）保留 legacy 形状。 */
  const resolveProjectTarget = (nodeId: string): WorkflowTarget | null => {
    if (!perNodeHub()) return { mode: 'legacy' };
    if (workerHub.captureCodeControlConnectionForNode!(nodeId)) return { mode: 'node', nodeId };
    if (workerHub.isOnline() && workerHub.getActiveNodeId() === null) return { mode: 'legacy' };
    return null;
  };
  const readSelector = (request: { query?: unknown; body?: unknown }): string | null => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
      ? (request.body as Record<string, unknown>) : {};
    const raw = query.installId !== undefined ? query.installId : body.installId;
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new AppError({
        statusCode: 400, code: ErrorCode.VALIDATION_ERROR,
        message: 'installId must be a UUID string', userMessage: '电脑标识格式不正确',
      });
    }
    return UuidSchema.parse(raw.trim()).toLowerCase();
  };
  /** 全局工作流操作的目标解析：显式 installId 优先；多在线候选缺目标返回 409 TARGET_REQUIRED。 */
  const resolveGlobalTarget = async (
    request: { query?: unknown; body?: unknown; authUser?: { id?: string } }
  ): Promise<WorkflowTarget | null> => {
    if (!perNodeHub()) return workerHub.isOnline() ? { mode: 'legacy' } : null;
    const selector = readSelector(request);
    if (selector) {
      const [binding] = await dbContext.query<{
        owner_id: string; node_id: string | null; phase: string; bound_at: Date | string | null;
      }>(
        `SELECT owner_id::text AS owner_id, node_id::text AS node_id, phase, bound_at
           FROM worker_device_bindings WHERE install_id = $1::uuid`,
        [selector]
      );
      if (binding) {
        if (request.authUser?.id && binding.owner_id !== request.authUser.id) {
          throw new AppError({
            statusCode: 404, code: ErrorCode.NOT_FOUND,
            message: 'Worker device not found', userMessage: '未找到这台电脑的配对记录',
          });
        }
        if (binding.phase !== 'active' || !binding.bound_at || !binding.node_id) {
          throw new AppError({
            statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
            message: 'Target desktop device is not active', userMessage: '这台电脑尚未完成配对确认，请先在这台电脑上线',
          });
        }
        return { mode: 'node', nodeId: binding.node_id };
      }
      const [cliNode] = await dbContext.query<{ id: string }>(
        `SELECT n.id::text AS id FROM worker_nodes n
          WHERE n.install_id = $1
            AND NOT EXISTS (SELECT 1 FROM worker_device_bindings b WHERE b.node_id = n.id)
          LIMIT 1`,
        [selector]
      );
      if (!cliNode) {
        throw new AppError({
          statusCode: 404, code: ErrorCode.NOT_FOUND,
          message: 'Worker install not found', userMessage: '未找到这台电脑的登记记录',
        });
      }
      return { mode: 'node', nodeId: cliNode.id };
    }
    const onlineIds = workerHub.getOnlineNodeIds?.() ?? [];
    if (onlineIds.length > 1) {
      throw new AppError({
        statusCode: 409, code: 'TARGET_REQUIRED',
        message: 'Multiple online worker targets; installId selector is required',
        userMessage: '检测到多台在线的电脑，请先选择要操作哪一台电脑',
      });
    }
    if (onlineIds.length === 1) return { mode: 'node', nodeId: onlineIds[0] };
    if (workerHub.isOnline() && workerHub.getActiveNodeId() === null) return { mode: 'legacy' };
    return null;
  };
  const requireReachableTarget = (target: WorkflowTarget | null, error: () => AppError): WorkflowTarget => {
    if (!target) throw error();
    if (target.mode === 'node' && !workerHub.captureCodeControlConnectionForNode!(target.nodeId)) {
      throw error();
    }
    return target;
  };
  /** 按目标连接发 RPC；CLI/legacy 保留原参数数量（未传超时的调用仍为两参）。 */
  const callTargetRpc = <T>(
    target: WorkflowTarget,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T> => {
    if (target.mode === 'legacy') {
      return timeoutMs === undefined
        ? workerHub.callWorkerRpc<T>(method, params)
        : workerHub.callWorkerRpc<T>(method, params, timeoutMs);
    }
    return workerHub.callWorkerRpcForNode<T>(target.nodeId, method, params, timeoutMs);
  };

  // 1. 获取 10 项内置工作流元数据列表（仅主人）
  app.get(
    '/api/v1/code/workflows',
    { preHandler: [guards.requireOwner] },
    async () => {
      const current = await ensureWorkflowBundleRow(dbContext);
      // Worker 在线时以 Worker 内存状态为准（重启后可能是 cache/builtin/local），
      // 同步失败/离线则回退 DB 上次状态，不阻塞设置页。多机时取确定展示默认：CLI 优先，否则最小节点 ID。
      if (!workflowMutationInFlight) {
        let target: WorkflowTarget | null = null;
        if (!perNodeHub()) {
          target = workerHub.isOnline() ? { mode: 'legacy' } : null;
        } else {
          const onlineIds = workerHub.getOnlineNodeIds?.() ?? [];
          const cliActive = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
          if (cliActive && onlineIds.includes(cliActive)) target = { mode: 'node', nodeId: cliActive };
          else if (onlineIds.length) target = { mode: 'node', nodeId: [...onlineIds].sort()[0] };
          else if (workerHub.isOnline() && workerHub.getActiveNodeId() === null) target = { mode: 'legacy' };
        }
        if (target) {
          try {
            const payload = await callTargetRpc<WorkerWorkflowStatePayload>(target, 'workflow.state', {}, 2000);
            const parsed = parseWorkerWorkflowState(
              payload,
              normalizeSkills(current.skills_json),
              toIsoString(current.refreshed_at) ?? new Date().toISOString()
            );
            if (parsed) {
              const synced = await upsertWorkflowState(dbContext, parsed);
              return createSuccess(toBundleDto(synced));
            }
          } catch {
            // 旧 Worker / 离线 / 超时：保留 DB 上次状态
          }
        }
      }
      return createSuccess(toBundleDto(current));
    }
  );

  // 2. 从固定 GitHub 仓库手动检查更新（Worker 直连；成功才切版本，失败保留旧版本并写原因）
  app.post(
    '/api/v1/code/workflows/check-github',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      // Hub 侧单飞：两个标签页同时点也只允许一个检查进入 Worker
      if (workflowMutationInFlight) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Workflow check already in progress',
          userMessage: '正在处理工作流更新，请稍候',
        });
      }
      workflowMutationInFlight = true;
      try {
        const current = await ensureWorkflowBundleRow(dbContext);
        const target = requireReachableTarget(
          await resolveGlobalTarget(request),
          () => offlineError('这台电脑当前离线，请先打开并登录 NBot 后再检查工作流更新')
        );

        let payload: WorkerWorkflowStatePayload;
        try {
          payload = await callTargetRpc<WorkerWorkflowStatePayload>(
            target,
            'workflow.check_github',
            {},
            20000
          );
        } catch (err) {
          const userMessage = humanWorkflowError(err);
          // 失败只更新检查时间/原因，不碰版本、来源与上次成功刷新时间
          await updateWorkflowCheckFailure(
            dbContext,
            new Date().toISOString(),
            userMessage
          );
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: userMessage,
            userMessage,
          });
        }

        const parsed = parseWorkerWorkflowState(
          payload,
          normalizeSkills(current.skills_json)
        );
        // 检查更新的成功响应必须明确是 github 且带合法 main@<sha>；缺字段一律按失败处理
        if (
          !parsed ||
          parsed.sourceKind !== 'github' ||
          !parsed.upstreamRef ||
          !/^main@[0-9a-f]{7,64}$/i.test(parsed.upstreamRef)
        ) {
          const userMessage = '目标电脑返回的工作流状态不完整，已保留当前版本';
          await updateWorkflowCheckFailure(
            dbContext,
            new Date().toISOString(),
            userMessage
          );
          throw new AppError({
            statusCode: 502,
            code: ErrorCode.INTERNAL_ERROR,
            message: userMessage,
            userMessage,
          });
        }

        const updated = await upsertWorkflowState(dbContext, parsed);
        return createSuccess(toBundleDto(updated));
      } finally {
        workflowMutationInFlight = false;
      }
    }
  );

  // 2.1 回滚到随仓内置（仅主人；Worker 写 active.json 持久化，缓存保留）
  app.post(
    '/api/v1/code/workflows/use-builtin',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      if (workflowMutationInFlight) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Workflow mutation already in progress',
          userMessage: '正在处理工作流更新，请稍候',
        });
      }
      workflowMutationInFlight = true;
      try {
        const current = await ensureWorkflowBundleRow(dbContext);
        const target = requireReachableTarget(
          await resolveGlobalTarget(request),
          () => offlineError('这台电脑当前离线，请先打开并登录 NBot 后再回滚工作流')
        );

        let payload: WorkerWorkflowStatePayload;
        try {
          payload = await callTargetRpc<WorkerWorkflowStatePayload>(
            target,
            'workflow.use_builtin',
            {},
            8000
          );
        } catch (err) {
          const userMessage = humanWorkflowError(err);
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: userMessage,
            userMessage,
          });
        }

        const parsed = parseWorkerWorkflowState(
          payload,
          normalizeSkills(current.skills_json)
        );
        if (!parsed || parsed.sourceKind !== 'builtin') {
          const userMessage = '目标电脑返回的回滚状态不完整，已保留当前版本';
          throw new AppError({
            statusCode: 502,
            code: ErrorCode.INTERNAL_ERROR,
            message: userMessage,
            userMessage,
          });
        }

        const updated = await upsertWorkflowState(dbContext, parsed);
        return createSuccess(toBundleDto(updated));
      } finally {
        workflowMutationInFlight = false;
      }
    }
  );

  // 3. 从目标电脑本地源目录校验并刷新内置工作流副本（缺任何核心文件均保留原副本不覆盖）
  app.post(
    '/api/v1/code/workflows/refresh',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      if (workflowMutationInFlight) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Workflow mutation already in progress',
          userMessage: '正在处理工作流更新，请稍候',
        });
      }
      workflowMutationInFlight = true;
      try {
        const body = WorkflowRefreshReqSchema.parse(request.body ?? {});
        const current = await ensureWorkflowBundleRow(dbContext);
        const targetSourcePath = body.sourcePath ?? current.source_path;
        const target = requireReachableTarget(await resolveGlobalTarget(request), () => offlineError());

        let refreshed: {
          sourcePath: string;
          bundleVersion: string;
          skills: WorkflowSkillMeta[];
        };
        try {
          refreshed = await callTargetRpc(target, 'workflow.refresh', {
            sourcePath: targetSourcePath,
          });
        } catch (err) {
          if (err instanceof AppError) {
            throw err;
          }
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: err instanceof Error ? err.message : 'Workflow refresh failed',
            userMessage: humanWorkflowError(err),
          });
        }

        const updated = await dbContext.query<BundleStateRow & Record<string, unknown>>(
          `INSERT INTO workflow_bundle_state
             (id, source_path, source_kind, bundle_version, upstream_ref, last_checked_at, last_error, skills_json, refreshed_at)
           VALUES (1, $1, 'local', $2, NULL, NOW(), NULL, $3::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE
             SET source_path = EXCLUDED.source_path,
                 source_kind = 'local',
                 bundle_version = EXCLUDED.bundle_version,
                 upstream_ref = NULL,
                 last_checked_at = NOW(),
                 last_error = NULL,
                 skills_json = EXCLUDED.skills_json,
                 refreshed_at = NOW()
           RETURNING ${BUNDLE_STATE_COLUMNS}`,
          [
            refreshed.sourcePath,
            refreshed.bundleVersion,
            JSON.stringify(refreshed.skills),
          ]
        );
        return createSuccess(toBundleDto(updated[0]));
      } finally {
        workflowMutationInFlight = false;
      }
    }
  );

  // 3.1 注入只读预览：由 Worker 按当前技能拼接，未上线时明确拒绝，绝不缓存假数据
  app.post(
    '/api/v1/code/workflow/injection-preview',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = CodeInjectionPreviewReqSchema.parse(request.body ?? {});
      let cwd: string | undefined;
      let target: WorkflowTarget;
      if (body.projectId) {
        const project = await dbContext.query<{ abs_path: string; worker_node_id: string }>(
          `SELECT abs_path, worker_node_id FROM authorized_projects WHERE id = $1`,
          [body.projectId]
        );
        if (project.length === 0) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Authorized project ${body.projectId} not found`,
            userMessage: '所选项目目录未在授权清单中',
          });
        }
        cwd = project[0].abs_path;
        target = requireReachableTarget(
          resolveProjectTarget(project[0].worker_node_id),
          () => new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Primary development worker is offline',
            userMessage: '目标电脑离线，无法读取注入内容',
          })
        );
      } else {
        target = requireReachableTarget(
          await resolveGlobalTarget(request),
          () => new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Primary development worker is offline',
            userMessage: '目标电脑离线，无法读取注入内容',
          })
        );
      }
      try {
        const preview = await callTargetRpc<{
          finalPrompt: string;
          sources: string[];
          bundleVersion: string;
          detectedProjectRules: string[];
          truncated: boolean;
        }>(
          target,
          'workflow.preview_injection',
          {
            skill: body.skill ?? 'auto',
            workflowMode: body.workflowMode,
            cwd,
            userPrompt: body.userPrompt,
          },
          8000
        );
        return createSuccess(preview);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: err instanceof Error ? err.message : 'Injection preview failed',
          userMessage: err instanceof Error && err.message.startsWith('工作流')
            ? humanWorkflowError(err) : '无法读取注入内容，请确认目标电脑在线后重试',
        });
      }
    }
  );

  // 4. 按需将内置工作流安全接入指定已授权项目（必须 confirmed=true，绝不覆盖项目已有同名规则文件）
  app.post(
    '/api/v1/code/projects/:id/inject-workflow',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = InjectWorkflowReqSchema.parse(request.body);

      const proj = await requireAuthorizedProject(dbContext, id);
      const target = requireReachableTarget(resolveProjectTarget(proj.worker_node_id), () => offlineError());

      try {
        const res = await callTargetRpc<InjectWorkflowResp>(
          target,
          'workflow.inject',
          {
            targetDir: proj.abs_path,
            confirmed: body.confirmed,
          }
        );
        // 新 Worker 会回传本次复制文件的哈希；与旧清单合并，保留此前已记录的受管文件，
        // 让后续「升级已接入工作流」能安全判断哪些文件仍是 NBot 写入且未改动。
        if (res.manifest && res.bundleVersion) {
          try {
            const existing = await loadWorkflowInjection(dbContext, id);
            await saveWorkflowInjection(dbContext, {
              projectId: id,
              bundleVersion: res.bundleVersion,
              manifest: {
                ...(existing?.manifest ?? {}),
                ...normalizeInjectionManifest(res.manifest),
              },
              createdBy: request.authUser?.id ?? null,
            });
          } catch (err) {
            request.log.error(
              { err },
              '工作流接入成功但升级清单保存失败，下次升级会按无清单安全跳过'
            );
          }
        }
        return createSuccess(res);
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: err instanceof Error ? err.message : 'Inject workflow failed',
          userMessage:
            err instanceof Error
              ? err.message
              : '接入内置工作流失败，请检查目标电脑目录权限',
        });
      }
    }
  );

  // 5. 已接入项目的工作流升级预览（只读：不写项目、不写清单）
  app.post(
    '/api/v1/code/projects/:id/workflow-upgrade/preview',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const project = await requireAuthorizedProject(dbContext, id);
      const target = requireReachableTarget(resolveProjectTarget(project.worker_node_id), workflowWorkerOfflineError);
      const previous = await loadWorkflowInjection(dbContext, id);
      try {
        const report = await callTargetRpc<WorkflowUpgradeReport>(
          target,
          'workflow.upgrade_preview',
          {
            targetDir: project.abs_path,
            previousManifest: previous?.manifest ?? {},
          },
          15000
        );
        return createSuccess(report);
      } catch (err) {
        throw toWorkflowUpgradeAppError(err);
      }
    }
  );

  // 6. 确认执行升级：只覆盖 NBot 写入且未改动的文件，成功后写回合清单
  app.post(
    '/api/v1/code/projects/:id/workflow-upgrade',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = WorkflowUpgradeApplyReqSchema.parse(request.body ?? {});
      if (workflowUpgradeInFlight.has(id)) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Workflow upgrade already in progress for this project',
          userMessage: '该项目正在升级工作流，请稍候',
        });
      }
      workflowUpgradeInFlight.add(id);

      try {
        const project = await requireAuthorizedProject(dbContext, id);
        const target = requireReachableTarget(resolveProjectTarget(project.worker_node_id), workflowWorkerOfflineError);

        // 预览后工作流可能已更新：先按 Worker 当前版本做一次快速校验，
        // Worker 在执行时还会再次校验，避免预览与写入不一致。
        const currentVersion = await readWorkerBundleVersion(workerHub, target);
        if (
          currentVersion &&
          currentVersion !== body.expectedBundleVersion
        ) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Workflow bundle changed before apply',
            userMessage: '工作流已更新，请重新预览',
          });
        }

        const previous = await loadWorkflowInjection(dbContext, id);
        const report = await callTargetRpc<WorkflowUpgradeReport>(
          target,
          'workflow.upgrade',
          {
            targetDir: project.abs_path,
            previousManifest: previous?.manifest ?? {},
            expectedBundleVersion: body.expectedBundleVersion,
          },
          30000
        );

        // 清单只记录执行后 Worker 回报的成功写入哈希；保存失败不改变本次文件结果，
        // 下次预览会按“已是新版”重新对齐清单。
        try {
          await saveWorkflowInjection(dbContext, {
            projectId: id,
            bundleVersion: report.bundleVersion,
            manifest: normalizeInjectionManifest(report.manifest),
            createdBy: request.authUser?.id ?? null,
          });
        } catch (err) {
          request.log.error(
            { err },
            '工作流升级成功但清单保存失败，下次升级会按无清单/已是新版安全处理'
          );
        }
        return createSuccess(report);
      } catch (err) {
        throw toWorkflowUpgradeAppError(err);
      } finally {
        workflowUpgradeInFlight.delete(id);
      }
    }
  );
}
