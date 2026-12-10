import { describe, expect, it } from 'vitest';
import type { CodeAgentModelDto } from '@nbot/shared';
import {
  agyModelDisplay,
  findAgyThinkingGroup,
  groupAgyThinkingModels,
  parseAgyThinkingModel,
} from '../src/lib/codeModelVariants';

const agyModels: CodeAgentModelDto[] = [
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
];

describe('agy 思考档展示归组', () => {
  it('同族 High/XHigh 合并为一行，档位按 Low→Ultra 排序', () => {
    const rows = groupAgyThinkingModels(agyModels, 'agy', '');
    const neon = rows.find(
      (row) => row.kind === 'group' && row.group.baseName === 'Gemini 4 Neon'
    );
    expect(neon?.kind).toBe('group');
    if (neon?.kind !== 'group') return;
    expect(neon.group.levels.map((level) => level.level)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    expect(neon.group.representative.id).toBe('gemini-4-neon-medium');
    expect(
      rows.filter(
        (row) => row.kind === 'single' && row.model.id.startsWith('gemini-4-neon')
      )
    ).toHaveLength(0);
  });

  it('Orchestrator (Neon/Carbon/Argon) 不是思考档，保持独立', () => {
    const rows = groupAgyThinkingModels(agyModels, 'agy', '');
    const orchestrators = rows.filter(
      (row) => row.kind === 'single' && row.model.id.includes('orchestrator')
    );
    expect(orchestrators).toHaveLength(3);
    expect(
      orchestrators.map((row) =>
        row.kind === 'single' ? parseAgyThinkingModel(row.model) : null
      )
    ).toEqual([null, null, null]);
  });

  it('当前选中的 flat 模型能定位到组内档位', () => {
    const rows = groupAgyThinkingModels(
      agyModels,
      'agy',
      'gemini-4-neon-xhigh'
    );
    const neon = rows.find(
      (row) => row.kind === 'group' && row.group.baseName === 'Gemini 4 Neon'
    );
    expect(neon?.kind).toBe('group');
    if (neon?.kind !== 'group') return;
    expect(neon.group.selectedLevel).toBe('xhigh');
    expect(neon.group.representative.id).toBe('gemini-4-neon-xhigh');
  });

  it('只有单档可见时不合并；名称后缀与 ID 不对应也不合并', () => {
    const single = groupAgyThinkingModels(
      [agyModels[0]],
      'agy',
      'gemini-4-neon-high'
    );
    expect(single.every((row) => row.kind === 'single')).toBe(true);

    const mismatch: CodeAgentModelDto[] = [
      { id: 'weird-model', name: 'Weird Model (High)' },
      { id: 'weird-model-low', name: 'Weird Model (Low)' },
    ];
    const mismatchRows = groupAgyThinkingModels(mismatch, 'agy', '');
    expect(mismatchRows.every((row) => row.kind === 'single')).toBe(true);
  });

  it('非 agy 助手不归组；触发按钮显示基础名 + 档位', () => {
    const rows = groupAgyThinkingModels(agyModels, 'opencode', '');
    expect(rows.every((row) => row.kind === 'single')).toBe(true);
    expect(
      agyModelDisplay(
        { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        'agy'
      )
    ).toEqual({ name: 'Gemini 4 Neon', levelLabel: 'High' });
    expect(
      agyModelDisplay(
        { id: 'plain-model', name: 'Plain Model' },
        'agy'
      )
    ).toEqual({ name: 'Plain Model', levelLabel: null });
  });

  it('选中模型所在组能返回完整档位，供右侧 Thinking 控件使用', () => {
    const group = findAgyThinkingGroup(
      agyModels,
      'agy',
      'claude-opus-5-5-medium'
    );
    expect(group?.baseName).toBe('Claude Opus 5.5');
    expect(group?.levels.map((level) => level.level)).toEqual([
      'low',
      'medium',
      'high',
    ]);
    expect(group?.selectedLevel).toBe('medium');
  });
});
