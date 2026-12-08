/**
 * 模型识图 / 生图能力口径（packages/shared）
 * 职责：统一「能不能看图、是不是 GPT 生图模型」的判断和给用户的提醒文案，前后端共用，避免各写一套。
 */
import { z } from 'zod';

/** 识图测试结果：未测过的模型一律按「还不能确认能看图」处理 */
export const ModelVisionSchema = z.enum(['yes', 'no', 'untested']);
export type ModelVision = z.infer<typeof ModelVisionSchema>;

export const ModelCapabilitySchema = z.object({
  vision: ModelVisionSchema,
  imageGen: z.boolean(),
  testedAt: z.string().max(40).optional(),
  note: z.string().max(200).optional(),
});
export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

/** 按模型名保存的能力表 */
export const ModelCapsSchema = z.record(
  z.string().trim().min(1).max(128),
  ModelCapabilitySchema
);
export type ModelCaps = z.infer<typeof ModelCapsSchema>;

/** 聊天图片附件。只接受常见图片，base64 上限约 675KB，避免把整张原图塞进一条消息 */
export const ChatImageAttachmentSchema = z.object({
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  dataBase64: z
    .string()
    .trim()
    .min(16, '图片内容不完整')
    .max(900_000, '图片太大，请换一张小一些的')
    .refine((value) => /^[A-Za-z0-9+/=\r\n]+$/.test(value), '图片内容不是有效的编码'),
});
export type ChatImageAttachment = z.infer<typeof ChatImageAttachmentSchema>;

/** 只有图片、没有文字时存进消息正文的占位，界面上有图就不再重复显示这几个字 */
export const IMAGE_ONLY_PLACEHOLDER = '（图片）';

/** 第一期只认 OpenAI GPT Image 系列（含网关加上的目录前缀，如 openai/gpt-image-1） */
export function isGptImageModel(modelName: string): boolean {
  return modelName.trim().toLowerCase().includes('gpt-image');
}

export function normalizeModelCaps(raw: unknown): ModelCaps {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: ModelCaps = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = key.trim();
    if (!name || name.length > 128) continue;
    const parsed = ModelCapabilitySchema.safeParse(value);
    if (parsed.success) out[name] = parsed.data;
  }
  return out;
}

/** 名称能认出的生图模型优先于库里的旧记录，避免把 gpt-image 当成能看图的对话模型 */
export function effectiveModelCapability(
  modelName: string,
  caps: ModelCaps | undefined
): ModelCapability {
  const saved = caps?.[modelName];
  if (isGptImageModel(modelName)) {
    return {
      vision: 'no',
      imageGen: true,
      testedAt: saved?.testedAt,
      note: saved?.note ?? 'GPT 生图模型，不能识别图片',
    };
  }
  return saved ?? { vision: 'untested', imageGen: false };
}

/**
 * 图片即将发给这个模型时，返回要展示给用户的提醒。
 * 已经确认能看图则返回 null，调用方可以放行。
 */
export function visionBlockUserMessage(
  modelName: string,
  cap: ModelCapability
): string | null {
  if (cap.imageGen || isGptImageModel(modelName)) {
    return `「${modelName}」是生图模型，不能识别图片。请去掉图片，用文字描述想画的内容。`;
  }
  if (cap.vision === 'yes') return null;
  if (cap.vision === 'no') {
    return `「${modelName}」不能识别图片。请换成已测试能看图的模型，或先去掉图片再发送。`;
  }
  return `还没确认「${modelName}」能看图。请先在设置里点该模型做识图测试；确认之前不要把图片发给它。`;
}

/** 从消息 meta 里读出真正的图片，脏数据直接丢掉 */
export function readMessageImages(meta: unknown): ChatImageAttachment[] {
  if (!meta || typeof meta !== 'object') return [];
  const raw = (meta as { images?: unknown }).images;
  if (!Array.isArray(raw)) return [];
  const images: ChatImageAttachment[] = [];
  for (const item of raw) {
    const parsed = ChatImageAttachmentSchema.safeParse(item);
    if (parsed.success) {
      images.push({
        mime: parsed.data.mime,
        dataBase64: parsed.data.dataBase64.replace(/\s+/g, ''),
      });
    }
  }
  return images;
}
