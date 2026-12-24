/**
 * Code 敏感操作永久审批决议与可选备用外部提醒通道路由（apps/server，全部仅主人访问）
 * 职责：
 * 1) 承接本地 Worker 上报的敏感操作审批申请，永久保持 pending 状态（绝无超时自动批准）并异步触发备用提醒；
 * 2) POST /code/approvals/:id/decision 通过数据库条件乐观锁 WHERE status='pending' 防并发双点，重复提交返 409 ALREADY_RESOLVED；
 * 3) 目标电脑断线时联动将全部 pending 审批置为 interrupted_offline 并通知主人三端；
 * 4) 提供备用外部提醒通道（ntfy/飞书/企微/通用 Webhook）加密配置与脱敏回显。
 */
import type { FastifyInstance } from 'fastify';
import {
  invalidatePendingAttentionSources, publishAttentionChange, reconcileStaleWaitingStateTx, recordPendingAttention,
  recordRunAttention, settlePendingAttention, withAttentionWriteBatch, sourceActivitySql, sourceCardClassSql,
  sourceInactiveReasonSql,
} from '../services/codeAttention.js';
import {
  buildApprovalMatchKey,
  CodeApprovalDecisionReqSchema,
  createSuccess,
  ErrorCode,
  NotifyChannelUpsertReqSchema,
  UuidSchema,
  type CodeAgentId,
  type CodeApprovalActionType,
  type CodeApprovalDto,
  type CodeApprovalScope,
  type CodeApprovalStatus,
  type CodePermissionMode,
  type CodeSourceInactiveReason,
  type NotifyChannelDto,
  type NotifyChannelType,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { encryptSecret, maskApiKey } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import type { BackupNotifier } from '../services/backupNotifier.js';
import {
  closeActiveCodeDispatch, codeStopEpoch, codeStopPending, lockCodeDispatchSlot,
  withCodeNodeAuthorization, withCodeSessionDispatch, writeCodeStopWithCascade,
} from '../services/codeDispatchState.js';
import { lockDeviceBindingByNodeTx, readDeviceBindingByNode } from '../services/workerDeviceDispatch.js';
import type { ClientHub } from '../ws/clientHub.js';
import type { WorkerHub } from '../ws/workerHub.js';
import type { CodeRoutesOptions } from './code.js';

interface ApprovalJoinedRow {
  id: string;
  code_session_id: string;
  session_title: string;
  project_name: string;
  agent_id: CodeAgentId;
  worker_req_id: string;
  provider_req_id: string | null;
  provider_option_id: string | null;
  options_json: Array<{ kind: string; label: string; optionId: string }>;
  feedback: string | null;
  action_type: CodeApprovalActionType;
  target_path: string | null;
  diff_text: string | null;
  command_text: string | null;
  status: CodeApprovalStatus;
  scope: CodeApprovalScope;
  permission_mode: CodePermissionMode | null;
  decision_kind: string | null;
  match_key: string | null;
  rule_id: string | null;
  delivery_status: string;
  received_at: Date | string | null;
  closed_reason: string | null;
  mcp_server: string | null;
  mcp_tool: string | null;
  project_id: string;
  worker_node_id: string;
  decided_at: Date | string | null;
  created_at: Date | string;
  card_class?: 'active' | 'history';
  inactive_reason?: CodeSourceInactiveReason | null;
  source_active?: boolean;
}

/** S17：归档截止前遗留/失效的旧审批不是已决结果，固定返回不可操作冲突。 */
function inactiveApprovalError(): AppError {
  return new AppError({
    statusCode: 409,
    code: ErrorCode.VALIDATION_ERROR,
    message: 'Approval is no longer active',
    userMessage: '该旧审批已失效，不能再处理',
  });
}

function computeMatchKey(
  actionType: CodeApprovalActionType,
  targetPath: string | null,
  commandText: string | null
): string {
  return buildApprovalMatchKey(actionType, targetPath, commandText);
}

/** 按 NBot 决议挑选 provider 原生选项；优先精确 kind，其次首个同向选项 */
function pickProviderOptionId(
  options: Array<{ kind: string; label: string; optionId: string }> | undefined,
  decision: 'approve' | 'reject' | 'abort'
): string | null {
  if (!Array.isArray(options) || options.length === 0) return null;
  const preferredKinds =
    decision === 'approve'
      ? ['allow_once', 'allow_always']
      : decision === 'reject'
        ? ['reject_once', 'reject_always']
        : ['abort', 'cancel'];
  for (const kind of preferredKinds) {
    const hit = options.find((o) => o.kind === kind);
    if (hit?.optionId) return hit.optionId;
  }
  return options[0]?.optionId ?? null;
}

interface NotifyChannelDbRow {
  id: string;
  channel_type: NotifyChannelType;
  name: string;
  endpoint_enc: string;
  secret_enc: string | null;
  enabled: boolean;
  last_error: string | null;
  updated_at: Date | string;
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

function toApprovalDto(row: ApprovalJoinedRow): CodeApprovalDto {
  if (row.card_class !== 'active' && row.card_class !== 'history') {
    throw new AppError({
      statusCode: 500, code: ErrorCode.INTERNAL_ERROR,
      message: 'Approval cardClass projection missing', userMessage: '审批卡暂时无法读取，请稍后重试',
    });
  }
  return {
    id: row.id,
    cardClass: row.card_class,
    ...(row.inactive_reason ? { inactiveReason: row.inactive_reason } : {}),
    codeSessionId: row.code_session_id,
    sessionTitle: row.session_title,
    projectName: row.project_name,
    agentId: row.agent_id,
    workerReqId: row.worker_req_id,
    providerReqId: row.provider_req_id,
    actionType: row.action_type,
    targetPath: row.target_path,
    diffText: row.diff_text,
    commandText: row.command_text,
    status: row.status,
    scope: row.scope,
    permissionMode: row.permission_mode ?? undefined,
    decisionKind:
      row.decision_kind === 'once' ||
      row.decision_kind === 'always' ||
      row.decision_kind === 'deny'
        ? row.decision_kind
        : null,
    ruleId: row.rule_id,
    options: Array.isArray(row.options_json) ? row.options_json : [],
    providerOptionId: row.provider_option_id,
    feedback: row.feedback,
    deliveryStatus:
      row.delivery_status === 'submitted' ||
      row.delivery_status === 'received' ||
      row.delivery_status === 'stale'
        ? row.delivery_status
        : 'pending',
    receivedAt: row.received_at ? toIso(row.received_at) : null,
    closedReason: row.closed_reason,
    mcpServer: row.mcp_server,
    mcpTool: row.mcp_tool,
    decidedAt: row.decided_at ? toIso(row.decided_at) : null,
    createdAt: toIso(row.created_at),
  };
}

/** 对 Webhook / ntfy URL 做域名+尾部脱敏展示，绝不回显明文完整密钥链接 */
function maskEndpointDisplay(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    const tail = u.pathname.length > 6 ? `****${u.pathname.slice(-4)}` : '****';
    return `${u.protocol}//${u.host}/${tail}`;
  } catch {
    return maskApiKey(endpoint);
  }
}

function toChannelDto(row: NotifyChannelDbRow, plainEndpoint?: string): NotifyChannelDto {
  return {
    id: row.id,
    channelType: row.channel_type,
    name: row.name,
    endpointMask: plainEndpoint
      ? maskEndpointDisplay(plainEndpoint)
      : 'https://****（已加密存储）',
    hasSecret: Boolean(row.secret_enc),
    enabled: row.enabled,
    lastError: row.last_error,
    updatedAt: toIso(row.updated_at),
  };
}

export function registerCodeApprovalRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  clientHub: ClientHub,
  workerHub: WorkerHub,
  backupNotifier: BackupNotifier,
  codeRoutesOptions: CodeRoutesOptions,
  masterKey?: string
): void {
  // 挂载待处理审批数查询钩子供 GET /code/status 汇总；S17 只计仍活动的原单。
  codeRoutesOptions.getPendingApprovalsCount = async () => {
    const rows = await dbContext.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM code_approvals a
         JOIN code_sessions s ON s.id = a.code_session_id
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE ${sourceActivitySql('s', 'a')}`
    );
    return Number(rows[0]?.cnt ?? 0);
  };

  // 挂载会话中止联动钩子：原子关闭目标会话全部 pending 审批与提问卡并推送主人三端
  codeRoutesOptions.onSessionAborted = async (sessionId: string, approvalIds?: string[], questionIds?: string[]) => {
    if (approvalIds && questionIds) {
      const decidedAt = new Date().toISOString();
      for (const approvalId of approvalIds) clientHub.broadcastToRole('owner', 'code.approval.resolved', {
        approvalId, codeSessionId: sessionId, status: 'aborted', decidedAt,
      });
      for (const questionId of questionIds) clientHub.broadcastToRole('owner', 'code.question.closed', {
        questionId, codeSessionId: sessionId, status: 'closed', closedReason: '会话已中止，提问失效',
      });
      return;
    }
    const { cancelled, closedQuestions, attention } = await withCodeSessionDispatch(dbContext, sessionId, () => dbContext.withTransaction(
      async (tx) => {
        await lockCodeDispatchSlot(tx, sessionId);
        const cancelled = await tx.query<{ id: string }>(
          `UPDATE code_approvals a
           SET status = 'aborted', decided_at = NOW()
           FROM code_sessions s
           WHERE a.code_session_id = $1 AND s.id = a.code_session_id AND a.status = 'pending'
             AND (s.attention_archived_through_at IS NULL OR a.created_at > s.attention_archived_through_at)
           RETURNING a.id`,
          [sessionId]
        );
        // 提问卡与审批卡同一事务失效，杜绝「审批已关、提问还能点」的中间态
        const closedQuestions = await tx.query<{
          id: string;
          code_session_id: string;
        }>(
          `UPDATE code_questions q
           SET status = 'closed', closed_reason = $2, answered_at = NOW()
           FROM code_sessions s
           WHERE q.code_session_id = $1 AND s.id = q.code_session_id AND q.status = 'pending'
             AND (s.attention_archived_through_at IS NULL OR q.created_at > s.attention_archived_through_at)
           RETURNING q.id, q.code_session_id`,
          [sessionId, '会话已中止，提问失效']
        );
        const attention = await settlePendingAttention(tx, sessionId,
          { approvalIds: cancelled.map(({ id }) => id), questionIds: closedQuestions.map(({ id }) => id) }, 'source_invalid');
        return { cancelled, closedQuestions, attention };
      }
    ));

    publishAttentionChange(clientHub, attention);
    const decidedAt = new Date().toISOString();
    for (const row of cancelled) {
      clientHub.broadcastToRole('owner', 'code.approval.resolved', {
        approvalId: row.id,
        codeSessionId: sessionId,
        status: 'aborted',
        decidedAt,
      });
    }
    for (const row of closedQuestions) {
      clientHub.broadcastToRole('owner', 'code.question.closed', {
        questionId: row.id,
        codeSessionId: row.code_session_id,
        status: 'closed',
        closedReason: '会话已中止，提问失效',
      });
    }
  };

  // 挂载 Worker 敏感操作申请入库钩子：永久 pending + 仅推主人 + 异步触发备用通知（失败不阻塞）
  workerHub.hooks.onApprovalRequested = async (req) => {
    const sessRows = await dbContext.query<{
      id: string;
      title: string;
      agent_id: CodeAgentId;
      project_name: string;
      project_id: string;
      worker_node_id: string;
      permission_mode: CodePermissionMode | null;
    }>(
      `SELECT s.id, s.title, s.agent_id, s.project_id, s.permission_mode,
              p.name AS project_name, p.worker_node_id
       FROM code_sessions s
       JOIN authorized_projects p ON p.id = s.project_id
       WHERE s.id = $1`,
      [req.sessionId]
    );
    const sess = sessRows[0];
    if (!sess) return;

    // WorkerHub 持有该会话的 G，事务先锁 S 再处理审批行。
    const inserted = await dbContext.withTransaction(async (tx) => {
      const slot = await lockCodeDispatchSlot(tx, req.sessionId);
      if (!slot || slot.archived_at || slot.status === 'aborted' || slot.status === 'interrupted_offline' || codeStopPending(slot)) return;
      const rows = await tx.query<{ id: string; created_at: Date | string }>(
        `INSERT INTO code_approvals
           (code_session_id, worker_req_id, provider_req_id, action_type, target_path, diff_text, command_text,
            status, scope, permission_mode, match_key, options_json, mcp_server, mcp_tool)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10, $11::jsonb, $12, $13)
         ON CONFLICT (worker_req_id) DO NOTHING
         RETURNING id, created_at`,
        [
          req.sessionId,
          req.workerReqId,
          req.providerReqId ?? null,
          req.actionType,
          req.targetPath ?? null,
          req.diffText ?? null,
          req.commandText ?? null,
          req.scope ?? 'inside',
          req.permissionMode ?? sess.permission_mode ?? null,
          req.matchKey ??
            computeMatchKey(
              req.actionType,
              req.targetPath ?? null,
              req.commandText ?? null
            ),
          JSON.stringify(req.options ?? []),
          req.mcpServer ?? null,
          req.mcpTool ?? null,
        ]
      );
      if (rows[0]) await tx.query(
        `UPDATE code_sessions SET status = 'waiting_approval', updated_at = NOW() WHERE id = $1`,
        [req.sessionId]
      );
      const row = rows[0];
      if (!row) return;
      return { ...row, attention: await recordPendingAttention(tx, req.sessionId, 'approval', row.id) };
    });

    if (!inserted) return;
    const dto: CodeApprovalDto = {
      id: inserted.id,
      cardClass: 'active',
      codeSessionId: req.sessionId,
      sessionTitle: sess.title,
      projectName: sess.project_name,
      agentId: sess.agent_id,
      workerReqId: req.workerReqId,
      providerReqId: req.providerReqId ?? null,
      actionType: req.actionType,
      targetPath: req.targetPath ?? null,
      diffText: req.diffText ?? null,
      commandText: req.commandText ?? null,
      status: 'pending',
      scope: req.scope ?? 'inside',
      permissionMode: req.permissionMode ?? sess.permission_mode ?? undefined,
      decisionKind: null,
      ruleId: null,
      options: req.options ?? [],
      providerOptionId: null,
      feedback: null,
      deliveryStatus: 'pending',
      receivedAt: null,
      closedReason: null,
      mcpServer: req.mcpServer ?? null,
      mcpTool: req.mcpTool ?? null,
      decidedAt: null,
      createdAt: toIso(inserted.created_at),
    };

    return () => {
      publishAttentionChange(clientHub, inserted.attention);
      clientHub.broadcastToRole('owner', 'code.approval.requested', { approval: dto });
      backupNotifier.notifyApprovalAsync({
        approvalId: dto.id,
        actionType: dto.actionType,
      });
    };
  };

  // 1. 查询 Code 审批列表（仅主人；支持按 status / sessionId 过滤）
  app.get(
    '/api/v1/code/approvals',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const query = request.query as { status?: string; sessionId?: string; sourceId?: string };
      const conditions: string[] = [];
      const params: unknown[] = [];
      const activeCondition = sourceActivitySql('s', 'a');
      const pushStatusFilter = () => {
        if (!query.status) return;
        if (query.status === 'pending') {
          // status=pending 只返回活动卡；旧 pending 虽源行仍 pending，但不得出现在活动列表。
          conditions.push(activeCondition);
        } else {
          params.push(query.status);
          conditions.push(`a.status = $${params.length}`);
        }
      };

      if (query.sessionId) {
        UuidSchema.parse(query.sessionId);
        params.push(query.sessionId);
        conditions.push(`a.code_session_id = $${params.length}`);
      }
      if (query.sourceId !== undefined) {
        const sourceId = UuidSchema.parse(query.sourceId).toLowerCase();
        if (!query.sessionId) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'sourceId lookup requires sessionId',
            userMessage: '按来源事项找回审批时需要同时指定会话',
          });
        }
        params.push(sourceId);
        conditions.push(`a.id = $${params.length}`);
        pushStatusFilter();
        // 带原 UUID 的普通读取可返回已决只读历史或活动卡；旧 pending 与精确活动直达一律排除。
        if (!query.status) conditions.push(`(a.status <> 'pending' OR ${activeCondition})`);
      } else {
        pushStatusFilter();
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = await dbContext.query<
        ApprovalJoinedRow & Record<string, unknown>
      >(
        `SELECT a.id, a.code_session_id, s.title AS session_title, p.name AS project_name,
                s.agent_id, a.worker_req_id, a.provider_req_id, a.provider_option_id,
                a.options_json, a.feedback, a.action_type, a.target_path, a.diff_text,
                a.command_text, a.status, a.scope, a.permission_mode, a.decision_kind,
                a.match_key, a.rule_id, s.project_id, p.worker_node_id,
                a.delivery_status, a.received_at, a.closed_reason, a.mcp_server, a.mcp_tool,
                a.decided_at, a.created_at,
                ${sourceCardClassSql('s', 'a')} AS card_class,
                ${sourceInactiveReasonSql('s', 'a')} AS inactive_reason
         FROM code_approvals a
         JOIN code_sessions s ON s.id = a.code_session_id
         JOIN authorized_projects p ON p.id = s.project_id
         ${whereClause}
         ORDER BY CASE WHEN ${activeCondition} THEN 0 WHEN a.status <> 'pending' THEN 1 ELSE 2 END,
                  a.created_at DESC
         LIMIT 100`,
        params
      );
      return createSuccess({ items: rows.map(toApprovalDto) });
    }
  );

  // 2. 提交审批决议：批准 / 拒绝 / 中止任务（数据库乐观锁防并发双点，重复提交返 409 ALREADY_RESOLVED）
  app.post(
    '/api/v1/code/approvals/:id/decision',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = CodeApprovalDecisionReqSchema.parse(request.body);
      const actorId = request.authUser?.id;
      if (!actorId) {
        throw new AppError({
          statusCode: 401,
          code: ErrorCode.UNAUTHORIZED,
          message: 'Approval decision requires an authenticated owner',
          userMessage: '请先登录主人账号',
        });
      }

      const detailRows = await dbContext.query<
        ApprovalJoinedRow & Record<string, unknown>
      >(
        `SELECT a.id, a.code_session_id, s.title AS session_title, p.name AS project_name,
                s.agent_id, a.worker_req_id, a.provider_req_id, a.provider_option_id,
                a.options_json, a.feedback, a.action_type, a.target_path, a.diff_text,
                a.command_text, a.status, a.scope, a.permission_mode, a.decision_kind,
                a.match_key, a.rule_id, s.project_id, p.worker_node_id,
                a.delivery_status, a.received_at, a.closed_reason, a.mcp_server, a.mcp_tool,
                a.decided_at, a.created_at,
                ${sourceActivitySql('s', 'a')} AS source_active
         FROM code_approvals a
         JOIN code_sessions s ON s.id = a.code_session_id
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE a.id = $1`,
        [id]
      );
      const detail = detailRows[0];
      if (!detail) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Approval ${id} not found`,
          userMessage: '未找到该条审批记录',
        });
      }
      // 旧 pending 在认证后、任何决议/规则/停止/协议动作前拒绝，不能伪装成已决或已失效外发。
      if (detail.status === 'pending' && !detail.source_active) throw inactiveApprovalError();
      // S7：按审批所属原节点解析控制连接；原机离线或连接已换线时绝不把决议下发到他机。
      const requestConnection = workerHub.captureCodeControlConnectionForNode(detail.worker_node_id);
      if (!requestConnection) {
        const activeNodeId = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
        if (activeNodeId && activeNodeId !== detail.worker_node_id) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.VALIDATION_ERROR,
            message: `Approval ${id} belongs to another worker install`,
            userMessage:
              '该审批属于另一台安装，请在当前安装重新处理；旧决议不会下发到新安装',
          });
        }
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Worker offline when submitting approval decision',
          userMessage: '目标电脑离线，请先打开并登录 NBot 后核对本地改动',
        });
      }
      const isOutside = detail.scope === 'outside';
      const allowed = isOutside
        ? ['allow_once', 'always_allow', 'deny']
        : ['approve', 'reject', 'abort'];
      if (!allowed.includes(body.decision)) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Decision ${body.decision} is not valid for ${detail.scope} approval`,
          userMessage: isOutside
            ? '工作区外操作请选择本次同意、总是允许或不允许'
            : '工作区内审批请选择批准、拒绝或中止任务',
        });
      }

      const nextStatus: CodeApprovalStatus =
        body.decision === 'abort'
          ? 'aborted'
          : body.decision === 'reject' || body.decision === 'deny'
            ? 'rejected'
            : 'approved';
      const decisionKind =
        body.decision === 'allow_once'
          ? 'once'
          : body.decision === 'always_allow'
            ? 'always'
            : body.decision === 'deny'
              ? 'deny'
              : null;
      const workerDecision: 'approve' | 'reject' | 'abort' =
        body.decision === 'allow_once' || body.decision === 'always_allow'
          ? 'approve'
          : body.decision === 'deny'
            ? 'reject'
            : (body.decision as 'approve' | 'reject' | 'abort');
      const providerOptionId =
        body.optionId?.trim() ||
        pickProviderOptionId(detail.options_json, workerDecision);
      let createdRuleId: string | null = null;

      const deviceBinding = await readDeviceBindingByNode(dbContext, detail.worker_node_id);
      const decide = async () => {
        const connection = workerHub.captureCodeControlConnectionForNode(detail.worker_node_id);
        if (!connection || connection.nodeId !== detail.worker_node_id) {
          throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
            message: 'Worker connection changed before decision', userMessage: '目标电脑连接已变更，请刷新审批后重试' });
        }
        if (deviceBinding && (
          connection.channel !== 'desktop' ||
          connection.installId !== deviceBinding.installId ||
          connection.ownerId !== deviceBinding.ownerId ||
          connection.revision !== deviceBinding.revision ||
          !connection.loginGeneration
        )) {
          throw new AppError({ statusCode: 409, code: ErrorCode.VALIDATION_ERROR,
            message: 'Approval target desktop binding changed', userMessage: '目标电脑的配对状态或登录已变化，请刷新后重试' });
        }
        const isSameConnection = () => {
          const current = workerHub.captureCodeControlConnectionForNode(detail.worker_node_id);
          return Boolean(
            current &&
            current.identity === connection.identity &&
            (current.connectionId ?? null) === (connection.connectionId ?? null) &&
            (current.loginGeneration ?? null) === (connection.loginGeneration ?? null)
          );
        };
        const result = await dbContext.withTransaction((tx) => withAttentionWriteBatch(tx, async () => {
          if (deviceBinding) await lockDeviceBindingByNodeTx(tx, detail.worker_node_id);
          const slot = await lockCodeDispatchSlot(tx, detail.code_session_id);
          if (!slot) {
            throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
              message: `Approval ${id} not found`, userMessage: '未找到该条审批记录' });
          }
          if (slot.worker_node_id !== connection.nodeId) {
            throw new AppError({ statusCode: 409, code: ErrorCode.VALIDATION_ERROR,
              message: 'Approval install changed before decision', userMessage: '审批所属安装已变更，请刷新后重试' });
          }
          // 会话锁内重新用统一活动谓词复核来源，防止归档/撤权/取消归档与旧单并发决议竞态。
          const [source] = await tx.query<{ id: string; status: CodeApprovalStatus; active: boolean }>(
            `SELECT a.id, a.status::text AS status, (${sourceActivitySql('s', 'a')}) AS active
               FROM code_approvals a
               JOIN code_sessions s ON s.id = a.code_session_id
               JOIN authorized_projects p ON p.id = s.project_id
              WHERE a.id = $1 AND a.code_session_id = $2
              FOR UPDATE OF a`,
            [id, detail.code_session_id]
          );
          if (!source) {
            throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
              message: `Approval ${id} not found`, userMessage: '未找到该条审批记录' });
          }
          if (source.status !== 'pending') {
            throw new AppError({
              statusCode: 409,
              code: ErrorCode.ALREADY_RESOLVED,
              message: `Approval ${id} already resolved (${source.status})`,
              userMessage: '该审批已处理，请勿重复操作',
            });
          }
          if (!source.active) throw inactiveApprovalError();
          const stop = body.decision === 'abort'
            ? await writeCodeStopWithCascade(tx, detail.code_session_id, true) : null;
          const updated = await tx.query<{
            id: string;
            code_session_id: string;
            worker_req_id: string;
            status: CodeApprovalStatus;
            decided_at: Date | string;
          }>(
            `UPDATE code_approvals
             SET status = $1, decided_at = NOW(), decision_kind = $3,
                 provider_option_id = $4, feedback = $5,
                 delivery_status = 'submitted'
             WHERE id = $2 AND status = $6
             RETURNING id, code_session_id, worker_req_id, status, decided_at`,
            [
              nextStatus,
              id,
              decisionKind,
              providerOptionId,
              body.feedback?.trim() || null,
              stop?.abortedApprovalIds.includes(id) ? 'aborted' : 'pending',
            ]
          );

          if (updated.length === 0) {
            const check = await tx.query<{ id: string; status: string }>(
              `SELECT id, status FROM code_approvals WHERE id = $1`,
              [id]
            );
            if (check.length === 0) {
              throw new AppError({
                statusCode: 404,
                code: ErrorCode.NOT_FOUND,
                message: `Approval ${id} not found`,
                userMessage: '未找到该条审批记录',
              });
            }
            throw new AppError({
              statusCode: 409,
              code: ErrorCode.ALREADY_RESOLVED,
              message: `Approval ${id} already resolved (${check[0].status})`,
              userMessage: '该审批已处理，请勿重复操作',
            });
          }

          const row = updated[0];

          // M9：工作区外「总是允许」在同一事务内按工作区精确建规则，避免审批已通过但规则丢失
          if (body.decision === 'always_allow') {
            const matchKey =
              detail.match_key ??
              computeMatchKey(
                detail.action_type,
                detail.target_path,
                detail.command_text
              );
            const existing = await tx.query<{ id: string }>(
              `SELECT id FROM code_permission_rules
               WHERE project_id = $1 AND match_key = $2 AND revoked_at IS NULL`,
              [detail.project_id, matchKey]
            );
            if (existing[0]) {
              createdRuleId = existing[0].id;
              await tx.query(
                `UPDATE code_permission_rules
                 SET last_used_at = NOW(), use_count = use_count + 1
                 WHERE id = $1`,
                [createdRuleId]
              );
            } else {
              const ruleRows = await tx.query<{ id: string }>(
                `INSERT INTO code_permission_rules
                   (worker_node_id, project_id, action_type, match_key, target_path, command_text, created_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING id`,
                [
                  detail.worker_node_id,
                  detail.project_id,
                  detail.action_type,
                  matchKey,
                  detail.target_path,
                  detail.command_text,
                  actorId,
                ]
              );
              createdRuleId = ruleRows[0].id;
            }
            await tx.query(
              `UPDATE code_approvals SET rule_id = $2 WHERE id = $1`,
              [id, createdRuleId]
            );
          }

          if (!stop) {
            // 批准/拒绝等非停止成功分支与撤回共用同一整理器：仍有活动审批保留等待，否则按真实运行指针回 running 或 idle。
            await reconcileStaleWaitingStateTx(tx, slot);
          }
          if (!stop) {
            await settlePendingAttention(tx, row.code_session_id, { approvalIds: [id] }, 'source_resolved');
          }
          return { row, stop };
        }).then(({ result: inner, change }) => ({
          ...inner,
          attention: inner.stop ? undefined : change,
          stop: inner.stop ? { ...inner.stop, attention: change } : null,
        })));
        publishAttentionChange(clientHub, result.attention);
        // 停止帧在 G 内、提交后只发给停止结果所属原节点；断线时保留停止版本等待重连对账。
        if (result.stop) workerHub.sendDispatchStop(result.stop);
        try {
          if (!isSameConnection()) {
            throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
              message: 'Worker connection changed before delivery', userMessage: '目标电脑连接已变更，审批决议未送达' });
          }
          const delivered = workerHub.sendToNodeControlConnection(connection, 'code.approval_decision', {
            sessionId: result.row.code_session_id, workerReqId: result.row.worker_req_id,
            decision: workerDecision, optionId: providerOptionId, feedback: body.feedback?.trim() || null,
          });
          if (!delivered) {
            throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
              message: 'Worker connection changed before delivery', userMessage: '目标电脑连接已变更，审批决议未送达' });
          }
          return { ...result, delivered: true as const };
        } catch (error) {
          if (!result.stop) {
            const interruptedStop = await dbContext.withTransaction(async (tx) => {
              const slot = await lockCodeDispatchSlot(tx, result.row.code_session_id);
              if (!slot) return null;
              const epoch = codeStopPending(slot) ? codeStopEpoch(slot) : String(BigInt(codeStopEpoch(slot)) + 1n);
              const runId = slot.dispatch_stop_run_id ?? slot.active_run_id;
              await closeActiveCodeDispatch(tx, result.row.code_session_id, 'interrupted');
              await tx.query(`UPDATE code_approvals SET status = 'interrupted_offline', decided_at = NOW()
                WHERE id = $1`, [result.row.id]);
              await tx.query(`UPDATE code_sessions SET status = 'interrupted_offline',
                  dispatch_stop_epoch = $2, dispatch_stop_run_id = $3,
                  legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
                  recovery_status = CASE WHEN external_session_ref IS NOT NULL THEN 'pending' ELSE recovery_status END,
                  recovery_batch = recovery_batch + 1, updated_at = NOW() WHERE id = $1`, [result.row.code_session_id, epoch, runId]);
              const batched = await withAttentionWriteBatch(tx, async () => {
                await invalidatePendingAttentionSources(tx, result.row.code_session_id, 'offline');
                await recordRunAttention(tx, result.row.code_session_id, 'disconnected', {
                  dispatchSeq: slot.active_dispatch_seq, runId: slot.active_run_id,
                });
              });
              return { sessionId: result.row.code_session_id, epoch, runId, workerNodeId: slot.worker_node_id,
                attention: batched.change };
            });
            if (interruptedStop) workerHub.sendDispatchStop(interruptedStop);
          }
          return { ...result, delivered: false as const, error };
        }
      };
      const resolved = deviceBinding
        ? await withCodeNodeAuthorization(dbContext, detail.worker_node_id, () =>
            withCodeSessionDispatch(dbContext, detail.code_session_id, decide)
          )
        : await withCodeSessionDispatch(dbContext, detail.code_session_id, decide);
      const primary = resolved.row;
      if (resolved.delivered) {
        clientHub.broadcastToRole('owner', 'code.approval.delivery', {
          approvalId: primary.id,
          codeSessionId: primary.code_session_id,
          deliveryStatus: 'submitted',
        });
      } else if (!resolved.stop) {
        clientHub.broadcastToRole('owner', 'code.approval.resolved', {
          approvalId: primary.id, codeSessionId: primary.code_session_id, status: 'interrupted_offline',
        });
        throw resolved.error;
      }

      const auditEvent =
        body.decision === 'always_allow'
          ? 'always_allowed'
          : body.decision === 'allow_once' || body.decision === 'approve'
            ? 'approved_once'
            : body.decision === 'deny' || body.decision === 'reject'
              ? 'denied'
              : null;
      if (auditEvent) {
        await dbContext.query(
          `INSERT INTO code_permission_audit
             (worker_node_id, project_id, code_session_id, actor_user_id, event_type,
              action_type, target_path, command_text, rule_id, metadata)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
          [
            detail.worker_node_id,
            detail.project_id,
            primary.code_session_id,
            actorId,
            auditEvent,
            detail.action_type,
            detail.target_path,
            detail.command_text,
            createdRuleId,
            JSON.stringify({ decision: body.decision, scope: detail.scope }),
          ]
        );
      }

      if (createdRuleId) {
        try {
          const active = await dbContext.query<{ match_key: string }>(
            `SELECT match_key FROM code_permission_rules
             WHERE project_id = $1 AND revoked_at IS NULL`,
            [detail.project_id]
          );
          const rulesConnection = workerHub.captureCodeControlConnectionForNode(detail.worker_node_id);
          if (rulesConnection) {
            workerHub.sendToNodeControlConnection(rulesConnection, 'code.rules.sync', {
              projectId: detail.project_id,
              rules: active.map((r) => r.match_key),
            });
          }
        } catch {
          // Worker 重连后会全量同步
        }
      }

      const decidedAt = toIso(primary.decided_at);
      clientHub.broadcastToRole('owner', 'code.approval.resolved', {
        approvalId: primary.id,
        codeSessionId: primary.code_session_id,
        status: primary.status,
        decisionKind,
        ruleId: createdRuleId,
        decidedAt,
      });
      if (resolved.stop) {
        const { stop } = resolved;
        await codeRoutesOptions.onSessionAborted?.(stop.sessionId, stop.abortedApprovalIds.filter((id) => id !== primary.id), stop.closedQuestionIds);
        for (const item of stop.canceledQueue) clientHub.broadcastToRole('owner', 'code.queue.updated', {
          sessionId: stop.sessionId, itemId: item.id, clientMsgId: item.client_msg_id,
          status: 'canceled', runId: item.run_id, error: item.error,
        });
        clientHub.broadcastToRole('owner', 'code.session.status', { sessionId: stop.sessionId, status: 'aborted' });
        await codeRoutesOptions.subagentOrchestrator?.finishStoppedRuns(stop.canceledRunIds);
      }

      return createSuccess({
        approvalId: primary.id,
        status: primary.status,
        decisionKind,
        ruleId: createdRuleId,
        decidedAt,
      });
    }
  );

  // 3. 备用外部提醒通道配置（仅主人；endpoint 与 secret 全部 AES-256-GCM 加密存储、仅脱敏回显）
  app.get(
    '/api/v1/settings/notifications',
    { preHandler: [guards.requireOwner] },
    async () => {
      const rows = await dbContext.query<
        NotifyChannelDbRow & Record<string, unknown>
      >(
        `SELECT id, channel_type, name, endpoint_enc, secret_enc, enabled, last_error, updated_at
         FROM notification_channels
         ORDER BY updated_at DESC`
      );
      return createSuccess({ items: rows.map((r) => toChannelDto(r)) });
    }
  );

  app.put(
    '/api/v1/settings/notifications',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = NotifyChannelUpsertReqSchema.parse(request.body);

      if (body.id) {
        const curRows = await dbContext.query<
          NotifyChannelDbRow & Record<string, unknown>
        >(
          `SELECT id, channel_type, name, endpoint_enc, secret_enc, enabled, last_error, updated_at
           FROM notification_channels WHERE id = $1`,
          [body.id]
        );
        const cur = curRows[0];
        if (!cur) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Notification channel ${body.id} not found`,
            userMessage: '未找到该备用提醒通道',
          });
        }
        const nextEndpointEnc = body.endpoint
          ? encryptSecret(body.endpoint, masterKey)
          : cur.endpoint_enc;
        const nextSecretEnc =
          body.secret !== undefined
            ? body.secret.trim()
              ? encryptSecret(body.secret.trim(), masterKey)
              : null
            : cur.secret_enc;

        const updated = await dbContext.query<
          NotifyChannelDbRow & Record<string, unknown>
        >(
          `UPDATE notification_channels
           SET channel_type = $1, name = $2, endpoint_enc = $3, secret_enc = $4, enabled = $5, updated_at = NOW()
           WHERE id = $6
           RETURNING id, channel_type, name, endpoint_enc, secret_enc, enabled, last_error, updated_at`,
          [
            body.channelType,
            body.name,
            nextEndpointEnc,
            nextSecretEnc,
            body.enabled,
            body.id,
          ]
        );
        return reply
          .status(200)
          .send(createSuccess(toChannelDto(updated[0], body.endpoint)));
      }

      if (!body.endpoint) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'endpoint is required when creating a notification channel',
          userMessage: '新建备用提醒通道必须填写 Webhook 或 ntfy 推送地址',
        });
      }

      const endpointEnc = encryptSecret(body.endpoint, masterKey);
      const secretEnc = body.secret?.trim()
        ? encryptSecret(body.secret.trim(), masterKey)
        : null;
      const inserted = await dbContext.query<
        NotifyChannelDbRow & Record<string, unknown>
      >(
        `INSERT INTO notification_channels (channel_type, name, endpoint_enc, secret_enc, enabled)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, channel_type, name, endpoint_enc, secret_enc, enabled, last_error, updated_at`,
        [body.channelType, body.name, endpointEnc, secretEnc, body.enabled]
      );
      return reply
        .status(201)
        .send(createSuccess(toChannelDto(inserted[0], body.endpoint)));
    }
  );

  app.delete(
    '/api/v1/settings/notifications/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const deleted = await dbContext.query<{ id: string }>(
        `DELETE FROM notification_channels WHERE id = $1 RETURNING id`,
        [id]
      );
      if (deleted.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Notification channel ${id} not found`,
          userMessage: '未找到该备用提醒通道',
        });
      }
      return createSuccess({ deletedId: id });
    }
  );
}
