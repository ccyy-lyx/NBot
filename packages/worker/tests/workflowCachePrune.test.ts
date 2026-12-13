/**
 * 工作流旧版本缓存清理（P1-2 收尾）：
 * - 当前版本与 active.json 指向的版本永不删除；
 * - 其余版本按修改时间保留最近 2 份；
 * - 超出保留份数且超过 30 天才删除；
 * - 损坏的 active.json、普通文件与非法目录名不影响清理。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkflowBundleMount } from '../src/runtime/workflowBundle.js';

const DAY_MS = 24 * 60 * 60 * 1000;

let tempRoot = '';
let home = '';
let root = '';

function createVersionDir(name: string, ageDays: number): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), `# ${name}\n`, 'utf8');
  const mtime = new Date(Date.now() - ageDays * DAY_MS);
  fs.utimesSync(dir, mtime, mtime);
  return dir;
}

function writeActive(version: string): void {
  fs.writeFileSync(
    path.join(root, 'active.json'),
    JSON.stringify({ bundleVersion: version, sourceKind: 'cache' }),
    'utf8'
  );
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-workflow-prune-'));
  home = path.join(tempRoot, 'nbot-home');
  root = path.join(home, 'workflows', 'coding_flow');
  fs.mkdirSync(root, { recursive: true });
});

afterEach(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // 测试清理失败不阻塞
  }
});

describe('工作流旧版本缓存清理', () => {
  it('保留当前版本、active 版本与最近 2 份，删除更老且超过 30 天的目录', () => {
    createVersionDir('v-active', 40);
    createVersionDir('v-current', 0);
    createVersionDir('v-new-1', 1);
    createVersionDir('v-new-2', 2);
    createVersionDir('v-old-1', 40);
    createVersionDir('v-old-2', 50);
    writeActive('v-active');

    const mount = new WorkflowBundleMount({ nbotHome: home });
    const result = mount.pruneOldVersions('v-current');

    expect(result.removed.sort()).toEqual(['v-old-1', 'v-old-2']);
    expect(result.kept.sort()).toEqual([
      'v-active',
      'v-current',
      'v-new-1',
      'v-new-2',
    ]);
    expect(fs.existsSync(path.join(root, 'v-active'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'v-current'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'v-new-1'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'v-new-2'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'v-old-1'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'v-old-2'))).toBe(false);
  });

  it('超出保留份数但仍在 30 天内时保留，避免误删近期目录', () => {
    createVersionDir('v-current', 0);
    createVersionDir('v-new-1', 1);
    createVersionDir('v-new-2', 2);
    createVersionDir('v-new-3', 3);
    writeActive('v-current');

    const mount = new WorkflowBundleMount({ nbotHome: home });
    const result = mount.pruneOldVersions('v-current');

    expect(result.removed).toEqual([]);
    expect(result.kept.sort()).toEqual([
      'v-current',
      'v-new-1',
      'v-new-2',
      'v-new-3',
    ]);
  });

  it('active.json 损坏或缺失时忽略，不影响清理', () => {
    createVersionDir('v-current', 0);
    createVersionDir('v-new-1', 1);
    createVersionDir('v-new-2', 2);
    createVersionDir('v-old', 40);
    fs.writeFileSync(path.join(root, 'active.json'), '{ bad json', 'utf8');

    const mount = new WorkflowBundleMount({ nbotHome: home });
    const result = mount.pruneOldVersions('v-current');

    expect(result.removed).toEqual(['v-old']);
    expect(fs.existsSync(path.join(root, 'v-current'))).toBe(true);
  });

  it('普通文件、active.json 与非法名称不会被当作版本目录删除', () => {
    createVersionDir('v-current', 0);
    fs.writeFileSync(path.join(root, 'not-a-dir'), 'keep me', 'utf8');
    writeActive('v-current');

    const mount = new WorkflowBundleMount({ nbotHome: home });
    const result = mount.pruneOldVersions('v-current');

    expect(result.removed).toEqual([]);
    expect(fs.existsSync(path.join(root, 'not-a-dir'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'active.json'))).toBe(true);
  });
});
