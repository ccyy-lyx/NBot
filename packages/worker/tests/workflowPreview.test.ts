import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildWorkflowInjectionPreview,
  buildWorkflowWrappedPrompt,
  resolveBuiltinCodingFlowDir,
  validateAndLoadWorkflowBundle,
  verifyWorkflowWrappedExclusions,
} from '../src/workflowEngine.js';

let tempDir = '';

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-workflow-preview-'));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function loadBundle() {
  const result = validateAndLoadWorkflowBundle(resolveBuiltinCodingFlowDir());
  if (!result.ok) throw new Error(result.reason);
  return result.bundle;
}

describe('S8 注入只读预览', () => {
  it('auto 模式拼接固定前导、AGENTS 摘要与项目规则，且不写目标目录', () => {
    fs.writeFileSync(path.join(tempDir, 'AGENTS.md'), '# 项目规则\n', 'utf8');
    const before = fs.readdirSync(tempDir).sort();
    const preview = buildWorkflowInjectionPreview({
      cwd: tempDir,
      workflowSkill: 'auto',
      bundle: loadBundle(),
      userPrompt: '看一下当前目录',
    });
    expect(preview.finalPrompt).toContain(
      '【NBot 内置编程工作流运行时指令'
    );
    expect(preview.finalPrompt).toContain('看一下当前目录');
    expect(preview.detectedProjectRules).toContain('AGENTS.md');
    expect(preview.sources.some((source) => source.includes('项目规则'))).toBe(
      true
    );
    expect(preview.bundleVersion).toMatch(/^cf-/);
    expect(fs.readdirSync(tempDir).sort()).toEqual(before);
  });

  it('O9 native / off 模式只返回用户原文，不注入内置规范', () => {
    const bundle = loadBundle();
    for (const workflowMode of ['native', 'off'] as const) {
      const preview = buildWorkflowInjectionPreview({
        cwd: tempDir,
        workflowSkill: 'auto',
        workflowMode,
        bundle,
        userPrompt: '只看项目文件',
      });
      expect(preview.finalPrompt).toBe('只看项目文件');
      expect(preview.detectedProjectRules).toEqual([]);
    }
  });

  it('none 模式只返回用户原文，不注入任何工作流', () => {    const preview = buildWorkflowInjectionPreview({
      cwd: tempDir,
      workflowSkill: 'none',
      bundle: loadBundle(),
      userPrompt: '自由对话任务',
    });
    expect(preview.finalPrompt).toBe('自由对话任务');
    expect(preview.sources.some((source) => source.includes('不使用工作流'))).toBe(
      true
    );
    expect(preview.detectedProjectRules).toEqual([]);
  });

  it('默认 auto 只排除项目路径提示时保留内置入口新标题、安全门禁与用户原话并通过核验', () => {
    fs.writeFileSync(path.join(tempDir, 'AGENTS.md'), '# 项目规则\n', 'utf8');
    const wrapped = buildWorkflowWrappedPrompt({
      cwd: tempDir,
      userPrompt: '保留我的原始用户指令',
      workflowSkill: 'auto',
      bundle: loadBundle(),
      excludedIds: ['project.hint:agents'],
    });
    expect(wrapped.exclusionError).toBeUndefined();
    expect(wrapped.includedIds).toContain('builtin.entry');
    expect(wrapped.includedIds).not.toContain('project.hint:agents');
    expect(wrapped.detectedProjectRules).not.toContain('AGENTS.md');
    expect(wrapped.finalPrompt).toContain('【内置入口：门禁与双通道分流规范】');
    expect(wrapped.finalPrompt).toContain('零污染铁律');
    expect(wrapped.finalPrompt).toContain('【主人原始任务指令】');
    expect(wrapped.finalPrompt).toContain('保留我的原始用户指令');
    expect(wrapped.finalPrompt).not.toContain('AGENTS.md');
    expect(wrapped.finalPrompt).not.toContain('摘自内置');
    expect(wrapped.readEvidence.map((item) => item.itemId)).toEqual(['builtin.entry']);
    expect(verifyWorkflowWrappedExclusions(wrapped, ['project.hint:agents'], {
      workflowSkill: 'auto', workflowMode: 'nbot',
    })).toBeNull();
  });

  it('无排除保留内置入口与项目提示，排除内置入口会移除标题并保持原门禁', () => {
    fs.writeFileSync(path.join(tempDir, 'AGENTS.md'), '# 项目规则\n', 'utf8');
    const bundle = loadBundle();
    const normal = buildWorkflowWrappedPrompt({
      cwd: tempDir, userPrompt: '正常发送', workflowSkill: 'auto', bundle,
    });
    expect(normal.finalPrompt).toContain('【内置入口：门禁与双通道分流规范】');
    expect(normal.detectedProjectRules).toContain('AGENTS.md');
    expect(normal.includedIds).toEqual(expect.arrayContaining(['project.hint:agents', 'builtin.entry']));

    const noEntry = buildWorkflowWrappedPrompt({
      cwd: tempDir, userPrompt: '排除入口', workflowSkill: 'auto', bundle,
      excludedIds: ['builtin.entry'],
    });
    expect(noEntry.finalPrompt).not.toContain('【内置入口：门禁与双通道分流规范】');
    expect(noEntry.finalPrompt).not.toContain('当前选用技能：auto');
    expect(noEntry.includedIds).not.toContain('builtin.entry');
    expect(noEntry.finalPrompt).toContain('【主人原始任务指令】');
    expect(verifyWorkflowWrappedExclusions(noEntry, ['builtin.entry'], {
      workflowSkill: 'auto', workflowMode: 'nbot',
    })).toBeNull();
  });

  it('内置摘录混合代码块仍无法拆分时在核验前返回阻断码', () => {
    const base = loadBundle();
    const wrapped = buildWorkflowWrappedPrompt({
      cwd: tempDir, userPrompt: '混合块', workflowSkill: 'auto',
      bundle: { ...base, agentsMd: '```text\n读取 AGENTS.md 后执行门禁\n```\n' },
      excludedIds: ['project.hint:agents'],
    });
    expect(wrapped.exclusionError).toBe('CONTEXT_EXCLUSION_UNSUPPORTED');
    expect(verifyWorkflowWrappedExclusions(wrapped, ['project.hint:agents'], {
      workflowSkill: 'auto', workflowMode: 'nbot',
    })).toBe('CONTEXT_EXCLUSION_UNSUPPORTED');
  });

  it('指定技能包含技能规范与通用底线摘要', () => {
    const preview = buildWorkflowInjectionPreview({
      cwd: tempDir,
      workflowSkill: 'wf-review',
      bundle: loadBundle(),
      userPrompt: '审查当前改动',
    });
    expect(preview.finalPrompt).toContain('指定工作流技能规范：wf-review');
    expect(preview.finalPrompt).toContain('通用工程与表达底线');
    expect(preview.sources.some((source) => source.includes('wf-review'))).toBe(
      true
    );
  });
});
