/**
 * S4 Worker 工作流启动/回滚/检查更新测试：
 * - 启动默认内置；成功后写 active.json；重启加载缓存并标记 cache；
 * - 回滚内置持久化；再次检查可切回 GitHub；缓存损坏回退内置；
 * - 同一时刻只允许一个 GitHub 检查。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerClient } from '../src/client.js';
import {
  createWorkflowFixture,
  listRelativeFiles,
  makeWritableRecursive,
  removeDir,
} from './fixtures/workflowFixture.js';

const COMMIT_SHA = 'a'.repeat(40);
const TREE_SHA = 'b'.repeat(40);

let tempRoot = '';
let previousNbotHome: string | undefined;

function makeDir(name: string): string {
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function createClient(): WorkerClient {
  return new WorkerClient({
    hubWsUrl: 'ws://127.0.0.1:1',
    workerToken: 'workflow-state-test-token',
    nodeKey: 'workflow-state-test-worker',
    authorizedDirs: [tempRoot],
  });
}

function readFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const rel of listRelativeFiles(root)) {
    files.set(rel, fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8'));
  }
  return files;
}

function treeEntries(files: Map<string, string>): unknown[] {
  return [...files.entries()].map(([rel, content]) => ({
    path: rel,
    type: 'blob',
    mode: '100644',
    size: Buffer.byteLength(content),
  }));
}

function fakeGithubFetch(
  files: Map<string, string>,
  gate?: Promise<void>
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/commits/main')) {
      if (gate) await gate;
      return new Response(
        JSON.stringify({
          sha: COMMIT_SHA,
          commit: { tree: { sha: TREE_SHA } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.includes('/git/trees/')) {
      return new Response(
        JSON.stringify({ truncated: false, tree: treeEntries(files) }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.startsWith('https://raw.githubusercontent.com/')) {
      const decoded = decodeURIComponent(url);
      const prefix = `https://raw.githubusercontent.com/ccyy-lyx/coding_flow/${COMMIT_SHA}/`;
      const rel = decoded.slice(prefix.length);
      const content = files.get(rel);
      if (content === undefined) {
        return new Response('missing', { status: 404 });
      }
      return new Response(content, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

function activeStatePath(): string {
  return path.join(
    process.env.NBOT_HOME as string,
    'workflows',
    'coding_flow',
    'active.json'
  );
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-client-workflow-'));
  previousNbotHome = process.env.NBOT_HOME;
  process.env.NBOT_HOME = path.join(tempRoot, 'home');
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (previousNbotHome === undefined) {
    delete process.env.NBOT_HOME;
  } else {
    process.env.NBOT_HOME = previousNbotHome;
  }
  removeDir(tempRoot);
});

describe('S4 Worker 工作流启动/回滚/检查', () => {
  it('上游漏传技能引用的资源时内存、重启和缓存保持上一个可用版本，补齐资源后切换', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFiles(source);
    vi.stubGlobal('fetch', fakeGithubFetch(files));
    const client = createClient();
    const { state } = await client.checkGithubWorkflow();
    const resource = '.agents/skills/wf-execute/resources/后端开发执行规范.md';
    files.set('.agents/skills/wf-execute/SKILL.md', '[后端](resources/后端开发执行规范.md)');
    await expect(client.checkGithubWorkflow()).rejects.toThrow(resource);
    expect(client.getBundle().bundleVersion).toBe(state.bundleVersion);
    expect(client.getWorkflowState().lastError).toContain(resource);
    expect(JSON.parse(fs.readFileSync(activeStatePath(), 'utf8'))).toMatchObject({
      sourcePath: state.sourcePath, bundleVersion: state.bundleVersion, sourceKind: 'github',
    });
    const restarted = createClient();
    expect(restarted.getBundle().bundleVersion).toBe(state.bundleVersion);
    expect(restarted.getWorkflowState().sourceKind).toBe('cache');
    files.set(resource, '# 后端开发执行规范\n');
    const updated = await restarted.checkGithubWorkflow();
    expect(updated.state.bundleVersion).not.toBe(state.bundleVersion);
    expect(updated.state.lastError).toBeNull();
    expect(fs.readFileSync(path.join(updated.state.sourcePath, resource), 'utf8')).toBe(files.get(resource));
  });

  it('无状态时启动加载随仓内置并写 active.json', () => {
    const client = createClient();
    expect(client.getWorkflowState().sourceKind).toBe('builtin');
    expect(client.getWorkflowState().bundleVersion).toBe(
      client.getBundle().bundleVersion
    );
    expect(fs.existsSync(activeStatePath())).toBe(true);
  });

  it('检查成功后写 GitHub 状态，重启加载缓存并标记 cache', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFiles(source);
    vi.stubGlobal('fetch', fakeGithubFetch(files));

    const client = createClient();
    const result = await client.checkGithubWorkflow();
    expect(result.state.sourceKind).toBe('github');
    expect(result.state.upstreamRef).toBe(`main@${COMMIT_SHA.slice(0, 7)}`);
    expect(result.skills).toHaveLength(10);
    expect(result.state.bundleVersion).toBe(client.getBundle().bundleVersion);
    const cacheDir = path.join(
      process.env.NBOT_HOME as string,
      'workflows',
      'coding_flow',
      result.state.bundleVersion
    );
    expect(fs.existsSync(cacheDir)).toBe(true);
    const cacheRoot = path.join(
      process.env.NBOT_HOME as string,
      'workflows',
      'coding_flow'
    );
    expect(
      fs
        .readdirSync(cacheRoot)
        .some((name) => name.startsWith('.github-'))
    ).toBe(false);

    const restarted = createClient();
    expect(restarted.getWorkflowState().sourceKind).toBe('cache');
    expect(restarted.getWorkflowState().upstreamRef).toBe(
      `main@${COMMIT_SHA.slice(0, 7)}`
    );
    expect(restarted.getBundle().bundleVersion).toBe(
      result.state.bundleVersion
    );
    expect(fs.existsSync(cacheDir)).toBe(true);
  });

  it('回滚内置后缓存保留，重启仍内置，再次检查可切回 GitHub', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFiles(source);
    vi.stubGlobal('fetch', fakeGithubFetch(files));

    const client = createClient();
    const checked = await client.checkGithubWorkflow();
    const cacheDir = path.join(
      process.env.NBOT_HOME as string,
      'workflows',
      'coding_flow',
      checked.state.bundleVersion
    );
    client.useBuiltinWorkflow();
    expect(client.getWorkflowState().sourceKind).toBe('builtin');
    expect(fs.existsSync(cacheDir)).toBe(true);

    const afterRollback = createClient();
    expect(afterRollback.getWorkflowState().sourceKind).toBe('builtin');

    const checkedAgain = await afterRollback.checkGithubWorkflow();
    expect(checkedAgain.state.sourceKind).toBe('github');
    const restarted = createClient();
    expect(restarted.getWorkflowState().sourceKind).toBe('cache');
  });

  it('缓存损坏时启动回退内置并把原因写入 lastError', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFiles(source);
    vi.stubGlobal('fetch', fakeGithubFetch(files));

    const client = createClient();
    const result = await client.checkGithubWorkflow();
    const cacheDir = path.join(
      process.env.NBOT_HOME as string,
      'workflows',
      'coding_flow',
      result.state.bundleVersion
    );
    makeWritableRecursive(cacheDir);
    fs.rmSync(path.join(cacheDir, 'AGENTS.md'), { force: true });

    const restarted = createClient();
    expect(restarted.getWorkflowState().sourceKind).toBe('builtin');
    expect(restarted.getWorkflowState().lastError).toContain('回退');
  });

  it('状态文件不可写时检查失败且不切换 bundle', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFiles(source);
    vi.stubGlobal('fetch', fakeGithubFetch(files));

    const client = createClient();
    const before = client.getBundle().bundleVersion;
    const statePath = activeStatePath();
    const stateBefore = fs.readFileSync(statePath, 'utf8');
    const originalRename = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === statePath && !path.basename(String(from)).startsWith('.active-backup-')) {
        throw new Error('模拟活动状态文件写入失败');
      }
      originalRename(from, to);
    });
    try {
      await expect(client.checkGithubWorkflow()).rejects.toThrow('状态写入失败');
    } finally {
      rename.mockRestore();
    }
    expect(client.getWorkflowState().sourceKind).toBe('builtin');
    expect(client.getBundle().bundleVersion).toBe(before);
    expect(fs.readFileSync(statePath, 'utf8')).toBe(stateBefore);
  });


  it('rejects an active-state directory and retains the current bundle', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFiles(source);
    vi.stubGlobal('fetch', fakeGithubFetch(files));

    const statePath = activeStatePath();
    fs.mkdirSync(statePath, { recursive: true });
    const client = createClient();
    expect(client.getWorkflowState().sourceKind).toBe('builtin');
    const before = client.getBundle().bundleVersion;
    await expect(client.checkGithubWorkflow()).rejects.toThrow();
    expect(client.getWorkflowState().sourceKind).toBe('builtin');
    expect(client.getBundle().bundleVersion).toBe(before);
    expect(fs.lstatSync(statePath).isDirectory()).toBe(true);
  });

  it('检查进行中回滚会被拒绝', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFiles(source);
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    vi.stubGlobal('fetch', fakeGithubFetch(files, gate));

    const client = createClient();
    const first = client.checkGithubWorkflow();
    expect(() => client.useBuiltinWorkflow()).toThrow('正在检查工作流更新');
    releaseGate();
    const result = await first;
    expect(result.state.sourceKind).toBe('github');
  });

  it('同一时刻只允许一个 GitHub 检查', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFiles(source);
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    vi.stubGlobal('fetch', fakeGithubFetch(files, gate));

    const client = createClient();
    const first = client.checkGithubWorkflow();
    await expect(client.checkGithubWorkflow()).rejects.toThrow(
      '正在检查工作流更新'
    );
    releaseGate();
    const result = await first;
    expect(result.state.sourceKind).toBe('github');
  });
});
