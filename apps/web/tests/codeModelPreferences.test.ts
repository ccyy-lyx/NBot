import { describe, expect, it } from 'vitest';
import type { CodeAgentCapabilitiesDto, CodeAgentModelDto } from '@nbot/shared';
import {
  decorateModelsWithPreferences,
  emptyModelPreferences,
  hasAllIds,
  matchesModelQuery,
  mergeCapabilityPreferences,
  sortModelsForPicker,
  toggleIds,
  visiblePickerModels,
} from '../src/lib/codeModelPreferences';

const models: CodeAgentModelDto[] = [
  { id: 'a', name: 'Alpha', tag: '原生' },
  { id: 'b', name: 'Beta', tag: 'SDK' },
  { id: 'c', name: 'Gamma' },
];

describe('codeModelPreferences 纯函数', () => {
  it('合并迟到目录时只沿用同一助手的较新偏好并同步模型标记', () => {
    const older = { ...emptyModelPreferences('codex'), revision: 1 };
    const newer = {
      ...older,
      hiddenModels: ['a'],
      favoriteModels: ['b'],
      modelOrder: ['b', 'a'],
      revision: 2,
    };
    const capabilities: CodeAgentCapabilitiesDto = {
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'test',
      providerLabel: 'Codex',
      models,
      modes: [],
      efforts: [],
      actions: [],
      supportsQuestions: false,
      supportsFork: false,
      supportsResume: true,
      fetchedAt: '',
      source: 'worker',
      modelPreferences: older,
    };
    const merged = mergeCapabilityPreferences(capabilities, newer);
    expect(merged.modelPreferences).toEqual(newer);
    expect(merged.models[0]).toMatchObject({ id: 'a', hidden: true, order: 1 });
    expect(merged.models[1]).toMatchObject({ id: 'b', favorite: true, order: 0 });
    expect(mergeCapabilityPreferences({ ...capabilities, modelPreferences: newer }, older).modelPreferences).toEqual(newer);
    expect(mergeCapabilityPreferences(capabilities, { ...newer, agentId: 'claude' })).toBe(capabilities);
  });

  it('默认快照 revision=0，收藏/隐藏/排序都为空', () => {
    expect(emptyModelPreferences('codex')).toEqual({
      agentId: 'codex',
      hiddenModels: [],
      favoriteModels: [],
      modelOrder: [],
      revision: 0,
      updatedAt: '',
    });
  });

  it('整组 toggle：全在则移除，否则补齐，不出现组内一半状态', () => {
    expect(toggleIds([], ['a', 'b'])).toEqual(['a', 'b']);
    expect(toggleIds(['a', 'b'], ['a', 'b'])).toEqual([]);
    expect(toggleIds(['a'], ['a', 'b'])).toEqual(['a', 'b']);
    expect(hasAllIds(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(hasAllIds(['a'], ['a', 'b'])).toBe(false);
  });

  it('偏好快照映射到模型标记，收藏置顶、自定义排序生效', () => {
    const decorated = decorateModelsWithPreferences(models, {
      agentId: 'codex',
      hiddenModels: ['c'],
      favoriteModels: ['b'],
      modelOrder: ['b', 'a', 'c'],
      revision: 3,
      updatedAt: '',
    });
    expect(decorated.find((m) => m.id === 'b')).toMatchObject({
      favorite: true,
      hidden: false,
      order: 0,
    });
    expect(decorated.find((m) => m.id === 'c')).toMatchObject({
      favorite: false,
      hidden: true,
      order: 2,
    });
    expect(sortModelsForPicker(decorated).map((m) => m.id)).toEqual([
      'b',
      'a',
      'c',
    ]);
  });

  it('搜索匹配名称/ID/来源标签；空关键字全部命中', () => {
    expect(matchesModelQuery(models[0], 'alp')).toBe(true);
    expect(matchesModelQuery(models[1], 'SDK')).toBe(true);
    expect(matchesModelQuery(models[2], 'gamma')).toBe(true);
    expect(matchesModelQuery(models[0], '')).toBe(true);
    expect(matchesModelQuery(models[0], 'zzz')).toBe(false);
  });

  it('可见列表隐藏非当前模型，但保留当前选中的隐藏模型', () => {
    const preferences = {
      agentId: 'codex' as const,
      hiddenModels: ['b'],
      favoriteModels: [],
      modelOrder: [],
      revision: 1,
      updatedAt: '',
    };
    expect(
      visiblePickerModels(models, preferences, 'a', '').map((m) => m.id)
    ).toEqual(['a', 'c']);
    expect(
      visiblePickerModels(models, preferences, 'b', '').map((m) => m.id)
    ).toEqual(['a', 'b', 'c']);
  });
});
