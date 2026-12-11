/**
 * S1 工作流项目升级判定：
 * - 无清单只新增；有清单按“未改更新 / 已新版 / 用户改过 / 无清单 / 上游移除”分类；
 * - 预览不写盘；执行只写新增/更新；失败如实报告；重复执行幂等；版本不一致拒绝。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathGuard } from '../src/pathGuard.js';
import {
  applyWorkflowUpgrade,
  previewWorkflowUpgrade,
  WorkflowUpgradeError,
} from '../src/workflowEngine.js';
import {
  createWorkflowFixture,
  listRelativeFiles,
  removeDir,
} from './fixtures/workflowFixture.js';

let tempRoot = '';
let seq = 0;

function makeDir(name: string): string {
  const dir = path.join(tempRoot, `${name}-${seq++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function hashOf(filePath: string): string {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

function manifestFor(root: string): Record<string, string> {
  const manifest: Record<string, string> = {};
  for (const rel of listRelativeFiles(root)) {
    if (rel === 'AGENTS.md' || rel.startsWith('.agents/')) {
      manifest[rel] = hashOf(path.join(root, ...rel.split('/')));
    }
  }
  return manifest;
}

function copyTree(source: string, target: string): void {
  fs.mkdirSync(target, { recursive: true });
  for (const rel of listRelativeFiles(source)) {
    const src = path.join(source, ...rel.split('/'));
    const dest = path.join(target, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function upgradeParams(
  sourceDir: string,
  targetDir: string,
  previousManifest: Record<string, string>,
  bundleVersion = 'cf-current'
) {
  return {
    targetDir,
    sourceDir,
    bundleVersion,
    previousManifest,
    pathGuard: new PathGuard([targetDir]),
  };
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-workflow-upgrade-'));
});

afterEach(() => {
  removeDir(tempRoot);
});

describe('S1 工作流项目升级', () => {
  it('无清单：已有文件跳过，新增文件复制，预览不写盘', () => {
    const source = makeDir('source');
    const target = makeDir('target');
    createWorkflowFixture(source);
    createWorkflowFixture(target);
    const newRel = '.agents/skills/wf-review/resources/new-checklist.md';
    fs.mkdirSync(path.dirname(path.join(source, ...newRel.split('/'))), {
      recursive: true,
    });
    fs.writeFileSync(path.join(source, ...newRel.split('/')), '# 新清单\n');

    const before = manifestFor(target);
    const preview = previewWorkflowUpgrade(
      upgradeParams(source, target, {})
    );
    expect(preview.hasManifest).toBe(false);
    expect(
      preview.files.find((file) => file.path === 'AGENTS.md')?.category
    ).toBe('unmanaged');
    expect(
      preview.files.find((file) => file.path === newRel)?.category
    ).toBe('add');
    expect(manifestFor(target)).toEqual(before);

    const applied = applyWorkflowUpgrade(upgradeParams(source, target, {}));
    expect(manifestFor(target)).toMatchObject({
      [newRel]: hashOf(path.join(source, ...newRel.split('/'))),
    });
    expect(applied.manifest[newRel]).toBe(
      hashOf(path.join(source, ...newRel.split('/')))
    );
    expect(applied.files.find((file) => file.path === 'AGENTS.md')?.category).toBe(
      'unmanaged'
    );
  });

  it('有清单：未改更新、已新版不写、用户改过跳过、上游移除保留', () => {
    const source = makeDir('source');
    const target = makeDir('target');
    createWorkflowFixture(source);
    copyTree(source, target);
    const previousManifest = manifestFor(source);

    // 上游更新 AGENTS.md；用户手改 wf-fix；上游移除 wf-plan 资源；新增一个文件
    const agentsPath = path.join(source, 'AGENTS.md');
    fs.writeFileSync(agentsPath, '# AGENTS 新版\n');
    const userModifiedRel = '.agents/skills/wf-fix/SKILL.md';
    fs.writeFileSync(
      path.join(target, ...userModifiedRel.split('/')),
      '# 用户手改，不能被覆盖\n'
    );
    const removedRel = '.agents/skills/wf-plan/resources/实现切片计划模板.md';
    fs.unlinkSync(path.join(source, ...removedRel.split('/')));
    const addedRel = '.agents/skills/wf-review/resources/new-checklist.md';
    fs.mkdirSync(path.dirname(path.join(source, ...addedRel.split('/'))), {
      recursive: true,
    });
    fs.writeFileSync(path.join(source, ...addedRel.split('/')), '# 新增\n');

    const preview = previewWorkflowUpgrade(
      upgradeParams(source, target, previousManifest)
    );
    expect(preview.hasManifest).toBe(true);
    expect(preview.counts.update).toBeGreaterThanOrEqual(1);
    expect(
      preview.files.find((file) => file.path === 'AGENTS.md')?.category
    ).toBe('update');
    expect(
      preview.files.find((file) => file.path === userModifiedRel)?.category
    ).toBe('modified');
    expect(
      preview.files.find((file) => file.path === removedRel)?.category
    ).toBe('removed');
    expect(
      preview.files.find((file) => file.path === addedRel)?.category
    ).toBe('add');

    const applied = applyWorkflowUpgrade(
      upgradeParams(source, target, previousManifest)
    );
    expect(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8')).toContain(
      'AGENTS 新版'
    );
    expect(
      fs.readFileSync(
        path.join(target, ...userModifiedRel.split('/')),
        'utf8'
      )
    ).toContain('用户手改');
    expect(
      fs.existsSync(path.join(target, ...removedRel.split('/')))
    ).toBe(true);
    expect(fs.existsSync(path.join(target, ...addedRel.split('/')))).toBe(true);

    expect(applied.manifest['AGENTS.md']).toBe(hashOf(agentsPath));
    expect(applied.manifest[userModifiedRel]).toBe(
      previousManifest[userModifiedRel]
    );
    expect(applied.manifest[removedRel]).toBe(previousManifest[removedRel]);
    expect(applied.manifest[addedRel]).toBe(
      hashOf(path.join(source, ...addedRel.split('/')))
    );
  });

  it('已是最新版不写盘；重复执行幂等', () => {
    const source = makeDir('source');
    const target = makeDir('target');
    createWorkflowFixture(source);
    copyTree(source, target);
    const previousManifest = manifestFor(source);
    const agents = path.join(target, 'AGENTS.md');
    const before = fs.statSync(agents).mtimeMs;

    const preview = previewWorkflowUpgrade(
      upgradeParams(source, target, previousManifest)
    );
    expect(preview.counts.latest).toBeGreaterThan(0);
    expect(preview.counts.update).toBe(0);
    expect(fs.statSync(agents).mtimeMs).toBe(before);

    const applied = applyWorkflowUpgrade(
      upgradeParams(source, target, previousManifest)
    );
    expect(applied.counts.update).toBe(0);
    expect(fs.statSync(agents).mtimeMs).toBe(before);
    const again = applyWorkflowUpgrade(
      upgradeParams(source, target, applied.manifest)
    );
    expect(again.counts.update).toBe(0);
    expect(again.manifest['AGENTS.md']).toBe(applied.manifest['AGENTS.md']);
  });

  it('目标不是普通文件时报告 failed，不写盘', () => {
    const source = makeDir('source');
    const target = makeDir('target');
    createWorkflowFixture(source);
    copyTree(source, target);
    const brokenRel = '.agents/skills/wf-plan/SKILL.md';
    const brokenPath = path.join(target, ...brokenRel.split('/'));
    fs.unlinkSync(brokenPath);
    fs.mkdirSync(brokenPath);

    const preview = previewWorkflowUpgrade(
      upgradeParams(source, target, manifestFor(source))
    );
    expect(
      preview.files.find((file) => file.path === brokenRel)?.category
    ).toBe('failed');
    expect(fs.statSync(brokenPath).isDirectory()).toBe(true);
  });

  it('预览版本与当前版本不一致时拒绝执行', () => {
    const source = makeDir('source');
    const target = makeDir('target');
    createWorkflowFixture(source);
    createWorkflowFixture(target);
    expect(() =>
      applyWorkflowUpgrade({
        ...upgradeParams(source, target, {}, 'cf-new'),
        expectedBundleVersion: 'cf-old',
      })
    ).toThrow(WorkflowUpgradeError);
  });

  it('未授权目标目录被 PathGuard 拒绝', () => {
    const source = makeDir('source');
    const target = makeDir('target');
    createWorkflowFixture(source);
    createWorkflowFixture(target);
    const unauthorized = makeDir('other');
    expect(() =>
      previewWorkflowUpgrade({
        targetDir: unauthorized,
        sourceDir: source,
        bundleVersion: 'cf-current',
        previousManifest: {},
        pathGuard: new PathGuard([target]),
      })
    ).toThrow();
  });

  it('篡改清单中的路径穿越键被忽略', () => {
    const source = makeDir('source');
    const target = makeDir('target');
    createWorkflowFixture(source);
    copyTree(source, target);
    const preview = previewWorkflowUpgrade(
      upgradeParams(source, target, {
        '../evil.md': 'a'.repeat(64),
        'AGENTS.md': 'b'.repeat(64),
      })
    );
    expect(
      preview.files.some((file) => file.path.includes('evil'))
    ).toBe(false);
  });

  it('目标子目录是指向项目外的符号链接时拒绝升级', () => {
    const source = makeDir('source');
    const target = makeDir('target');
    const outside = makeDir('outside');
    createWorkflowFixture(source);
    const linkPath = path.join(target, '.agents');
    try {
      fs.symlinkSync(
        outside,
        linkPath,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch {
      // 当前环境不允许创建符号链接时跳过，生产环境仍由真实路径校验兜底
      return;
    }
    expect(() =>
      previewWorkflowUpgrade(upgradeParams(source, target, {}))
    ).toThrow(/符号链接/);
  });
});
