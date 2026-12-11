/**
 * S1/S4 本机工作流状态测试：
 * - active.json 读写、损坏回退、非法版本拒绝；
 * - 启动优先 GitHub 缓存 / 本地源目录，失败回退随仓内置；
 * - 回滚/重启持久化由 client 测试覆盖，本文件先验证状态层。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isSafeWorkflowVersion,
  loadStartupWorkflow,
  makeBuiltinWorkflowState,
  readActiveWorkflowState,
  resolveCachedWorkflowDir,
  writeActiveWorkflowState,
  type ActiveWorkflowState,
} from '../src/runtime/workflowState.js';
import { WorkflowBundleMount } from '../src/runtime/workflowBundle.js';
import {
  createWorkflowFixture,
  makeWritableRecursive,
  removeDir,
} from './fixtures/workflowFixture.js';

let tempRoot = '';
let seq = 0;

function makeDir(name: string): string {
  const dir = path.join(tempRoot, `${name}-${seq++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function prepareCache(source: string, home: string): {
  version: string;
  dir: string;
} {
  return new WorkflowBundleMount({ nbotHome: home }).prepare(source);
}

function writeState(home: string, state: ActiveWorkflowState): void {
  writeActiveWorkflowState(state, home);
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-workflow-state-'));
});

afterEach(() => {
  removeDir(tempRoot);
});

describe('S1/S4 本机工作流启动状态', () => {
  it('active.json 写入/读取往返，损坏 JSON 回退 warning', () => {
    const home = makeDir('home');
    const state: ActiveWorkflowState = {
      sourceKind: 'github',
      bundleVersion: 'cf-test000001',
      sourcePath: path.join(home, 'cache'),
      upstreamRef: 'main@a5dd882',
      checkedAt: '2026-12-11T10:30:00.000Z',
      lastError: null,
    };
    writeState(home, state);
    expect(readActiveWorkflowState(home)).toEqual({ state, warning: null });

    fs.writeFileSync(
      path.join(home, 'workflows', 'coding_flow', 'active.json'),
      '{not json',
      'utf8'
    );
    const broken = readActiveWorkflowState(home);
    expect(broken.state).toBeNull();
    expect(broken.warning).toContain('损坏');
  });

  it('非法版本与越界缓存目录被拒绝', () => {
    const home = makeDir('home');
    expect(isSafeWorkflowVersion('cf-abc123')).toBe(true);
    expect(isSafeWorkflowVersion('../escape')).toBe(false);
    expect(isSafeWorkflowVersion('..')).toBe(false);
    expect(isSafeWorkflowVersion('cf-abc.')).toBe(false);
    expect(isSafeWorkflowVersion('CON')).toBe(false);
    expect(resolveCachedWorkflowDir(home, 'cf-abc123')).toContain(
      path.join('workflows', 'coding_flow', 'cf-abc123')
    );
    expect(resolveCachedWorkflowDir(home, '../escape')).toBeNull();
    expect(resolveCachedWorkflowDir(home, 'C:\\evil')).toBeNull();
  });

  it('无状态时默认加载随仓内置并写入 active.json', () => {
    const home = makeDir('home');
    const result = loadStartupWorkflow({ nbotHome: home });
    expect(result.state.sourceKind).toBe('builtin');
    expect(result.bundle.bundleVersion).toBe(result.state.bundleVersion);
    expect(result.warning).toBeNull();
    expect(
      fs.existsSync(
        path.join(home, 'workflows', 'coding_flow', 'active.json')
      )
    ).toBe(true);
  });

  it('github 缓存启动后降级为 cache，并保留 SHA', () => {
    const home = makeDir('home');
    const source = makeDir('source');
    createWorkflowFixture(source);
    const prepared = prepareCache(source, home);
    writeState(home, {
      sourceKind: 'github',
      bundleVersion: prepared.version,
      sourcePath: prepared.dir,
      upstreamRef: 'main@a5dd882',
      checkedAt: '2026-12-11T10:30:00.000Z',
      lastError: null,
    });

    const result = loadStartupWorkflow({ nbotHome: home });
    expect(result.state.sourceKind).toBe('cache');
    expect(result.state.bundleVersion).toBe(prepared.version);
    expect(result.state.upstreamRef).toBe('main@a5dd882');
    expect(readActiveWorkflowState(home).state?.sourceKind).toBe('cache');
  });

  it('缓存损坏时回退内置并把原因写入 lastError', () => {
    const home = makeDir('home');
    const source = makeDir('source');
    createWorkflowFixture(source);
    const prepared = prepareCache(source, home);
    writeState(home, {
      sourceKind: 'cache',
      bundleVersion: prepared.version,
      sourcePath: prepared.dir,
      upstreamRef: 'main@a5dd882',
      checkedAt: '2026-12-11T10:30:00.000Z',
      lastError: null,
    });

    makeWritableRecursive(prepared.dir);
    fs.rmSync(path.join(prepared.dir, 'AGENTS.md'), { force: true });

    const result = loadStartupWorkflow({ nbotHome: home });
    expect(result.state.sourceKind).toBe('builtin');
    expect(result.warning).toContain('回退');
    expect(readActiveWorkflowState(home).state?.lastError).toContain('回退');
  });

  it('local 状态加载本地源目录，失败回退内置', () => {
    const home = makeDir('home');
    const local = makeDir('local');
    createWorkflowFixture(local);
    writeState(home, {
      sourceKind: 'local',
      bundleVersion: 'cf-local',
      sourcePath: local,
      upstreamRef: null,
      checkedAt: '2026-12-11T10:30:00.000Z',
      lastError: null,
    });
    const ok = loadStartupWorkflow({ nbotHome: home });
    expect(ok.state.sourceKind).toBe('local');
    expect(ok.bundle.sourcePath).toBe(local);

    fs.rmSync(path.join(local, 'AGENTS.md'), { force: true });
    const broken = loadStartupWorkflow({ nbotHome: home });
    expect(broken.state.sourceKind).toBe('builtin');
    expect(broken.warning).toContain('本地工作流源目录不可用');
  });

  it('local 相对路径启动时会解析为绝对路径', () => {
    const home = makeDir('home');
    const relativeDir = path.join('tmp', `nbot-workflow-relative-${Date.now()}`);
    const local = path.resolve(relativeDir);
    fs.mkdirSync(local, { recursive: true });
    createWorkflowFixture(local);
    try {
      writeState(home, {
        sourceKind: 'local',
        bundleVersion: 'cf-local',
        sourcePath: relativeDir,
        upstreamRef: null,
        checkedAt: '2026-12-11T10:30:00.000Z',
        lastError: null,
      });
      const result = loadStartupWorkflow({ nbotHome: home });
      expect(result.state.sourceKind).toBe('local');
      expect(path.isAbsolute(result.bundle.sourcePath)).toBe(true);
      expect(result.bundle.sourcePath.toLowerCase()).toBe(
        local.toLowerCase()
      );
    } finally {
      removeDir(local);
    }
  });

  it('builtin 状态会用当前内置版本纠正旧版本号', () => {
    const home = makeDir('home');
    writeState(home, {
      sourceKind: 'builtin',
      bundleVersion: 'cf-old',
      sourcePath: '/old/path',
      upstreamRef: null,
      checkedAt: '2026-12-11T10:30:00.000Z',
      lastError: null,
    });
    const result = loadStartupWorkflow({ nbotHome: home });
    expect(result.state.sourceKind).toBe('builtin');
    expect(result.state.bundleVersion).not.toBe('cf-old');
    expect(result.bundle.bundleVersion).toBe(result.state.bundleVersion);
  });

  it('makeBuiltinWorkflowState 生成可读状态', () => {
    const home = makeDir('home');
    const builtin = loadStartupWorkflow({ nbotHome: home }).bundle;
    const state = makeBuiltinWorkflowState(
      builtin,
      '2026-12-11T11:00:00.000Z'
    );
    expect(state.sourceKind).toBe('builtin');
    expect(state.bundleVersion).toBe(builtin.bundleVersion);
    expect(state.upstreamRef).toBeNull();
    expect(state.lastError).toBeNull();
  });
});
