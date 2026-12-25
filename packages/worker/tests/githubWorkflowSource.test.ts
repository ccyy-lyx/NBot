/**
 * S1 GitHub 拉取模块测试：
 * - 成功拉取受管文件并生成可校验缓存；
 * - 忽略非受管内容，未知 .agents 技能只作资源同步；
 * - 403/404/超时/网络/缺核心文件/树截断/符号链接/子模块/路径穿越/大小超限均给稳定错误；
 * - LF / CRLF / BOM 同内容生成同一版本。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fetchGithubWorkflowSnapshot,
  GithubWorkflowError,
  type FetchLike,
} from '../src/runtime/githubWorkflowSource.js';
import { WorkflowBundleMount } from '../src/runtime/workflowBundle.js';
import { validateAndLoadWorkflowBundle } from '../src/workflowEngine.js';
import {
  createWorkflowFixture,
  listRelativeFiles,
  removeDir,
} from './fixtures/workflowFixture.js';

const COMMIT_SHA = 'a'.repeat(40);
const TREE_SHA = 'b'.repeat(40);

let tempRoot = '';
let seq = 0;

function makeDir(name: string): string {
  const dir = path.join(tempRoot, `${name}-${seq++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readFixtureFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const rel of listRelativeFiles(root)) {
    files.set(rel, fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8'));
  }
  return files;
}

function treeFromFiles(files: Map<string, string>): unknown[] {
  return [...files.entries()].map(([rel, content]) => ({
    path: rel,
    type: 'blob',
    mode: '100644',
    size: Buffer.byteLength(content),
  }));
}

interface FetchOverrides {
  commitStatus?: number;
  treeStatus?: number;
  rawStatus?: number | ((rel: string) => number);
  treeTruncated?: boolean;
  commitPayload?: unknown;
  treeEntries?: unknown[];
  rawError?: Error;
}

function makeFetch(
  files: Map<string, string>,
  overrides: FetchOverrides = {}
): FetchLike {
  return async (input) => {
    const url = String(input);
    if (url.endsWith('/commits/main')) {
      if (overrides.commitStatus) {
        return new Response('error', { status: overrides.commitStatus });
      }
      return new Response(
        JSON.stringify(
          overrides.commitPayload ?? {
            sha: COMMIT_SHA,
            commit: { tree: { sha: TREE_SHA } },
          }
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.includes('/git/trees/')) {
      if (overrides.treeStatus) {
        return new Response('error', { status: overrides.treeStatus });
      }
      return new Response(
        JSON.stringify({
          truncated: overrides.treeTruncated === true,
          tree: overrides.treeEntries ?? treeFromFiles(files),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.startsWith('https://raw.githubusercontent.com/')) {
      if (overrides.rawError) throw overrides.rawError;
      const decoded = decodeURIComponent(url);
      const prefix = `https://raw.githubusercontent.com/ccyy-lyx/coding_flow/${COMMIT_SHA}/`;
      const rel = decoded.slice(prefix.length);
      const status =
        typeof overrides.rawStatus === 'function'
          ? overrides.rawStatus(rel)
          : overrides.rawStatus;
      if (status) return new Response('error', { status });
      const content = files.get(rel);
      if (content === undefined) return new Response('missing', { status: 404 });
      return new Response(content, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

function expectGithubError(
  promise: Promise<unknown>,
  code: string
): Promise<void> {
  return promise.then(
    () => {
      throw new Error(`expected ${code}, but promise resolved`);
    },
    (err: unknown) => {
      expect(err).toBeInstanceOf(GithubWorkflowError);
      expect((err as GithubWorkflowError).code).toBe(code);
      expect((err as GithubWorkflowError).message.length).toBeGreaterThan(0);
    }
  );
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-github-workflow-'));
});

afterEach(() => {
  removeDir(tempRoot);
});

describe('S1 GitHub 工作流拉取', () => {
  it('成功拉取受管文件并生成可校验缓存，未知技能只作资源', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source, {
      extraFiles: {
        '.agents/skills/new-skill/SKILL.md': '# 新技能（上游未知）\n',
      },
    });
    const files = readFixtureFiles(source);
    const snapshot = await fetchGithubWorkflowSnapshot({
      fetchImpl: makeFetch(files),
      timeoutMs: 5000,
      now: () => 0,
    });

    expect(snapshot.commitSha).toBe(COMMIT_SHA);
    expect(snapshot.files.map((file) => file.path).sort()).toEqual(
      [...files.keys()].sort()
    );
    expect(snapshot.totalBytes).toBeGreaterThan(0);

    const downloadDir = makeDir('download');
    for (const file of snapshot.files) {
      const full = path.join(downloadDir, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, file.content);
    }
    const home = makeDir('home');
    const prepared = new WorkflowBundleMount({ nbotHome: home }).prepare(
      downloadDir
    );
    expect(prepared.version).toMatch(/^cf-/);
    expect(prepared.skills).toHaveLength(10);
    expect(
      fs.existsSync(
        path.join(
          prepared.dir,
          '.agents',
          'skills',
          'new-skill',
          'SKILL.md'
        )
      )
    ).toBe(true);
    expect(validateAndLoadWorkflowBundle(prepared.dir).ok).toBe(true);
  });

  it('完整下载后仍按技能内联引用校验资源，缺项不能返回可用快照', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    files.set('.agents/skills/wf-fix/SKILL.md', '读取 `resources/修护记录单模板.md`');
    await expect(fetchGithubWorkflowSnapshot({ fetchImpl: makeFetch(files) }))
      .rejects.toThrow('.agents/skills/wf-fix/resources/修护记录单模板.md');
  });

  it('忽略根 README/LICENSE/examples/tests，只同步 AGENTS.md 与 .agents', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    const entries = [
      ...treeFromFiles(files),
      { path: 'README.md', type: 'blob', mode: '100644', size: 10 },
      { path: 'LICENSE', type: 'blob', mode: '100644', size: 10 },
      { path: '.gitignore', type: 'blob', mode: '100644', size: 10 },
      { path: 'examples/demo.md', type: 'blob', mode: '100644', size: 10 },
      { path: 'tests/demo.test.ts', type: 'blob', mode: '100644', size: 10 },
    ];
    const snapshot = await fetchGithubWorkflowSnapshot({
      fetchImpl: makeFetch(files, { treeEntries: entries }),
      timeoutMs: 5000,
      now: () => 0,
    });
    expect(snapshot.files.map((file) => file.path)).not.toContain('README.md');
    expect(snapshot.files.map((file) => file.path)).not.toContain(
      'examples/demo.md'
    );
    expect(snapshot.files.map((file) => file.path)).toContain(
      '.agents/skills/README.md'
    );
  });

  it('403/429/404/网络/超时给稳定错误码与中文原因', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, { commitStatus: 403 }),
      }),
      'GITHUB_WORKFLOW_RATE_LIMITED'
    );
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, { treeStatus: 429 }),
      }),
      'GITHUB_WORKFLOW_RATE_LIMITED'
    );
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, { commitStatus: 404 }),
      }),
      'GITHUB_WORKFLOW_NOT_FOUND'
    );
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: async () => {
          throw new Error('boom');
        },
      }),
      'GITHUB_WORKFLOW_NETWORK'
    );
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: async () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          throw error;
        },
      }),
      'GITHUB_WORKFLOW_TIMEOUT'
    );
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, { rawStatus: 403 }),
      }),
      'GITHUB_WORKFLOW_RATE_LIMITED'
    );
  });

  it('缺核心文件、树截断、坏包、符号链接、子模块与路径穿越均被拒绝', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    const entries = treeFromFiles(files);

    const missingCore = entries.filter(
      (entry) =>
        (entry as { path: string }).path !==
        '.agents/skills/wf-plan/SKILL.md'
    );
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, { treeEntries: missingCore }),
      }),
      'GITHUB_WORKFLOW_MISSING_CORE'
    );

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, { treeTruncated: true }),
      }),
      'GITHUB_WORKFLOW_TREE_TRUNCATED'
    );

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, { commitPayload: {} }),
      }),
      'GITHUB_WORKFLOW_BAD_PACKAGE'
    );

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, {
          treeEntries: [
            ...entries,
            { path: '.agents/link', type: 'blob', mode: '120000', size: 1 },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_SYMLINK'
    );

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, {
          treeEntries: [
            ...entries,
            { path: '.agents/sub', type: 'commit', mode: '160000' },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_SUBMODULE'
    );

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, {
          treeEntries: [
            ...entries,
            {
              path: '.agents/../evil.md',
              type: 'blob',
              mode: '100644',
              size: 1,
            },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_UNSAFE_PATH'
    );
  });

  it('总大小 5MB 与单文件 1MB 上限生效', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    const entries = treeFromFiles(files);

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, {
          treeEntries: [
            ...entries,
            {
              path: '.agents/huge.md',
              type: 'blob',
              mode: '100644',
              size: 6 * 1024 * 1024,
            },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_TOO_LARGE'
    );

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, {
          treeEntries: [
            ...entries,
            {
              path: '.agents/big.md',
              type: 'blob',
              mode: '100644',
              size: 2 * 1024 * 1024,
            },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_FILE_TOO_LARGE'
    );
  });

  it('Windows 非法字符与大小写重复路径被拒绝', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    const entries = treeFromFiles(files);

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, {
          treeEntries: [
            ...entries,
            {
              path: '.agents/foo:bar.md',
              type: 'blob',
              mode: '100644',
              size: 10,
            },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_UNSAFE_PATH'
    );

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, {
          treeEntries: [
            ...entries,
            {
              path: '.agents/Rules/../foo.md',
              type: 'blob',
              mode: '100644',
              size: 10,
            },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_UNSAFE_PATH'
    );

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, {
          treeEntries: [
            ...entries,
            {
              path: '.agents/SKILLS/README.md',
              type: 'blob',
              mode: '100644',
              size: 10,
            },
            {
              path: '.agents/skills/readme.md',
              type: 'blob',
              mode: '100644',
              size: 10,
            },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_BAD_PACKAGE'
    );
  });

  it('Content-Length 与实际流式字节都受单文件 1MB 上限约束', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    const entries = treeFromFiles(files);

    // 元数据 size 很小，但实际响应体 2MB：必须在流式读取时拒绝
    const bigContent = 'x'.repeat(2 * 1024 * 1024);
    const bigFiles = new Map(files);
    bigFiles.set('.agents/big.md', bigContent);
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(bigFiles, {
          treeEntries: [
            ...entries,
            {
              path: '.agents/big.md',
              type: 'blob',
              mode: '100644',
              size: 10,
            },
          ],
        }),
      }),
      'GITHUB_WORKFLOW_FILE_TOO_LARGE'
    );

    // Content-Length 直接声明超过 1MB：不读 body 就拒绝
    const contentLengthFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith('/commits/main')) {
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
          JSON.stringify({
            truncated: false,
            tree: [
              ...entries,
              {
                path: '.agents/declared.md',
                type: 'blob',
                mode: '100644',
                size: 10,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('x', {
        status: 200,
        headers: { 'content-length': String(2 * 1024 * 1024) },
      });
    };
    await expectGithubError(
      fetchGithubWorkflowSnapshot({ fetchImpl: contentLengthFetch }),
      'GITHUB_WORKFLOW_FILE_TOO_LARGE'
    );
  });

  it('响应头到达后 body 变慢也受 15 秒总超时约束', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    const entries = treeFromFiles(files);

    const slowBodyFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/commits/main')) {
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
          JSON.stringify({ truncated: false, tree: entries }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          });
        },
      });
      return new Response(stream, { status: 200 });
    };

    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: slowBodyFetch,
        timeoutMs: 50,
      }),
      'GITHUB_WORKFLOW_TIMEOUT'
    );
  });

  it('受管文件数量超过 500 时拒绝', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    const entries = treeFromFiles(files);
    const extras = Array.from({ length: 500 }, (_, index) => ({
      path: `.agents/dummy-${index}.md`,
      type: 'blob',
      mode: '100644',
      size: 0,
    }));
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(files, { treeEntries: [...entries, ...extras] }),
      }),
      'GITHUB_WORKFLOW_TOO_MANY_FILES'
    );
  });

  it('总大小 5MB 按实际流式累计字节生效', async () => {
    const source = makeDir('source');
    createWorkflowFixture(source);
    const files = readFixtureFiles(source);
    const entries = treeFromFiles(files);
    const bigFiles = new Map(files);
    const bigEntries = [...entries];
    for (let index = 0; index < 3; index += 1) {
      const rel = `.agents/total-${index}.md`;
      bigFiles.set(rel, 'x'.repeat(2 * 1024 * 1024));
      bigEntries.push({
        path: rel,
        type: 'blob',
        mode: '100644',
        size: 10,
      });
    }
    await expectGithubError(
      fetchGithubWorkflowSnapshot({
        fetchImpl: makeFetch(bigFiles, { treeEntries: bigEntries }),
        maxBytes: 5 * 1024 * 1024,
        maxFileBytes: 3 * 1024 * 1024,
      }),
      'GITHUB_WORKFLOW_TOO_LARGE'
    );
  });

  it('同内容 LF / CRLF / BOM 生成同一缓存版本', async () => {
    const lfSource = makeDir('lf');
    const crlfSource = makeDir('crlf');
    createWorkflowFixture(lfSource, { newline: '\n' });
    createWorkflowFixture(crlfSource, { newline: '\r\n', bom: true });
    const lfFiles = readFixtureFiles(lfSource);
    const crlfFiles = readFixtureFiles(crlfSource);

    const lfSnapshot = await fetchGithubWorkflowSnapshot({
      fetchImpl: makeFetch(lfFiles),
      timeoutMs: 5000,
      now: () => 0,
    });
    const crlfSnapshot = await fetchGithubWorkflowSnapshot({
      fetchImpl: makeFetch(crlfFiles),
      timeoutMs: 5000,
      now: () => 0,
    });

    const prepare = (snapshot: typeof lfSnapshot, name: string): string => {
      const downloadDir = makeDir(`${name}-download`);
      for (const file of snapshot.files) {
        const full = path.join(downloadDir, ...file.path.split('/'));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, file.content);
      }
      return new WorkflowBundleMount({ nbotHome: makeDir(`${name}-home`) })
        .prepare(downloadDir)
        .version;
    };

    expect(prepare(crlfSnapshot, 'crlf')).toBe(prepare(lfSnapshot, 'lf'));
  });
});
