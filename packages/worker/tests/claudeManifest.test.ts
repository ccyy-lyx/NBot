import { describe, expect, it } from 'vitest';
import { buildDefaultCapabilities } from '../src/runtime/types.js';
import {
  applyClaudeContextSuffix,
  mergeClaudeManifest,
  transformT3Manifest,
  type ClaudeManifest,
} from '../src/runtime/claudeManifest.js';

const rawT3 = {
  version: 1,
  updatedAt: '2026-12-06T09:00:00Z',
  providers: {
    claudeAgent: {
      profiles: {
        'opus-4-6': {
          capabilities: {
            optionDescriptors: [
              {
                id: 'effort',
                label: 'Reasoning',
                type: 'select',
                options: [
                  { id: 'low', label: 'Low' },
                  { id: 'high', label: 'High', isDefault: true },
                  { id: 'max', label: 'Max' },
                ],
              },
              { id: 'fastMode', label: 'Fast Mode', type: 'boolean' },
              {
                id: 'contextWindow',
                label: 'Context Window',
                type: 'select',
                options: [
                  { id: '200k', label: '200k' },
                  { id: '1m', label: '1M', isDefault: true },
                ],
              },
            ],
          },
          adapter: {
            claudeCode: {
              contextWindowTokens: { '200k': 200000, '1m': 1000000 },
              modelSuffixes: { contextWindow: { '1m': '[1m]' } },
            },
          },
        },
      },
      models: [
        {
          slug: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          aliases: ['claude-opus-4.6'],
          status: 'legacy',
          profile: 'opus-4-6',
        },
      ],
    },
  },
};

describe('S6 Claude 清单映射：只补能力描述，不做模型列表兜底', () => {
  it('transformT3Manifest 提取 effort/context/fast 并保留来源', () => {
    const manifest = transformT3Manifest(rawT3);
    expect(manifest.license).toBe('MIT');
    expect(manifest.models).toHaveLength(1);
    const model = manifest.models[0];
    expect(model.slug).toBe('claude-opus-4-6');
    expect(model.effort?.options.map((item) => item.value)).toEqual([
      'low',
      'high',
      'max',
    ]);
    expect(model.contextWindow?.options.map((item) => item.value)).toEqual([
      '200k',
      '1m',
    ]);
    expect(model.fastMode).toBe(true);
    expect(model.contextSuffixes).toEqual({ '1m': '[1m]' });
  });

  it('mergeClaudeManifest 把档位挂到 ACP 返回的模型并标清单版本', () => {
    const manifest: ClaudeManifest = transformT3Manifest(rawT3);
    const base = buildDefaultCapabilities({
      agentId: 'claude',
      runtimeKind: 'acp',
      implementation: 'claude-agent-acp',
      providerLabel: 'Claude Code (ACP)',
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
      efforts: ['low', 'high'],
    });
    const merged = mergeClaudeManifest(base, manifest, '2.1.337');
    const model = merged.models[0];
    expect(model.options?.find((option) => option.role === 'reasoning')?.id).toBe(
      'effort'
    );
    expect(model.options?.find((option) => option.role === 'speed')?.values?.map(
      (value) => value.value
    )).toEqual(['standard', 'fast']);
    expect(
      model.options?.find((option) => option.role === 'context')?.values
    ).toHaveLength(2);
    expect(merged.catalog?.source).toBe('claude-manifest');
    expect(merged.catalog?.stale).toBe(false);
    expect(merged.catalog?.manifestVersion).toBe('1');
  });

  it('本地 Claude 版本低于清单最低版本时标 stale，仍不阻塞展示', () => {
    const manifest: ClaudeManifest = transformT3Manifest(rawT3);
    const base = buildDefaultCapabilities({
      agentId: 'claude',
      runtimeKind: 'acp',
      implementation: 'claude-agent-acp',
      providerLabel: 'Claude Code (ACP)',
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    });
    const merged = mergeClaudeManifest(base, manifest, '2.1.100');
    expect(merged.catalog?.stale).toBe(true);
    expect(merged.catalog?.note).toContain('可能已过期');
    expect(merged.models[0].options?.length).toBeGreaterThan(0);
  });

  it('contextWindow 1M 编码为模型后缀，200k 与未选择不加后缀', () => {
    const manifest: ClaudeManifest = transformT3Manifest(rawT3);
    expect(
      applyClaudeContextSuffix(
        'claude-opus-4-6',
        [{ id: 'contextWindow', value: '1m' }],
        manifest
      )
    ).toBe('claude-opus-4-6[1m]');
    expect(
      applyClaudeContextSuffix(
        'claude-opus-4-6',
        [{ id: 'contextWindow', value: '200k' }],
        manifest
      )
    ).toBe('claude-opus-4-6');
    expect(applyClaudeContextSuffix('claude-opus-4-6', [], manifest)).toBe(
      'claude-opus-4-6'
    );
  });

  it('固定 Context 的模型只加标签不生成单档控件（Opus 5.5 固定 1M）', () => {
    const manifest: ClaudeManifest = {
      ...transformT3Manifest(rawT3),
      models: [
        {
          slug: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          fixedContextTokens: 1_000_000,
        },
      ],
    };
    const base = buildDefaultCapabilities({
      agentId: 'claude',
      runtimeKind: 'acp',
      implementation: 'claude-agent-acp',
      providerLabel: 'Claude Code (ACP)',
      models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
    });
    const merged = mergeClaudeManifest(base, manifest, '2.1.337');
    const model = merged.models[0];
    expect(model.options?.some((option) => option.role === 'context') ?? false).toBe(
      false
    );
    expect(model.tag).toContain('固定 1M');
  });

  it('读不到本机 Claude 版本时不谎报过期，给出人工检查提示', () => {
    const manifest: ClaudeManifest = transformT3Manifest(rawT3);
    const base = buildDefaultCapabilities({
      agentId: 'claude',
      runtimeKind: 'acp',
      implementation: 'claude-agent-acp',
      providerLabel: 'Claude Code (ACP)',
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    });
    const merged = mergeClaudeManifest(base, manifest, undefined);
    expect(merged.catalog?.stale).toBe(false);
    expect(merged.catalog?.note).toContain('未能读取本机 Claude Code 版本');
  });

  it('清单里没有的模型只保留 ACP 信息，不补假档位', () => {
    const manifest: ClaudeManifest = transformT3Manifest(rawT3);
    const base = buildDefaultCapabilities({
      agentId: 'claude',
      runtimeKind: 'acp',
      implementation: 'claude-agent-acp',
      providerLabel: 'Claude Code (ACP)',
      models: [{ id: 'claude-unknown', name: 'Unknown' }],
    });
    const merged = mergeClaudeManifest(base, manifest, '2.1.337');
    expect(merged.models[0].options ?? []).toEqual([]);
    expect(merged.catalog?.manifestVersion).toBe('1');
  });
});
