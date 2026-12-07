/**
 * 内置 coding_flow 工作流查询、校验刷新与按需安全接入路由（apps/server，全部仅主人可见）
 * 职责：
 * 1) 返回 10 项带通俗简短描述的工作流下拉元数据（auto + 8 项 wf-* + none）；
 * 2) 手动刷新内置副本时由 Worker 校验源目录必备核心文件，任一缺失即原样保留旧副本并报明缺失项；
 * 3) 按需将工作流接入目标项目时强制二次确认 confirmed=true，并跳过已存在同名规则文件绝不覆盖。
 */
import type { FastifyInstance } from 'fastify';
import {
  BUILTIN_WORKFLOW_SKILLS,
  createSuccess,
  ErrorCode,
  InjectWorkflowReqSchema,
  UuidSchema,
  WorkflowRefreshReqSchema,
  type InjectWorkflowResp,
  type WorkflowBundleDto,
  type WorkflowSkillMeta,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import type { WorkerHub } from '../ws/workerHub.js';

interface BundleStateRow {
  source_path: string;
  bundle_version: string;
  skills_json: WorkflowSkillMeta[];
  refreshed_at: Date | string;
}

function toBundleDto(row: BundleStateRow): WorkflowBundleDto {
  return {
    sourcePath: row.source_path,
    bundleVersion: row.bundle_version,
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

/** 确保 workflow_bundle_state 单例行已初始化（随仓默认 10 项技能元数据） */
async function ensureWorkflowBundleRow(
  dbContext: DbContext
): Promise<BundleStateRow> {
  const rows = await dbContext.query<BundleStateRow & Record<string, unknown>>(
    `SELECT source_path, bundle_version, skills_json, refreshed_at
     FROM workflow_bundle_state WHERE id = 1`
  );
  if (rows[0]) {
    return rows[0];
  }
  const inserted = await dbContext.query<BundleStateRow & Record<string, unknown>>(
    `INSERT INTO workflow_bundle_state (id, source_path, bundle_version, skills_json)
     VALUES (1, '../AICodingWorkFlow/coding_flow', 'builtin-v1', $1::jsonb)
     ON CONFLICT (id) DO UPDATE SET id = 1
     RETURNING source_path, bundle_version, skills_json, refreshed_at`,
    [JSON.stringify(BUILTIN_WORKFLOW_SKILLS)]
  );
  return inserted[0];
}

export function registerCodeWorkflowRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  workerHub: WorkerHub
): void {
  // 1. 获取 10 项内置工作流元数据列表（仅主人）
  app.get(
    '/api/v1/code/workflows',
    { preHandler: [guards.requireOwner] },
    async () => {
      const row = await ensureWorkflowBundleRow(dbContext);
      return createSuccess(toBundleDto(row));
    }
  );

  // 2. 从主力电脑本地源目录校验并刷新内置工作流副本（缺任何核心文件均保留原副本不覆盖）
  app.post(
    '/api/v1/code/workflows/refresh',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = WorkflowRefreshReqSchema.parse(request.body ?? {});
      const current = await ensureWorkflowBundleRow(dbContext);
      const targetSourcePath = body.sourcePath ?? current.source_path;

      let refreshed: {
        sourcePath: string;
        bundleVersion: string;
        skills: WorkflowSkillMeta[];
      };
      try {
        refreshed = await workerHub.callWorkerRpc('workflow.refresh', {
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
          userMessage:
            err instanceof Error
              ? err.message
              : '工作流源目录校验失败，已保留原有内置副本不变',
        });
      }

      const updated = await dbContext.query<BundleStateRow & Record<string, unknown>>(
        `INSERT INTO workflow_bundle_state (id, source_path, bundle_version, skills_json, refreshed_at)
         VALUES (1, $1, $2, $3::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE
           SET source_path = EXCLUDED.source_path,
               bundle_version = EXCLUDED.bundle_version,
               skills_json = EXCLUDED.skills_json,
               refreshed_at = NOW()
         RETURNING source_path, bundle_version, skills_json, refreshed_at`,
        [
          refreshed.sourcePath,
          refreshed.bundleVersion,
          JSON.stringify(refreshed.skills),
        ]
      );
      return createSuccess(toBundleDto(updated[0]));
    }
  );

  // 3. 按需将内置工作流安全接入指定已授权项目（必须 confirmed=true，绝不覆盖项目已有同名规则文件）
  app.post(
    '/api/v1/code/projects/:id/inject-workflow',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = InjectWorkflowReqSchema.parse(request.body);

      const projRows = await dbContext.query<{ id: string; abs_path: string }>(
        `SELECT id, abs_path FROM authorized_projects WHERE id = $1`,
        [id]
      );
      const proj = projRows[0];
      if (!proj) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Authorized project ${id} not found`,
          userMessage: '未找到该授权项目目录',
        });
      }

      try {
        const res = await workerHub.callWorkerRpc<InjectWorkflowResp>(
          'workflow.inject',
          {
            targetDir: proj.abs_path,
            confirmed: body.confirmed,
          }
        );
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
              : '接入内置工作流失败，请检查主力电脑目录权限',
        });
      }
    }
  );
}
