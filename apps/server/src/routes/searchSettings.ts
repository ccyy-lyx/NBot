/**
 * 聚合搜索设置（apps/server，仅主人）
 * 职责：读写搜索开关、免费引擎、搜索 API 和中转站 Grok。响应里的 Key 只有掩码。
 */
import type { FastifyInstance } from 'fastify';
import {
  createSuccess,
  SearchGrokDiscoverReqSchema,
  SearchSettingsUpdateSchema,
  SearchTryReqSchema,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import type { AuthGuards } from '../plugins/auth.js';
import {
  discoverGrokSearchModels,
  loadSearchSettings,
  previewAggregatedSearch,
  saveSearchSettings,
} from '../services/webSearch.js';

export function registerSearchRoutes(
  app: FastifyInstance,
  db: DbContext,
  guards: AuthGuards,
  masterKey?: string
): void {
  app.get(
    '/api/v1/settings/search',
    { preHandler: [guards.requireOwner] },
    async () => createSuccess(await loadSearchSettings(db, masterKey))
  );

  app.put(
    '/api/v1/settings/search',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = SearchSettingsUpdateSchema.parse(request.body);
      return createSuccess(await saveSearchSettings(db, body, masterKey));
    }
  );

  app.post(
    '/api/v1/settings/search/grok-models',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = SearchGrokDiscoverReqSchema.parse(request.body);
      const models = await discoverGrokSearchModels(db, {
        baseUrl: body.baseUrl,
        apiKey: body.apiKey,
        masterKey,
      });
      return createSuccess({ models });
    }
  );

  app.post(
    '/api/v1/settings/search/try',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = SearchTryReqSchema.parse(request.body);
      const items = await previewAggregatedSearch(db, masterKey, body.query);
      return createSuccess({ items });
    }
  );
}
