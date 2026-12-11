import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildWorkflowInjectionPreview,
  resolveBuiltinCodingFlowDir,
  validateAndLoadWorkflowBundle,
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
