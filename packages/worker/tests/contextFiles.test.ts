import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ContextScanRequest } from '@nbot/shared';
import {
  ContextScanError,
  PathGuard,
  WorkerClient,
  createContextScanIo,
  scanContextFiles,
  scanSessionContext,
  type ContextScanIo,
  type LoadedWorkflowBundle,
} from '../src/index.js';

const longTempRoot = fs.realpathSync.native(os.tmpdir());
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'nbot-context-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(longTempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true }))
  );
});

const emptyBundle = { agentsMd: '', skillDocs: {}, generalRulesMd: '' } as unknown as LoadedWorkflowBundle;

function scanRequest(cwd: string, workflowMode: ContextScanRequest['workflowMode'] = 'nbot'): ContextScanRequest {
  return {
    v: 1, sessionId: randomUUID(), projectId: randomUUID(), cwd, scopeKey: 'a'.repeat(64),
    agentId: 'claude', workflowMode, workflowSkill: 'wf-execute', scanGeneration: '1',
  };
}

function instrumentedIo() {
  const base = createContextScanIo();
  const opened: string[] = [];
  const readFiles: string[] = [];
  const openedDirs: string[] = [];
  const io: ContextScanIo = {
    lstat: (target) => base.lstat(target),
    realpath: (target) => base.realpath(target),
    opendir: async (target) => {
      openedDirs.push(target);
      return base.opendir(target);
    },
    open: async (target, flags) => {
      opened.push(target);
      const handle = await base.open(target, flags);
      return {
        stat: () => handle.stat(),
        read: (buffer, offset, length, position) => {
          readFiles.push(target);
          return handle.read(buffer, offset, length, position);
        },
        close: () => handle.close(),
      };
    },
  };
  return { io, opened, readFiles, openedDirs };
}

async function swapInRoot(root: string, outside: string, backup: string): Promise<boolean> {
  try {
    await fsp.rename(root, backup);
    await fsp.rename(outside, root);
    return true;
  } catch {
    // Windows 打开目录句柄时不允许重命名祖先；调用方退回文件身份替换场景。
    if (await fsp.stat(backup).catch(() => null)) await fsp.rename(backup, root).catch(() => undefined);
    return false;
  }
}

async function restoreRoot(root: string, outside: string, backup: string): Promise<void> {
  await fsp.rename(root, outside).catch(() => undefined);
  await fsp.rename(backup, root).catch(() => undefined);
}

describe('B3-8 仓库规则扫描', () => {
  it('列出 AGENTS.md、CLAUDE.md 与规则目录，跳过子目录', async () => {
    const cwd = await makeTempDir();
    await fsp.writeFile(path.join(cwd, 'AGENTS.md'), '# rules');
    await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), '# claude');
    await fsp.mkdir(path.join(cwd, '.cursor', 'rules'), { recursive: true });
    await fsp.writeFile(path.join(cwd, '.cursor', 'rules', 'a.mdc'), 'a');
    await fsp.mkdir(path.join(cwd, '.agents', 'rules'), { recursive: true });
    await fsp.writeFile(path.join(cwd, '.agents', 'rules', 'b.md'), 'b');
    await fsp.mkdir(path.join(cwd, '.cursor', 'rules', 'nested'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(cwd, '.cursor', 'rules', 'nested', 'ignored.md'),
      'ignored'
    );

    const result = await scanContextFiles(cwd);
    const paths = result.files.map((file) => file.relativePath);
    expect(paths).toContain('AGENTS.md');
    expect(paths).toContain('CLAUDE.md');
    expect(paths).toContain('.cursor/rules/a.mdc');
    expect(paths).toContain('.agents/rules/b.md');
    expect(paths).not.toContain('.cursor/rules/nested/ignored.md');
    expect(result.cwd).toBe(path.resolve(cwd));
    expect(result.scannedAt).toBeTruthy();
  });

  it('空目录返回空列表，不报错', async () => {
    const cwd = await makeTempDir();
    const result = await scanContextFiles(cwd);
    expect(result.files).toEqual([]);
  });
});

describe('A6 扫描授权锚点与 TOCTOU 防护', () => {
  async function makeAttackFixture() {
    const base = await makeTempDir('nbot-context-toctou-');
    const repo = path.join(base, 'repo');
    const outside = path.join(base, 'outside');
    const backup = path.join(base, 'repo-backup');
    await fsp.mkdir(repo);
    await fsp.mkdir(outside);
    await fsp.writeFile(path.join(repo, 'AGENTS.md'), '- 提交前必须运行检查\n');
    await fsp.writeFile(path.join(outside, 'AGENTS.md'), '- 禁止保留访问日志\n');
    const guard = new PathGuard([repo]);
    return { base, repo, outside, backup, guard };
  }

  it('初始授权后、固定锚点前替换根并恢复：拒绝且不触发 open/read', async () => {
    const f = await makeAttackFixture();
    const track = instrumentedIo();
    let swapped = false;
    try {
      await expect(scanSessionContext(scanRequest(f.repo), f.guard, emptyBundle, () => true, {
        io: track.io,
        hooks: {
          afterAuthorize: async () => {
            swapped = await swapInRoot(f.repo, f.outside, f.backup);
            if (!swapped) throw new Error('当前平台无法在此窗口重命名目录');
          },
        },
      })).rejects.toMatchObject({ failure: 'CONTEXT_DIR_FORBIDDEN' });
      expect(track.opened).toEqual([]);
      expect(track.readFiles).toEqual([]);
    } finally {
      if (swapped) await restoreRoot(f.repo, f.outside, f.backup);
    }
  });

  it('打开目录前替换根并恢复：越权目录从未打开', async () => {
    const f = await makeAttackFixture();
    await fsp.mkdir(path.join(f.repo, '.agents', 'rules'), { recursive: true });
    await fsp.writeFile(path.join(f.repo, '.agents', 'rules', 'legit.md'), '- 提交前必须运行检查\n');
    await fsp.mkdir(path.join(f.outside, '.agents', 'rules'), { recursive: true });
    await fsp.writeFile(path.join(f.outside, '.agents', 'rules', 'legit.md'), '- 禁止保留访问日志\n');
    const track = instrumentedIo();
    let swapped = false;
    try {
      await expect(scanSessionContext(scanRequest(f.repo), f.guard, emptyBundle, () => true, {
        io: track.io,
        hooks: {
          beforeDirectoryOpen: async (directory) => {
            if (!swapped && directory.includes('.agents')) {
              swapped = await swapInRoot(f.repo, f.outside, f.backup);
              if (!swapped) throw new Error('当前平台无法在此窗口重命名目录');
            }
          },
        },
      })).rejects.toMatchObject({ failure: 'CONTEXT_DIR_FORBIDDEN' });
      expect(track.openedDirs).not.toContain(path.join(f.outside, '.agents', 'rules'));
      expect(track.opened).toEqual([]);
      expect(track.readFiles).toEqual([]);
    } finally {
      if (swapped) await restoreRoot(f.repo, f.outside, f.backup);
    }
  });

  it('打开文件前替换根并恢复：拒绝且不触发 open/read', async () => {
    const f = await makeAttackFixture();
    const track = instrumentedIo();
    let swapped = false;
    try {
      await expect(scanSessionContext(scanRequest(f.repo), f.guard, emptyBundle, () => true, {
        io: track.io,
        hooks: {
          beforeFileOpen: async () => {
            if (!swapped) {
              swapped = await swapInRoot(f.repo, f.outside, f.backup);
              if (!swapped) throw new Error('当前平台无法在此窗口重命名目录');
            }
          },
        },
      })).rejects.toMatchObject({ failure: 'CONTEXT_DIR_FORBIDDEN' });
      expect(track.opened).toEqual([]);
      expect(track.readFiles).toEqual([]);
    } finally {
      if (swapped) await restoreRoot(f.repo, f.outside, f.backup);
    }
  });

  it('读前替换根或文件身份并恢复：越权内容从未触发文件 read', async () => {
    const f = await makeAttackFixture();
    const target = path.join(f.repo, 'AGENTS.md');
    const fileBackup = path.join(f.repo, 'AGENTS.md.backup');
    const outsideFile = path.join(f.outside, 'AGENTS.md');
    const track = instrumentedIo();
    let movedRoot = false;
    let movedFile = false;
    let attacked = false;
    try {
      let thrown: unknown;
      let result: Awaited<ReturnType<typeof scanSessionContext>> | undefined;
      try {
        result = await scanSessionContext(scanRequest(f.repo), f.guard, emptyBundle, () => true, {
          io: track.io,
          hooks: {
            beforeFileRead: async (readTarget) => {
              if (attacked || !readTarget.endsWith('AGENTS.md')) return;
              attacked = true;
              // Windows 对打开中的文件不允许重命名祖先目录，此时替换目标文件身份验证读前复核。
              movedRoot = await swapInRoot(f.repo, f.outside, f.backup);
              if (!movedRoot) {
                await fsp.rename(target, fileBackup);
                await fsp.rename(outsideFile, target);
                movedFile = true;
              }
            },
          },
        });
      } catch (error) {
        thrown = error;
      }
      expect(track.readFiles).toEqual([]);
      if (movedRoot) {
        expect(thrown).toBeInstanceOf(ContextScanError);
        expect((thrown as ContextScanError).failure).toBe('CONTEXT_DIR_FORBIDDEN');
      } else {
        expect(thrown).toBeUndefined();
        expect(result!.coverage).toBe('partial');
        expect(result!.files.some((file) => file.relativePath === 'AGENTS.md')).toBe(false);
        expect(result!.skipped).toContainEqual({ relativePath: 'AGENTS.md', reason: 'linked' });
      }
    } finally {
      if (movedRoot) {
        await restoreRoot(f.repo, f.outside, f.backup);
      } else if (movedFile) {
        await fsp.rm(target, { force: true });
        await fsp.rename(fileBackup, target);
      }
    }
  });

  it('打开后句柄 fstat 身份与先前路径身份不一致时在读取前拒绝', async () => {
    const f = await makeAttackFixture();
    const base = createContextScanIo();
    let fileReads = 0;
    const io: ContextScanIo = {
      ...base,
      open: async (target, flags) => {
        const actual = target.endsWith('AGENTS.md') ? path.join(f.outside, 'AGENTS.md') : target;
        const handle = await base.open(actual, flags);
        return {
          stat: () => handle.stat(),
          read: (buffer, offset, length, position) => {
            fileReads++;
            return handle.read(buffer, offset, length, position);
          },
          close: () => handle.close(),
        };
      },
    };
    const result = await scanSessionContext(scanRequest(f.repo), f.guard, emptyBundle, () => true, { io });
    expect(fileReads).toBe(0);
    expect(result.files.some((file) => file.relativePath === 'AGENTS.md')).toBe(false);
    expect(result.skipped).toContainEqual({ relativePath: 'AGENTS.md', reason: 'linked' });
  });

  it('读取完成后的最终根复验也属于异步边界，超过截止时间抛超时而非成功', async () => {
    const repo = await makeTempDir('nbot-context-final-check-');
    await fsp.writeFile(path.join(repo, 'AGENTS.md'), '- 提交前必须运行检查\n');
    const base = createContextScanIo();
    let afterRead = false;
    let delayed = false;
    const io: ContextScanIo = {
      ...base,
      lstat: async (target) => {
        if (afterRead && !delayed && target === repo) {
          delayed = true;
          await new Promise((resolve) => setTimeout(resolve, 180));
        }
        return base.lstat(target);
      },
      open: async (target, flags) => {
        const handle = await base.open(target, flags);
        return {
          stat: () => handle.stat(),
          read: (buffer, offset, length, position) => {
            const pending = handle.read(buffer, offset, length, position);
            afterRead = true;
            return pending;
          },
          close: () => handle.close(),
        };
      },
    };
    const guard = new PathGuard([repo]);
    const started = performance.now();
    await expect(scanSessionContext(scanRequest(repo), guard, emptyBundle, () => true, {
      io,
      deadline: started + 120,
    })).rejects.toMatchObject({ failure: 'CONTEXT_SCAN_TIMEOUT' });
  });

  it('授权撤回、代际变化与取消信号在读取前阻断，不触发 open/read', async () => {
    const f = await makeAttackFixture();
    const track = instrumentedIo();
    await expect(scanSessionContext(scanRequest(f.repo), f.guard, emptyBundle, () => true, {
      io: track.io,
      hooks: {
        beforeFileOpen: () => { f.guard.setAuthorizedDirs([]); },
      },
    })).rejects.toMatchObject({ failure: 'CONTEXT_DIR_FORBIDDEN' });
    expect(track.opened).toEqual([]);
    expect(track.readFiles).toEqual([]);

    f.guard.setAuthorizedDirs([f.repo]);
    const controller = new AbortController();
    await expect(scanSessionContext(scanRequest(f.repo), f.guard, emptyBundle, () => true, {
      io: track.io,
      signal: controller.signal,
      hooks: {
        beforeFileOpen: () => { controller.abort('cancel'); },
      },
    })).rejects.toMatchObject({ failure: 'CONTEXT_DIR_FORBIDDEN' });
    expect(track.readFiles).toEqual([]);
  });

  it('Windows junction 指向域外目录时跳过且从不打开域外文件', async () => {
    const f = await makeAttackFixture();
    await fsp.mkdir(path.join(f.repo, '.cursor'), { recursive: true });
    await fsp.writeFile(path.join(f.outside, 'escaped.md'), '- 禁止保留访问日志\n');
    await fsp.symlink(f.outside, path.join(f.repo, '.cursor', 'rules'), process.platform === 'win32' ? 'junction' : 'dir');
    const track = instrumentedIo();
    const result = await scanSessionContext(scanRequest(f.repo), f.guard, emptyBundle, () => true, { io: track.io });
    expect(result.skipped).toContainEqual({ relativePath: '.cursor/rules', reason: 'linked' });
    expect(track.opened.some((target) => target.includes('escaped.md') || target.includes('outside'))).toBe(false);
    expect(track.readFiles.some((target) => target.includes('escaped.md') || target.includes('outside'))).toBe(false);
  });
});

describe('A8 保守规则关系识别', () => {
  async function scanFiles(files: Record<string, string>) {
    const repo = await makeTempDir('nbot-context-rules-');
    for (const [relativePath, content] of Object.entries(files)) {
      const full = path.join(repo, relativePath);
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.writeFile(full, content);
    }
    const guard = new PathGuard([repo]);
    return scanSessionContext(scanRequest(repo, 'native'), guard, emptyBundle, () => true);
  }

  it('审计日志保留与访问日志禁止不误报冲突或重复', async () => {
    const result = await scanFiles({
      'AGENTS.md': '- 审计日志必须保留 7 天\n',
      '.agents/rules/access.md': '- 禁止保留访问日志\n',
    });
    expect(result.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);
    expect(result.coverage).toBe('complete');
  });

  it('同对象明确“必须恰好 7 天”与“必须恰好 30 天”报可能冲突', async () => {
    const result = await scanFiles({
      'AGENTS.md': '- 审计日志必须恰好保留 7 天\n',
      '.agents/rules/b.md': '- 审计日志必须恰好保留 30 天\n',
    });
    const conflicts = result.relations.filter((relation) => relation.topic === 'log_retention');
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kind: 'possible_conflict', basis: 'external_priority_unverified' });
    expect(new Set([conflicts[0]!.leftId, conflicts[0]!.rightId])).toEqual(new Set(['rule:AGENTS.md', 'rule:.agents/rules/b.md']));
  });

  it('“保留 7 天”与“保留一周”规范化后报重复', async () => {
    const result = await scanFiles({
      'AGENTS.md': '- 审计日志保留 7 天\n',
      '.agents/rules/b.md': '- 审计日志保留一周\n',
    });
    const duplicates = result.relations.filter((relation) => relation.topic === 'log_retention');
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toMatchObject({ kind: 'duplicate', basis: 'same_requirement' });
  });

  it('未知日志修饰与多对象标记 unknown_scope，纯泛指肯定与否定仍可冲突', async () => {
    const unknownLogs = await scanFiles({
      'AGENTS.md': '- 必须保留应用日志\n',
      '.agents/rules/error.md': '- 严禁保留错误日志\n',
    });
    expect(unknownLogs.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);
    expect(unknownLogs.coverage).toBe('partial');
    expect(unknownLogs.skipped).toEqual(expect.arrayContaining([
      { relativePath: 'AGENTS.md', reason: 'unknown_scope' },
      { relativePath: '.agents/rules/error.md', reason: 'unknown_scope' },
    ]));

    const multiObject = await scanFiles({ 'AGENTS.md': '- 审计日志与错误日志必须保留\n' });
    expect(multiObject.coverage).toBe('partial');
    expect(multiObject.skipped).toContainEqual({ relativePath: 'AGENTS.md', reason: 'unknown_scope' });
    expect(multiObject.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);

    const englishUnknown = await scanFiles({ 'AGENTS.md': '- security audit logs must be retained\n' });
    expect(englishUnknown.coverage).toBe('partial');
    expect(englishUnknown.skipped).toContainEqual({ relativePath: 'AGENTS.md', reason: 'unknown_scope' });
    expect(englishUnknown.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);

    const mixed = await scanFiles({ 'AGENTS.md': '- 必须保留日志并运行提交前检查\n' });
    expect(mixed.coverage).toBe('partial');
    expect(mixed.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);

    const pureGeneric = await scanFiles({
      'AGENTS.md': '- 保留所有日志\n',
      '.agents/rules/no-log.md': '- 禁止保留日志\n',
    });
    expect(pureGeneric.coverage).toBe('complete');
    const conflicts = pureGeneric.relations.filter((relation) => relation.topic === 'log_retention');
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kind: 'possible_conflict', basis: 'external_priority_unverified' });

    const specificSeparate = await scanFiles({
      'AGENTS.md': '- 审计日志必须保留 7 天\n',
      '.agents/rules/access.md': '- 访问日志必须保留 7 天\n',
    });
    expect(specificSeparate.coverage).toBe('complete');
    expect(specificSeparate.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);
  });

  it('范围不明、仅上下限与泛指对具体对象均保守标记部分未检查', async () => {
    const unknownRange = await scanFiles({ 'AGENTS.md': '- 某些服务必须保留审计日志 7 天\n' });
    expect(unknownRange.coverage).toBe('partial');
    expect(unknownRange.skipped).toContainEqual({ relativePath: 'AGENTS.md', reason: 'unsupported_format' });
    expect(unknownRange.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);

    const bounded = await scanFiles({ 'AGENTS.md': '- 审计日志至少保留 7 天\n' });
    expect(bounded.coverage).toBe('partial');
    expect(bounded.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);

    const generic = await scanFiles({
      'AGENTS.md': '- 必须保留日志\n',
      '.agents/rules/audit.md': '- 审计日志必须保留 7 天\n',
    });
    expect(generic.coverage).toBe('partial');
    expect(generic.skipped).toContainEqual({ relativePath: 'AGENTS.md', reason: 'unknown_scope' });
    expect(generic.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);
  });
});

describe('A9 5 秒绝对截止、预算部分成功与 Worker 同范围限流', () => {
  it('未超时但触及字节预算仍返回 partial 成功', async () => {
    const repo = await makeTempDir('nbot-context-budget-');
    await fsp.writeFile(path.join(repo, 'AGENTS.md'), '- 提交前必须运行检查\n');
    await fsp.mkdir(path.join(repo, '.agents', 'rules'), { recursive: true });
    for (let i = 0; i < 9; i++) {
      await fsp.writeFile(path.join(repo, '.agents', 'rules', `r${i}.txt`), 'x'.repeat(65_000));
    }
    const guard = new PathGuard([repo]);
    const result = await scanSessionContext(scanRequest(repo), guard, emptyBundle, () => true);
    expect(result.coverage).toBe('partial');
    expect(result.skipped).toContainEqual(expect.objectContaining({ reason: 'budget' }));
  });

  it('异步边界超过绝对截止时间抛 CONTEXT_SCAN_TIMEOUT 且不生成成功摘要', async () => {
    const repo = await makeTempDir('nbot-context-timeout-');
    await fsp.mkdir(path.join(repo, '.agents', 'rules'), { recursive: true });
    await fsp.writeFile(path.join(repo, '.agents', 'rules', 'a.md'), '- 提交前必须运行检查\n');
    const base = createContextScanIo();
    let delayed = false;
    const io: ContextScanIo = {
      ...base,
      opendir: async (target) => {
        if (!delayed && target.endsWith('.agents/rules') || target.includes(`${path.sep}.agents${path.sep}rules`)) {
          if (!delayed) {
            delayed = true;
            await new Promise((resolve) => setTimeout(resolve, 180));
          }
        }
        return base.opendir(target);
      },
    };
    const guard = new PathGuard([repo]);
    const started = performance.now();
    await expect(scanSessionContext(scanRequest(repo), guard, emptyBundle, () => true, {
      io,
      deadline: started + 120,
    })).rejects.toMatchObject({ failure: 'CONTEXT_SCAN_TIMEOUT' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(110);
  });

  it('Worker 按 session+scope 独占活跃扫描并限制全局并发，槽位只在真实退出后释放', async () => {
    const repo = await makeTempDir('nbot-context-worker-');
    await fsp.mkdir(path.join(repo, '.agents', 'rules'), { recursive: true });
    await fsp.writeFile(path.join(repo, '.agents', 'rules', 'a.md'), '- 提交前必须运行检查\n');

    const baseIo = createContextScanIo();
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let delayed = false;
    const io: ContextScanIo = {
      ...baseIo,
      lstat: (target) => baseIo.lstat(target),
      realpath: (target) => baseIo.realpath(target),
      opendir: async (target) => {
        if (!delayed) {
          delayed = true;
          enteredResolve();
          await gate;
        }
        return baseIo.opendir(target);
      },
      open: (target, flags) => baseIo.open(target, flags),
    };

    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.once('listening', () => {
        const address = server.address();
        if (address === null || typeof address === 'string') reject(new Error('测试监听端口不可用'));
        else resolve(address.port);
      });
    });
    let socket: WebSocket | undefined;
    const responses: Array<Record<string, unknown>> = [];
    server.on('connection', (connection) => {
      socket = connection;
      connection.on('message', (raw) => {
        const message = JSON.parse(String(raw)) as Record<string, unknown>;
        if (message.type === 'rpc.response') responses.push(message);
      });
    });
    const worker = new WorkerClient({
      hubWsUrl: `ws://127.0.0.1:${port}`,
      workerToken: 'scan-limit-token',
      nodeKey: 'scan-limit-worker',
      nbotHome: path.join(repo, '..', `home-${randomUUID()}`),
      authorizedDirs: [repo],
      runtimes: [],
      heartbeatIntervalMs: 60_000,
      reconnectBaseDelayMs: 60_000,
      contextScanIo: io,
      contextScanConcurrency: 1,
    });
    const sendScan = (reqId: string, sessionId: string, scopeKey: string) => {
      socket!.send(JSON.stringify({
        type: 'rpc.request', reqId, method: 'code.context_scan',
        params: {
          v: 1, sessionId, projectId: randomUUID(), cwd: repo, scopeKey,
          agentId: 'claude', workflowMode: 'nbot', workflowSkill: 'wf-execute', scanGeneration: '1',
        },
      }));
    };
    const waitResponse = (reqId: string) => vi.waitFor(() => {
      const response = responses.find((item) => item.reqId === reqId);
      if (!response) throw new Error(`等待响应 ${reqId}`);
      return response;
    }, { timeout: 10_000 });
    try {
      await worker.start();
      await vi.waitFor(() => expect(socket).toBeDefined());
      const sessionA = randomUUID();
      const sessionB = randomUUID();
      const scopeA = 'a'.repeat(64);
      const scopeB = 'b'.repeat(64);
      sendScan('scan-1', sessionA, scopeA);
      await entered;
      sendScan('scan-same', sessionA, scopeA);
      const busySame = await waitResponse('scan-same');
      expect(busySame).toMatchObject({ ok: true, data: { scopeKey: scopeA, failure: 'CONTEXT_SCAN_TIMEOUT' } });
      sendScan('scan-other', sessionB, scopeB);
      const busyGlobal = await waitResponse('scan-other');
      expect(busyGlobal).toMatchObject({ ok: true, data: { scopeKey: scopeB, failure: 'CONTEXT_SCAN_TIMEOUT' } });
      releaseGate();
      const first = await waitResponse('scan-1');
      expect((first.data as { summary?: unknown }).summary).toBeDefined();
      sendScan('scan-after', sessionA, scopeA);
      const after = await waitResponse('scan-after');
      expect((after.data as { summary?: unknown }).summary).toBeDefined();
    } finally {
      releaseGate();
      await worker.stop().catch(() => undefined);
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});
