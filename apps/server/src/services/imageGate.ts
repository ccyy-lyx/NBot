/**
 * 发图前的模型能力门禁（apps/server）
 * 职责：图片要交给某个模型时，没确认能看图就拒绝，并给出可直接展示给家人的中文提醒。
 * 群聊里没点名助手时，图片只当家人之间的照片，不拦。
 */
import {
  ErrorCode,
  effectiveModelCapability,
  normalizeModelCaps,
  visionBlockUserMessage,
  type ChatImageAttachment,
  type ModelCapability,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { resolveModelTarget } from './llmClient.js';

async function loadEffectiveCap(
  db: DbContext,
  providerId: string,
  modelName: string
): Promise<ModelCapability> {
  const rows = await db.query<{ model_caps_json: unknown }>(
    `SELECT model_caps_json FROM provider_configs WHERE id = $1`,
    [providerId]
  );
  return effectiveModelCapability(
    modelName,
    normalizeModelCaps(rows[0]?.model_caps_json)
  );
}

function blocked(modelName: string, userMessage: string): AppError {
  return new AppError({
    statusCode: 400,
    code: ErrorCode.VALIDATION_ERROR,
    message: `Image input blocked for model ${modelName}`,
    userMessage,
  });
}

async function checkOneModel(
  db: DbContext,
  options: {
    providerId: string | null;
    modelName: string | null;
    masterKey?: string;
    fallbackName: string;
  }
): Promise<string | null> {
  try {
    const target = await resolveModelTarget(db, {
      purpose: 'chat_default',
      overrideProviderId: options.providerId,
      overrideModelName: options.modelName,
      masterKey: options.masterKey,
    });
    const cap = await loadEffectiveCap(db, target.providerId, target.modelName);
    return visionBlockUserMessage(target.modelName, cap);
  } catch (err) {
    if (err instanceof AppError && err.code === ErrorCode.LLM_UNAVAILABLE) {
      return `还没确认「${options.fallbackName}」用的模型能看图。请先配好模型并在设置里做识图测试，确认之前不要把图片发给它。`;
    }
    throw err;
  }
}

/**
 * 有图片时检查即将收到这张图的模型。返回前若不能看图，直接抛出带中文提醒的错误，消息不会入库。
 */
export async function assertImagesReadable(
  db: DbContext,
  options: {
    images: ChatImageAttachment[];
    masterKey?: string;
    kind: 'dm' | 'group';
    dmBot?: { provider_id: string | null; model_name: string | null; name: string } | null;
    /** 裸模型单聊绑定的服务商与模型名；与 dmBot 二选一 */
    dmModel?: { providerId: string; modelName: string } | null;
    mentionBotIds: string[];
    triggerCollab: boolean;
    memberBotIds: string[];
  }
): Promise<void> {
  if (options.images.length === 0) return;

  if (options.kind === 'dm') {
    const bot = options.dmBot;
    const bare = options.dmModel;
    const reason = await checkOneModel(db, {
      providerId: bot?.provider_id ?? bare?.providerId ?? null,
      modelName: bot?.model_name ?? bare?.modelName ?? null,
      masterKey: options.masterKey,
      fallbackName: bot?.name || bare?.modelName || '当前模型',
    });
    if (reason) {
      throw blocked(
        bot?.model_name || bare?.modelName || bot?.name || 'unknown',
        reason
      );
    }
    return;
  }

  const ids = options.mentionBotIds.length
    ? options.mentionBotIds
    : options.triggerCollab
      ? options.memberBotIds
      : [];
  // 群里没把图片点名给助手时，只是家人之间看照片，不要求模型识图
  if (ids.length === 0) return;

  const bots = await db.query<{
    id: string;
    name: string;
    provider_id: string | null;
    model_name: string | null;
  }>(
    `SELECT id, name, provider_id, model_name
     FROM bots WHERE id = ANY($1::uuid[]) AND archived_at IS NULL`,
    [ids]
  );
  const reasons: string[] = [];
  for (const bot of bots) {
    const reason = await checkOneModel(db, {
      providerId: bot.provider_id,
      modelName: bot.model_name,
      masterKey: options.masterKey,
      fallbackName: bot.name,
    });
    if (reason) reasons.push(reason);
  }
  if (reasons.length > 0) {
    throw blocked('group', reasons.join('\n'));
  }
}
