import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorktree } from '../src/runtime/worktreeManager.js';

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-worktree-'));
  tempDirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'nbot@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'NBot Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('B2-3 S1 Worker worktree 创建', () => {
  it('在独立目录创建 worktree 与 nbot 分支，并记录基线', async () => {
    const repo = makeRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-home-'));
    tempDirs.push(home);
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const result = await createWorktree({
      repoPath: repo,
      sessionId,
      nbotHome: home,
    });
    expect(result.ok).toBe(true);
    expect(result.branch).toBe('nbot/11111111');
    expect(result.path && fs.existsSync(result.path)).toBe(true);
    expect(result.baseRef).toMatch(/^[0-9a-f]{40}$/);
    const branches = execFileSync('git', ['branch', '--list'], {
      cwd: repo,
    }).toString();
    expect(branches).toContain('nbot/11111111');
  });

  it('重复 sessionId 或非 Git 目录明确失败', async () => {
    const repo = makeRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-home-'));
    tempDirs.push(home);
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const first = await createWorktree({
      repoPath: repo,
      sessionId,
      nbotHome: home,
    });
    expect(first.ok).toBe(true);
    const second = await createWorktree({
      repoPath: repo,
      sessionId,
      nbotHome: home,
    });
    expect(second.ok).toBe(false);
    expect(second.error).toContain('已存在');

    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-plain-'));
    tempDirs.push(plain);
    const notGit = await createWorktree({
      repoPath: plain,
      sessionId: '33333333-3333-4333-8333-333333333333',
      nbotHome: home,
    });
    expect(notGit.ok).toBe(false);
  });
});
