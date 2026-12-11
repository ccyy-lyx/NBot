/**
 * 模型服务商与分层路由设置路由（apps/server，全部 [主人] 专属）
 * 职责：管理多套大模型与语音服务商配置（API Key 经 AES-256-GCM 加密存库、接口永不明文回显）以及分层模型指派。
 */
import type { FastifyInstance } from 'fastify';
import {
  createSuccess,
  effectiveModelCapability,
  ErrorCode,
  isGptImageModel,
  normalizeModelCaps,
  ModelRouteUpsertReqSchema,
  ProviderCreateReqSchema,
  ProviderDiscoverModelsReqSchema,
  ProviderProbeModelReqSchema,
  ProviderUpdateReqSchema,
  UuidSchema,
  type ModelCapability,
  type ModelRouteDto,
  type ProviderKind,
  type ProviderSummary,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { decryptSecret, encryptSecret, maskApiKey } from '../lib/crypto.js';
import { discoverUpstreamModels } from '../services/providerModelCatalog.js';
import { probeVision } from '../services/modelProbe.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import type { ClientHub } from '../ws/clientHub.js';

interface ProviderDbRow {
  id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  api_key_mask: string;
  models_json: string[];
  model_caps_json: unknown;
  family_models_json: string[];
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
    modelCaps: normalizeModelCaps(row.model_caps_json),
    familyModels: Array.isArray(row.family_models_json)
      ? row.family_models_json
      : [],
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
  masterKey?: string,
  onProviderAccessChanged?: (providerId: string) => void,
  clientHub?: ClientHub
): void {
  // 列出模型服务商（仅返 apiKeyMask，绝不查询或回显 api_key_enc / 明文）
  app.get(
    '/api/v1/settings/providers',
    { preHandler: [guards.requireOwner] },
    async () => {
      const rows = await dbContext.query<ProviderDbRow & Record<string, unknown>>(
        `SELECT id, name, kind, base_url, api_key_mask, models_json, model_caps_json, family_models_json, enabled, created_at, updated_at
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
      const familyModels = (body.familyModels ?? []).filter((m) =>
        body.models.includes(m)
      );

      const rows = await dbContext.query<ProviderDbRow & Record<string, unknown>>(
        `INSERT INTO provider_configs (name, kind, base_url, api_key_enc, api_key_mask, models_json, model_caps_json, family_models_json, enabled)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9)
         RETURNING id, name, kind, base_url, api_key_mask, models_json, model_caps_json, family_models_json, enabled, created_at, updated_at`,
        [
          body.name,
          body.kind,
          body.baseUrl,
          encrypted,
          mask,
          JSON.stringify(body.models),
          JSON.stringify(body.modelCaps ?? {}),
          JSON.stringify(familyModels),
          body.enabled,
        ]
      );
      clientHub?.broadcastAll('provider.access_changed', {
        providerId: rows[0].id,
      });
      return reply.status(201).send(createSuccess(toProviderSummary(rows[0])));    }
  );

  // 按地址向上游拉取模型名。不写库；响应里绝不带回密钥。编辑时密钥留空则解密库内原密钥。
  app.post(
    '/api/v1/settings/providers/discover-models',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = ProviderDiscoverModelsReqSchema.parse(request.body);
      const typedKey = body.apiKey?.trim() ?? '';
      let apiKey = typedKey;
      if (!apiKey) {
        if (!body.providerId) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Missing api key for model discovery',
            userMessage: '请先填写 API Key，或编辑已保存的服务商后再获取',
          });
        }
        const existing = await dbContext.query<{ api_key_enc: string }>(
          `SELECT api_key_enc FROM provider_configs WHERE id = $1`,
          [body.providerId]
        );
        const row = existing[0];
        if (!row) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Provider ${body.providerId} not found`,
            userMessage: '未找到对应的模型服务商配置',
          });
        }
        apiKey = decryptSecret(row.api_key_enc, masterKey);
      }

      const found = await discoverUpstreamModels({
        kind: body.kind,
        baseUrl: body.baseUrl,
        apiKey,
      });
      return createSuccess(found);
    }
  );

  // 点模型名测试识图。已保存的服务商会把结果写进 model_caps_json，聊天发图时以此提醒。
  app.post(
    '/api/v1/settings/providers/probe-model',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = ProviderProbeModelReqSchema.parse(request.body);
      const typedKey = body.apiKey?.trim() ?? '';
      let apiKey = typedKey;
      if (!apiKey) {
        if (!body.providerId) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Missing api key for model probe',
            userMessage: '请先填写 API Key，或编辑已保存的服务商后再测试',
          });
        }
        const existing = await dbContext.query<{ api_key_enc: string }>(
          `SELECT api_key_enc FROM provider_configs WHERE id = $1`,
          [body.providerId]
        );
        const row = existing[0];
        if (!row) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Provider ${body.providerId} not found`,
            userMessage: '未找到对应的模型服务商配置',
          });
        }
        apiKey = decryptSecret(row.api_key_enc, masterKey);
      }

      const testedAt = new Date().toISOString();
      let capability: ModelCapability;
      if (body.kind === 'siliconflow_asr') {
        capability = {
          vision: 'no',
          imageGen: false,
          testedAt,
          note: '语音转写服务不能识别图片，也不能生图',
        };
      } else if (isGptImageModel(body.model)) {
        capability = effectiveModelCapability(body.model, {});
        capability = { ...capability, testedAt };
      } else {
        const outcome = await probeVision({
          kind: body.kind,
          baseUrl: body.baseUrl,
          apiKey,
          model: body.model,
        });
        capability = {
          vision: outcome.vision,
          imageGen: false,
          testedAt,
          note: outcome.note,
        };
      }

      let persisted = false;
      if (body.providerId) {
        const current = await dbContext.query<{ model_caps_json: unknown }>(
          `SELECT model_caps_json FROM provider_configs WHERE id = $1`,
          [body.providerId]
        );
        if (!current[0]) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Provider ${body.providerId} not found`,
            userMessage: '未找到对应的模型服务商配置',
          });
        }
        const nextCaps = normalizeModelCaps(current[0].model_caps_json);
        nextCaps[body.model] = capability;
        await dbContext.query(
          `UPDATE provider_configs
           SET model_caps_json = $2::jsonb, updated_at = NOW()
           WHERE id = $1`,
          [body.providerId, JSON.stringify(nextCaps)]
        );
        persisted = true;
      }

      return createSuccess({
        model: body.model,
        capability,
        persisted,
      });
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
      `SELECT id, name, kind, base_url, api_key_enc, api_key_mask, models_json, model_caps_json, family_models_json, enabled, created_at, updated_at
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
    const nextModels = body.models ?? cur.models_json ?? [];
    const nextFamilyModels = (
      body.familyModels ?? cur.family_models_json ?? []
    ).filter((m) => nextModels.includes(m));
    // 模型改名/删除时清理孤儿能力记录，避免能力徽标挂到不存在的模型上
    const nextModelCaps = Object.fromEntries(
      Object.entries(
        normalizeModelCaps(body.modelCaps ?? cur.model_caps_json)
      ).filter(([model]) => nextModels.includes(model))
    );

    const rows = await dbContext.query<ProviderDbRow & Record<string, unknown>>(
      `UPDATE provider_configs
       SET name = $1, kind = $2, base_url = $3, api_key_enc = $4, api_key_mask = $5,
           models_json = $6::jsonb, model_caps_json = $7::jsonb, family_models_json = $8::jsonb,
           enabled = $9, updated_at = NOW()
       WHERE id = $10
       RETURNING id, name, kind, base_url, api_key_mask, models_json, model_caps_json, family_models_json, enabled, created_at, updated_at`,
      [
        body.name ?? cur.name,
        body.kind ?? cur.kind,
        body.baseUrl ?? cur.base_url,
        nextEnc,
        nextMask,
        JSON.stringify(nextModels),
        JSON.stringify(nextModelCaps),
        JSON.stringify(nextFamilyModels),
        body.enabled ?? cur.enabled,
        id,
      ]
    );
    // 模型清单、家人白名单或启用状态变化时，服务端主动切断家人正在生成的裸模型回复
    if (
      body.familyModels !== undefined ||
      body.models !== undefined ||
      body.enabled === false
    ) {
      onProviderAccessChanged?.(id);
    }
    clientHub?.broadcastAll('provider.access_changed', { providerId: id });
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
        // 裸模型会话失去服务商后无法继续对话，统一软归档保留历史，可恢复
        await tx.query(
          `UPDATE conversations
           SET archived_at = NOW(), updated_at = NOW()
           WHERE provider_id = $1 AND archived_at IS NULL`,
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

      onProviderAccessChanged?.(id);
      clientHub?.broadcastAll('provider.access_changed', { providerId: id });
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
