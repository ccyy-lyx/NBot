/** 规则透视共用契约。路径、规则关系和失败原因在 Worker 与 Hub 边界统一校验。 */
import { z } from 'zod';
import { WORKFLOW_SKILL_IDS, type WorkflowSkillId } from './codingFlowCatalog.js';
import { redactSensitiveText } from './common.js';
import type { CodeAgentId, CodeWorkflowMode } from './code.js';

export const CONTEXT_PROJECT_HINTS = {
  'project.hint:agents': 'AGENTS.md',
  'project.hint:baseline': '.agents/rules/项目基线.md',
  'project.hint:claude': 'CLAUDE.md',
} as const;

export type WorkflowItemId = 'builtin.entry' | 'builtin.general' | `builtin.skill:${WorkflowSkillId}`
  | keyof typeof CONTEXT_PROJECT_HINTS;

const workflowItemIds: ReadonlySet<string> = new Set([
  'builtin.entry', 'builtin.general', ...WORKFLOW_SKILL_IDS.map((id) => `builtin.skill:${id}`),
  ...Object.keys(CONTEXT_PROJECT_HINTS),
]);
export const WorkflowItemIdSchema = z.custom<WorkflowItemId>((id) => typeof id === 'string' && workflowItemIds.has(id));
export const ContextScopeKeySchema = z.string().regex(/^[0-9a-f]{64}$/);
export const ContextRevisionSchema = z.string().regex(/^(0|[1-9]\d{0,18})$/);
export const CONTEXT_SCAN_LIMITS = {
  rpcBytes: 128 * 1024, files: 100, relations: 120, reasons: 100,
  directoryEntries: 300, fileBytes: 64 * 1024, totalBytes: 512 * 1024, durationMs: 5_000,
} as const;

export const ContextFailureSchema = z.enum([
  'WORKER_OFFLINE', 'WORKER_INSTALL_MISMATCH', 'CONTEXT_UNSUPPORTED', 'CONTEXT_DIR_UNAVAILABLE',
  'CONTEXT_DIR_FORBIDDEN', 'CONTEXT_SCAN_TIMEOUT', 'CONTEXT_SCOPE_CHANGED',
]);
export type ContextFailure = z.infer<typeof ContextFailureSchema>;
export const ContextTopicSchema = z.enum(['precommit_check', 'log_retention', 'formatting', 'testing', 'workspace_writes']);
export type Topic = z.infer<typeof ContextTopicSchema>;
const ContextSkipReasonSchema = z.enum(['inaccessible', 'linked', 'oversize', 'budget', 'unsupported_format', 'unknown_scope']);
export type SkipReason = z.infer<typeof ContextSkipReasonSchema>;

/** 白名单覆盖固定入口和各规则目录的一层文件，拦截路径穿越、控制字和凭据形态。 */
export const CONTEXT_ROOT_FILES = [
  'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.windsurfrules', '.clinerules', '.github/copilot-instructions.md',
] as const;
export const CONTEXT_RULE_DIRS = ['.cursor/rules', '.agents/rules', '.agent/rules'] as const;
const fileName = /^[\p{L}\p{M}\p{N}_-][\p{L}\p{M}\p{N}_. -]{0,119}\.(md|mdc|txt)$/iu;
const isSafeRulePath = (value: string) => CONTEXT_ROOT_FILES.some((item) => item === value) || CONTEXT_RULE_DIRS.some((dir) =>
  value.startsWith(`${dir}/`) && fileName.test(value.slice(dir.length + 1)) && redactSensitiveText(value) === value &&
  !/(?:^|[ /_.-])(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|akia|eyJ|bearer[ _-])/i.test(value));
export const ContextRulePathSchema = z.string().max(150).refine(isSafeRulePath);
const scanPath = z.string().max(150).refine((value) => CONTEXT_RULE_DIRS.some((dir) => dir === value) || isSafeRulePath(value));

const timestamp = z.string().max(32).datetime();
const relationScope = z.enum(['project', 'directory', 'agent']);
export const ContextReadEvidenceSchema = z.object({ lastReadAt: timestamp, purpose: z.enum(['scan', 'injection']) });
export type ContextReadEvidence = z.infer<typeof ContextReadEvidenceSchema>;
export function contextRuleId(relativePath: string): string { return `rule:${relativePath}`; }
const ruleId = z.string().max(155).refine((value) => value.startsWith('rule:') && isSafeRulePath(value.slice(5)));
const relationId = z.union([ruleId, WorkflowItemIdSchema]);
export const RuleSummarySchema = z.object({
  id: ruleId, relativePath: ContextRulePathSchema, fileMtime: timestamp, sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  read: ContextReadEvidenceSchema.nullable(), externalReadAt: z.null(), scope: relationScope.or(z.literal('unknown')),
}).refine((rule) => rule.id === contextRuleId(rule.relativePath));
export type RuleSummary = z.infer<typeof RuleSummarySchema>;

export const ContextAddonSchema = z.object({
  id: WorkflowItemIdSchema, available: z.boolean(), read: ContextReadEvidenceSchema.nullable(),
}).transform(({ id, available, read }) => {
  const relativePath = id in CONTEXT_PROJECT_HINTS ? CONTEXT_PROJECT_HINTS[id as keyof typeof CONTEXT_PROJECT_HINTS] : null;
  const label = relativePath ?? (id === 'builtin.entry' ? '内置工作流入口' : id === 'builtin.general' ? '通用工程与表达底线' : id.slice('builtin.skill:'.length));
  return { id, label, available, relativePath, read };
});
export type ContextAddonDto = z.infer<typeof ContextAddonSchema>;

export const RuleRelationSchema = z.object({
  kind: z.enum(['duplicate', 'overrides', 'possible_conflict']), leftId: relationId, rightId: relationId,
  topic: ContextTopicSchema, scope: relationScope, preferredId: relationId.nullable(),
  basis: z.enum(['same_requirement', 'project_over_nbot', 'external_priority_unverified']),
}).refine(({ kind, basis, leftId, rightId, preferredId }) => leftId !== rightId && (
  kind === 'overrides' ? basis === 'project_over_nbot' && preferredId === leftId && leftId.startsWith('rule:') && rightId === 'builtin.general'
    : preferredId === null && basis === (kind === 'duplicate' ? 'same_requirement' : 'external_priority_unverified')
));
export type RuleRelation = z.infer<typeof RuleRelationSchema>;

export const ContextScanSummarySchema = z.object({
  lastScannedAt: timestamp, coverage: z.enum(['complete', 'partial']),
  files: z.array(RuleSummarySchema).max(CONTEXT_SCAN_LIMITS.files),
  checked: z.array(scanPath).max(CONTEXT_SCAN_LIMITS.reasons),
  skipped: z.array(z.object({ relativePath: scanPath.nullable(), reason: ContextSkipReasonSchema })).max(CONTEXT_SCAN_LIMITS.reasons),
  relations: z.array(RuleRelationSchema).max(CONTEXT_SCAN_LIMITS.relations),
  addons: z.array(ContextAddonSchema).max(16),
}).superRefine((summary, ctx) => {
  const scanTime = Date.parse(summary.lastScannedAt);
  const ids = new Set<string>([...summary.files.map(({ id }) => id), ...summary.addons.map(({ id }) => id)]);
  if (ids.size !== summary.files.length + summary.addons.length ||
      (summary.coverage === 'complete' && summary.skipped.length > 0) ||
      summary.files.some(({ read }) => read && Date.parse(read.lastReadAt) > scanTime && read.purpose === 'scan') ||
      summary.relations.some(({ leftId, rightId }) => !ids.has(leftId) || !ids.has(rightId))) {
    ctx.addIssue({ code: 'custom', message: 'Inconsistent context scan summary' });
  }
});
export type ContextScanSummary = z.infer<typeof ContextScanSummarySchema>;

export const ContextScanResponseSchema = z.union([
  z.object({ v: z.literal(1), scopeKey: ContextScopeKeySchema, scanGeneration: ContextRevisionSchema, summary: ContextScanSummarySchema }),
  z.object({ v: z.literal(1), scopeKey: ContextScopeKeySchema, scanGeneration: ContextRevisionSchema, failure: ContextFailureSchema }),
]);
export type ContextScanResponse = z.infer<typeof ContextScanResponseSchema>;
export interface ContextScanRequest {
  v: 1;
  sessionId: string;
  projectId: string;
  cwd: string;
  scopeKey: string;
  agentId: CodeAgentId;
  workflowMode: CodeWorkflowMode;
  workflowSkill: WorkflowSkillId;
  scanGeneration: string;
}

export const ContextExclusionIdsSchema = z.array(WorkflowItemIdSchema).max(16);
export const ContextPrefsSchema = z.object({ revision: ContextRevisionSchema, sessionExcludedIds: ContextExclusionIdsSchema });
export type ContextPrefs = z.infer<typeof ContextPrefsSchema>;
export const ContextExclusionReqSchema = z.object({ scopeKey: ContextScopeKeySchema, prefsRevision: ContextRevisionSchema,
  onceExcludedIds: ContextExclusionIdsSchema }).strict();
export type ContextExclusionReq = z.infer<typeof ContextExclusionReqSchema>;
export const ContextExclusionUpdateSchema = z.object({ scopeKey: ContextScopeKeySchema, expectedRevision: ContextRevisionSchema,
  sessionExcludedIds: ContextExclusionIdsSchema }).strict();
export type ContextExclusionUpdate = z.infer<typeof ContextExclusionUpdateSchema>;
export const ContextExclusionSnapshotSchema = z.object({ v: z.literal(1), scopeKey: ContextScopeKeySchema,
  onceExcludedIds: ContextExclusionIdsSchema, sessionExcludedIds: ContextExclusionIdsSchema });
export type ContextExclusionSnapshot = z.infer<typeof ContextExclusionSnapshotSchema>;
export const ContextDeliverySchema = z.object({
  clientMsgId: z.string().min(1).max(64), state: z.enum(['pending', 'blocked', 'delivered', 'cancelled', 'unknown']),
  effectiveExcludedIds: z.array(WorkflowItemIdSchema).max(32), includedIds: z.array(WorkflowItemIdSchema).max(16),
  deliveredAt: timestamp.nullable(), reason: z.enum(['CONTEXT_EXCLUSION_UNSUPPORTED', 'CONTEXT_SCOPE_CHANGED']).nullable(),
});
export type ContextDeliveryDto = z.infer<typeof ContextDeliverySchema>;
/** Worker 在执行前阻断且可证明尚未交付外部助手时携带的版本化证明，绑定原派发身份与收据存储。 */
export const ContextBlockedProofSchema = z.object({
  v: z.literal(1),
  notSubmittedToAssistant: z.literal(true),
  reason: z.enum(['CONTEXT_EXCLUSION_UNSUPPORTED', 'CONTEXT_SCOPE_CHANGED']),
}).strict();
export type ContextBlockedProof = z.infer<typeof ContextBlockedProofSchema>;
export interface CodeSessionContext {
  sessionId: string;
  scopeKey: string;
  source: 'none' | 'cache' | 'fresh';
  workerState: 'online' | 'offline' | 'unsupported';
  workdirKind: 'project' | 'worktree';
  snapshot: ContextScanSummary | null;
  addons: ContextAddonDto[];
  prefs: ContextPrefs;
  failure: ContextFailure | null;
  latestDelivery: ContextDeliveryDto | null;
}
export interface CodeContextChanged {
  sessionId: string;
  scopeKey: string;
  change: 'scanned' | 'prefs' | 'delivery';
  clientMsgId?: string;
}
