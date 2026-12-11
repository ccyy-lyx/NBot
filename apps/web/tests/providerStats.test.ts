import { describe, expect, it } from 'vitest';
import type { ProviderSummary } from '@nbot/shared';
import {
  formatTokenCount,
  providerModelStats,
} from '../src/components/providers/providerStats';

function makeProvider(overrides: Partial<ProviderSummary>): ProviderSummary {
  return {
    id: 'p1',
    name: '测试源',
    kind: 'openai_compat',
    baseUrl: 'https://api.example.com/v1',
    apiKeyMask: 'sk-****abcd',
    models: [],
    modelCaps: {},
    familyModels: [],
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T08:30:00.000Z',
    ...overrides,
  };
}

describe('M1 B2 服务商卡片统计口径', () => {
  it('待测试数按 vision/toolCall 任一未测；生图模型不算待测', () => {
    const provider = makeProvider({
      models: ['gpt-4o', 'deepseek-chat', 'gpt-image-1'],
      modelCaps: {
        'gpt-4o': {
          vision: 'yes',
          imageGen: false,
          multimodal: 'yes',
          toolCall: 'yes',
          contextSource: 'upstream',
          stale: false,
        },
        'deepseek-chat': {
          vision: 'untested',
          imageGen: false,
          multimodal: 'untested',
          toolCall: 'untested',
          contextSource: 'unknown',
          stale: false,
        },
      },
      familyModels: ['gpt-4o', 'gpt-image-1'],
    });
    // gpt-image-1 即使写进家人名单也不计数（生图模型不可给家人）
    expect(providerModelStats(provider)).toEqual({
      models: 3,
      family: 1,
      untested: 1,
      visionYes: 1,
      toolYes: 1,
      visionNo: 1,
    });
  });

  it('语音源不参与能力测试；Token 数显示 K/M 与未知', () => {
    const voice = makeProvider({
      kind: 'siliconflow_asr',
      models: ['sense-voice'],
    });
    expect(providerModelStats(voice).untested).toBe(0);
    expect(formatTokenCount(128000)).toBe('128K');
    expect(formatTokenCount(1_000_000)).toBe('1M');
    expect(formatTokenCount(2_000_000)).toBe('2M');
    expect(formatTokenCount(undefined)).toBe('未知');
  });
});
