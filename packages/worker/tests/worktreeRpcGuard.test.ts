import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkerClient } from '../src/client.js';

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
