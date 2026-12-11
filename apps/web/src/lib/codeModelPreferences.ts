/**
 * Code 模型偏好纯函数（apps/web）
 * 职责：把账号级 hidden/favorite/order 快照换算成选择器可渲染的模型标记，
 * 并计算收藏/隐藏 toggle 后的完整数组；不直接发请求，便于单测。
 */
import type {
  CodeAgentId,
  CodeAgentCapabilitiesDto,
  CodeAgentModelDto,
  CodeModelPreferencesDto,
} from '@nbot/shared';

/** 保存接口需要的三个完整数组；revision 单独作为 expectedRevision 传入 */
export type CodeModelPreferencePatch = Pick<
  CodeModelPreferencesDto,
  'hiddenModels' | 'favoriteModels' | 'modelOrder'
>;

/** 无偏好记录时的默认快照；revision=0 与服务端首次保存口径一致 */
export function emptyModelPreferences(
  agentId: CodeAgentId
): CodeModelPreferencesDto {
  return {
    agentId,
    hiddenModels: [],
    favoriteModels: [],
    modelOrder: [],
    revision: 0,
    updatedAt: '',
  };
}

/** 传入的 ID 是否全部在列表里；agy 整组 toggle 用它判断“已收藏/已隐藏” */
export function hasAllIds(values: readonly string[], ids: readonly string[]): boolean {
  if (ids.length === 0) return false;
  const set = new Set(values);
  return ids.every((id) => set.has(id));
}

/**
 * 收藏/隐藏的整组 toggle：
 * - 整组都已存在 → 全部移除；
 * - 否则 → 全部加入（避免出现“组内一半隐藏”的中间状态）。
 */
export function toggleIds(current: readonly string[], ids: readonly string[]): string[] {
  const set = new Set(current);
  const allIn = hasAllIds(current, ids);
  for (const id of ids) {
    if (allIn) set.delete(id);
    else set.add(id);
  }
  return [...set];
}

/** 把偏好快照映射到模型 DTO；只影响展示，不修改原对象 */
export function decorateModelsWithPreferences(
  models: readonly CodeAgentModelDto[],
  preferences: CodeModelPreferencesDto | null | undefined
): CodeAgentModelDto[] {
  const hidden = new Set(preferences?.hiddenModels ?? []);
  const favorite = new Set(preferences?.favoriteModels ?? []);
  const orderIndex = new Map(
    (preferences?.modelOrder ?? []).map((modelId, index) => [modelId, index])
  );
  return models.map((model) => ({
    ...model,
    hidden: hidden.has(model.id),
    favorite: favorite.has(model.id),
    ...(orderIndex.has(model.id)
      ? { order: orderIndex.get(model.id) ?? 0 }
      : { order: undefined }),
  }));
}

/** 目录结果迟到时保留同一助手已知的较新偏好，并重新应用到新目录。 */
export function mergeCapabilityPreferences(
  capabilities: CodeAgentCapabilitiesDto,
  known: CodeModelPreferencesDto | null | undefined
): CodeAgentCapabilitiesDto {
  if (known && known.agentId !== capabilities.agentId) return capabilities;
  const target =
    !known ||
    (capabilities.modelPreferences &&
      capabilities.modelPreferences.revision >= known.revision)
      ? capabilities.modelPreferences
      : known;
  if (!target) return capabilities;
  return {
    ...capabilities,
    modelPreferences: target,
    models: decorateModelsWithPreferences(capabilities.models, target),
  };
}

/** 选择器展示顺序：收藏置顶，其次按账号自定义 order，最后保持目录原序 */
export function sortModelsForPicker(
  models: readonly CodeAgentModelDto[]
): CodeAgentModelDto[] {
  return [...models].sort((a, b) => {
    if (Boolean(a.favorite) !== Boolean(b.favorite)) return a.favorite ? -1 : 1;
    const orderA = typeof a.order === 'number' ? a.order : Number.MAX_SAFE_INTEGER;
    const orderB = typeof b.order === 'number' ? b.order : Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return 0;
  });
}

/** 搜索命中：名称、ID 或来源标签；大小写不敏感 */
export function matchesModelQuery(
  model: Pick<CodeAgentModelDto, 'name' | 'id' | 'tag'>,
  query: string
): boolean {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return true;
  return (
    model.name.toLowerCase().includes(keyword) ||
    model.id.toLowerCase().includes(keyword) ||
    (model.tag ?? '').toLowerCase().includes(keyword)
  );
}

/** 可见模型：隐藏项默认不展示，但当前选中项要保留，避免会话中被切走 */
export function visiblePickerModels(
  models: readonly CodeAgentModelDto[],
  preferences: CodeModelPreferencesDto | null | undefined,
  selectedModelId: string,
  query: string
): CodeAgentModelDto[] {
  const decorated = decorateModelsWithPreferences(models, preferences);
  return sortModelsForPicker(
    decorated.filter(
      (model) =>
        (!model.hidden || model.id === selectedModelId) &&
        matchesModelQuery(model, query)
    )
  );
}
