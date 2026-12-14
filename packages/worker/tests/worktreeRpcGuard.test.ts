import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerClient } from '../src/client.js';
import type { AgentRuntime } from '../src/runtime/types.js';

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-wt-guard-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('R2 Worker worktree RPC 路径守卫', () => {
  it('仓库根不在授权白名单内被拒绝', () => {
    const home = makeHome();
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const client = new WorkerClient({
      hubWsUrl: 'ws://127.0.0.1:1',
      workerToken: 'token',
      nodeKey: 'test',
      nbotHome: path.join(home, 'home'),
      authorizedDirs: [repo],
    });
    const guard = client as unknown as {
      assertAuthorizedWorktreeRepo(repoPath: string): void;
    };
    expect(() => guard.assertAuthorizedWorktreeRepo(repo)).not.toThrow();
    expect(() =>
      guard.assertAuthorizedWorktreeRepo(path.join(home, 'outside'))
    ).toThrow(/授权/);
  });

  it('worktree 必须位于本机 worktrees 根、已授权且与会话标识一致', () => {
    const home = makeHome();
    const nbotHome = path.join(home, 'home');
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const valid = path.join(nbotHome, 'worktrees', 'repo', sessionId);
    fs.mkdirSync(valid, { recursive: true });
    const client = new WorkerClient({
      hubWsUrl: 'ws://127.0.0.1:1',
      workerToken: 'token',
      nodeKey: 'test',
      nbotHome,
      authorizedDirs: [valid],
    });
    const guard = client as unknown as {
      assertAuthorizedWorktreePath(
        worktreePath: string,
        sessionId: string
      ): void;
    };
    expect(() =>
      guard.assertAuthorizedWorktreePath(valid, sessionId)
    ).not.toThrow();
    expect(() =>
      guard.assertAuthorizedWorktreePath(
        path.join(home, 'outside', sessionId),
        sessionId
      )
    ).toThrow(/隔离目录根/);
    expect(() =>
      guard.assertAuthorizedWorktreePath(valid, 'ffffffff-0000-0000-0000-000000000000')
    ).toThrow(/不匹配/);
  });

  it('R6 删除进行中的隔离目录拒绝派活与恢复', async () => {
    const home = makeHome();
    const nbotHome = path.join(home, 'home');
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const valid = path.join(nbotHome, 'worktrees', 'repo', sessionId);
    fs.mkdirSync(valid, { recursive: true });
    const client = new WorkerClient({
      hubWsUrl: 'ws://127.0.0.1:1',
      workerToken: 'token',
      nodeKey: 'test',
      nbotHome,
      authorizedDirs: [valid],
    });
    const sent: Array<Record<string, unknown>> = [];
    client.sendRaw = (msg) => {
      sent.push(msg as Record<string, unknown>);
      return true;
    };
    const internals = client as unknown as {
      removingWorktrees: Set<string>;
      normalizeWorktreePath(value: string): string;
      acceptRunTurn(sessionId: string, payload: Record<string, unknown>): Promise<void>;
      resumeSessionForRecovery(
        params: Record<string, unknown>
      ): Promise<{ status: string; reason?: string }>;
    };
    internals.removingWorktrees.add(internals.normalizeWorktreePath(valid));
    await internals.acceptRunTurn(sessionId, {
      sessionId,
      agentId: 'codex',
      cwd: valid,
      prompt: '不应执行',
      clientMsgId: 'r6-removing',
    });
    expect(
      sent.some((item) => item.type === 'code.queue_ack')
    ).toBe(true);
    expect(
      sent.some(
        (item) =>
          item.type === 'code.stream' &&
          JSON.stringify(item.payload).includes('WORKTREE_REMOVING')
      )
    ).toBe(true);
    const recovered = await internals.resumeSessionForRecovery({
      agentId: 'codex',
      externalRef: 'ext-1',
      sessionId,
      cwd: valid,
    });
    expect(recovered.status).toBe('failed');
    expect(recovered.reason).toContain('正在清理');
  });

  it('R7 恢复在账号查询后复核清理标记且不启动会话', async () => {
    const home = makeHome();
    const nbotHome = path.join(home, 'home');
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const valid = path.join(nbotHome, 'worktrees', 'repo', sessionId);
    fs.mkdirSync(valid, { recursive: true });
    let releaseFingerprint: () => void = () => undefined;
    let fingerprintStarted: () => void = () => undefined;
    const fingerprintGate = new Promise<void>((resolve) => {
      releaseFingerprint = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fingerprintStarted = resolve;
    });
    const runtime = {
      id: 'codex',
      runtimeKind: 'acp',
      implementation: 'test-acp',
      detect: async () => ({ ready: true }),
      openSession: async () => {
        throw new Error('不应打开新会话');
      },
      resumeSession: async () => {
        throw new Error('不应启动恢复会话');
      },
      listCapabilities: async () => ({ models: [] }),
      getAccountFingerprint: async () => {
        fingerprintStarted();
        await fingerprintGate;
        return { fingerprint: 'fp-r7' };
      },
    } as unknown as AgentRuntime;
    const client = new WorkerClient({
      hubWsUrl: 'ws://127.0.0.1:1',
      workerToken: 'token',
      nodeKey: 'test',
      nbotHome,
      authorizedDirs: [valid],
      runtimes: [runtime],
    });
    const internals = client as unknown as {
      removingWorktrees: Set<string>;
      normalizeWorktreePath(value: string): string;
      sessionManager: { ensure: (...args: unknown[]) => Promise<unknown> };
      resumeSessionForRecovery(
        params: Record<string, unknown>
      ): Promise<{ status: string; reason?: string }>;
    };
    const ensureSpy = vi.spyOn(internals.sessionManager, 'ensure');
    const recovery = internals.resumeSessionForRecovery({
      agentId: 'codex',
      runtimeKind: 'acp',
      externalRef: 'ext-r7',
      sessionId,
      cwd: valid,
      forceAccount: true,
    });
    await started;
    internals.removingWorktrees.add(internals.normalizeWorktreePath(valid));
    releaseFingerprint();
    const result = await recovery;
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('正在清理');
    expect(ensureSpy).not.toHaveBeenCalled();
  });

  it('worktree 删除前识别本机活动/排队占用', () => {
    const home = makeHome();
    const nbotHome = path.join(home, 'home');
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const valid = path.join(nbotHome, 'worktrees', 'repo', sessionId);
    fs.mkdirSync(valid, { recursive: true });
    const client = new WorkerClient({
      hubWsUrl: 'ws://127.0.0.1:1',
      workerToken: 'token',
      nodeKey: 'test',
      nbotHome,
      authorizedDirs: [valid],
    });
    const internals = client as unknown as {
      sessionCwds: Map<string, string>;
      activeTurns: Map<string, unknown>;
      isWorktreePathInUse(value: string): boolean;
    };
    internals.sessionCwds.set('s1', valid);
    internals.activeTurns.set('s1', {});
    expect(internals.isWorktreePathInUse(valid)).toBe(true);
    internals.activeTurns.clear();
    expect(internals.isWorktreePathInUse(valid)).toBe(false);
  });
});
