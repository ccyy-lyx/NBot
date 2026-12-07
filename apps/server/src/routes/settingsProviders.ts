/**
 * 模型服务商与分层路由设置路由（apps/server，全部 [主人] 专属）
 * 职责：管理多套大模型与语音服务商配置（API Key 经 AES-256-GCM 加密存库、接口永不明文回显）以及分层模型指派。
 */
import type { FastifyInstance } from 'fastify';
import {
  createSuccess,
  ErrorCode,
  ModelRouteUpsertReqSchema,
  ProviderCreateReqSchema,
  ProviderUpdateReqSchema,
  UuidSchema,
  type ModelRouteDto,
  type ProviderKind,
  type ProviderSummary,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { encryptSecret, maskApiKey } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';

interface ProviderDbRow {
  id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  api_key_mask: string;
  models_json: string[];
  enabled: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RouteDbRow {
  purpose: ModelRouteDto['purpose'];
  provider_id: string;
  model_name: string;
  extra_params: Record<string, unknown>;
  updated_at: Date | string;
}

function toProviderSummary(row: ProviderDbRow): ProviderSummary {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.base_url,
    apiKeyMask: row.api_key_mask,
    models: Array.isArray(row.models_json) ? row.models_json : [],
    enabled: row.enabled,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

function toRouteDto(row: RouteDbRow): ModelRouteDto {
  return {
    purpose: row.purpose,
    providerId: row.provider_id,
    modelName: row.model_name,
    extraParams: row.extra_params ?? {},
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

export function registerProviderRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  masterKey?: string
): void {
  // 列出模型服务商（仅返 apiKeyMask，绝不查询或回显 api_key_enc / 明文）
  app.get(
    '/api/v1/settings/providers',
    { preHandler: [guards.requireOwner] },
    async () => {
      const rows = await dbContext.query<ProviderDbRow & Record<string, unknown>>(
        `SELECT id, name, kind, base_url, api_key_mask, models_json, enabled, created_at, updated_at
         FROM provider_configs
         ORDER BY created_at ASC`
      );
      return createSuccess({ items: rows.map(toProviderSummary) });
    }
  );

  // 新增模型服务商（密钥 AES-256-GCM 加密落库）
  app.post(
    '/api/v1/settings/providers',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = ProviderCreateReqSchema.parse(request.body);
      const encrypted = encryptSecret(body.apiKey, masterKey);
      const mask = maskApiKey(body.apiKey);

      const rows = await dbContext.query<ProviderDbRow & Record<string, unknown>>(
        `INSERT INTO provider_configs (name, kind, base_url, api_key_enc, api_key_mask, models_json, enabled)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         RETURNING id, name, kind, base_url, api_key_mask, models_json, enabled, created_at, updated_at`,
        [
          body.name,
          body.kind,
          body.baseUrl,
          encrypted,
          mask,
          JSON.stringify(body.models),
          body.enabled,
        ]
      );
      return reply.status(201).send(createSuccess(toProviderSummary(rows[0])));
    }
  );

  // 编辑模型服务商（apiKey 留空时严格保留数据库内原密文与掩码）
  const handleUpdateProvider = async (
    id: string,
    rawBody: unknown
  ): Promise<ProviderSummary> => {
    UuidSchema.parse(id);
    const body = ProviderUpdateReqSchema.parse(rawBody);

    const existing = await dbContext.query<
      ProviderDbRow & { api_key_enc: string } & Record<string, unknown>
    >(
      `SELECT id, name, kind, base_url, api_key_enc, api_key_mask, models_json, enabled, created_at, updated_at
       FROM provider_configs WHERE id = $1`,
      [id]
    );
    const cur = existing[0];
    if (!cur) {
      throw new AppError({
        statusCode: 404,
        code: ErrorCode.NOT_FOUND,
        message: `Provider ${id} not found`,
        userMessage: '未找到对应的模型服务商配置',
      });
    }

    const hasNewKey = Boolean(body.apiKey && body.apiKey.trim().length > 0);
    const nextEnc = hasNewKey
      ? encryptSecret(body.apiKey!.trim(), masterKey)
      : cur.api_key_enc;
    const nextMask = hasNewKey ? maskApiKey(body.apiKey!.trim()) : cur.api_key_mask;

    const rows = await dbContext.query<ProviderDbRow & Record<string, unknown>>(
      `UPDATE provider_configs
       SET name = $1, kind = $2, base_url = $3, api_key_enc = $4, api_key_mask = $5,
           models_json = $6::jsonb, enabled = $7, updated_at = NOW()
       WHERE id = $8
       RETURNING id, name, kind, base_url, api_key_mask, models_json, enabled, created_at, updated_at`,
      [
        body.name ?? cur.name,
        body.kind ?? cur.kind,
        body.baseUrl ?? cur.base_url,
        nextEnc,
        nextMask,
        JSON.stringify(body.models ?? cur.models_json ?? []),
        body.enabled ?? cur.enabled,
        id,
      ]
    );
    return toProviderSummary(rows[0]);
  };

  app.put(
    '/api/v1/settings/providers/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      return createSuccess(await handleUpdateProvider(id, request.body));
    }
  );

  app.patch(
    '/api/v1/settings/providers/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      return createSuccess(await handleUpdateProvider(id, request.body));
    }
  );

  // 删除模型服务商（事务内校验 model_routes 占用并同步清空关联助手的 provider_id 与 model_name）
  app.delete(
    '/api/v1/settings/providers/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);

      await dbContext.withTransaction(async (tx) => {
        const used = await tx.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM model_routes WHERE provider_id = $1`,
          [id]
        );
        if (Number(used[0]?.cnt ?? '0') > 0) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.CONFLICT,
            message: 'Provider is still referenced by model_routes',
            userMessage: '该模型服务商正被默认路由使用，请先切换路由后再删除',
          });
        }

        // 清空关联助手的显式服务商与模型名，避免后续对话拿旧模型名打向默认服务商报错
        await tx.query(
          `UPDATE bots SET provider_id = NULL, model_name = NULL, updated_at = NOW() WHERE provider_id = $1`,
          [id]
        );
        const deleted = await tx.query<{ id: string }>(
          `DELETE FROM provider_configs WHERE id = $1 RETURNING id`,
          [id]
        );
        if (deleted.length === 0) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Provider ${id} not found`,
            userMessage: '未找到对应的模型服务商配置',
          });
        }
      });

      return createSuccess({ deletedId: id });
    }
  );

  // 读取分层模型路由（chat_default / memory_extract / asr_voice）
  app.get(
    '/api/v1/settings/routes',
    { preHandler: [guards.requireOwner] },
    async () => {
      const rows = await dbContext.query<RouteDbRow & Record<string, unknown>>(
        `SELECT purpose, provider_id, model_name, extra_params, updated_at
         FROM model_routes ORDER BY purpose ASC`
      );
      return createSuccess({ items: rows.map(toRouteDto) });
    }
  );

  // 保存或更新分层模型路由
  app.put(
    '/api/v1/settings/routes',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = ModelRouteUpsertReqSchema.parse(request.body);
      const exists = await dbContext.query<{ id: string }>(
        `SELECT id FROM provider_configs WHERE id = $1`,
        [body.providerId]
      );
      if (exists.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Provider ${body.providerId} not found`,
          userMessage: '所选模型服务商不存在',
        });
      }

      const rows = await dbContext.query<RouteDbRow & Record<string, unknown>>(
        `INSERT INTO model_routes (purpose, provider_id, model_name, extra_params, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         ON CONFLICT (purpose)
         DO UPDATE SET provider_id = EXCLUDED.provider_id,
                       model_name = EXCLUDED.model_name,
                       extra_params = EXCLUDED.extra_params,
                       updated_at = NOW()
         RETURNING purpose, provider_id, model_name, extra_params, updated_at`,
        [
          body.purpose,
          body.providerId,
          body.modelName,
          JSON.stringify(body.extraParams ?? {}),
        ]
      );
      return createSuccess(toRouteDto(rows[0]));
    }
  );
}
