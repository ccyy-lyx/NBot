import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PathGuard, resolveCanonicalPath } from '../src/pathGuard.js';

const longTempRoot = fs.realpathSync.native(os.tmpdir());
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(longTempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('A6 PathGuard 授权快照、根物理身份与代际', () => {
  it('固定规范根和物理身份，授权清单变化才递增代际，Windows 大小写与 junction 按真实目标判定', async () => {
    const base = await makeTempDir('nbot-pg-snapshot-');
    const repo = path.join(base, 'repo');
    const other = path.join(base, 'other');
    await fsp.mkdir(repo);
    await fsp.mkdir(other);
    await fsp.writeFile(path.join(other, 'secret.txt'), 'outside');
    const guard = new PathGuard([path.join(repo, '.', '')]);
    const first = guard.snapshot();
    expect(first.generation).toBe(1);
    expect(first.roots).toHaveLength(1);
    const root = first.roots[0]!;
    expect(root.canonical).toBe(resolveCanonicalPath(repo));
    expect(root.ino).not.toBeNull();
    expect(root.ino).not.toBe(0n);
    expect(first.isAuthorizedCanonical(path.join(root.canonical, 'AGENTS.md'))).toBe(true);

    guard.setAuthorizedDirs([repo]);
    expect(guard.getAuthorizationGeneration()).toBe(1);
    guard.setAuthorizedDirs([repo, other]);
    expect(guard.getAuthorizationGeneration()).toBe(2);
    guard.setAuthorizedDirs([repo]);
    expect(guard.getAuthorizationGeneration()).toBe(3);

    if (process.platform === 'win32') {
      expect(guard.isPathAuthorized(path.join(repo.toUpperCase(), 'AGENTS.md'))).toBe(true);
    }

    const link = path.join(repo, 'linked');
    await fsp.symlink(other, link, process.platform === 'win32' ? 'junction' : 'dir');
    expect(guard.isPathAuthorized(path.join(link, 'secret.txt'))).toBe(false);
    expect(guard.snapshot().findRoot(resolveCanonicalPath(path.join(link, 'secret.txt')))).toBeUndefined();
  });

  it('授权根被替换后旧守卫拒绝，根物理身份不一致即失效', async () => {
    const base = await makeTempDir('nbot-pg-root-');
    const repo = path.join(base, 'repo');
    const backup = path.join(base, 'repo-backup');
    await fsp.mkdir(repo);
    await fsp.writeFile(path.join(repo, 'AGENTS.md'), 'legit');
    const guard = new PathGuard([repo]);
    expect(guard.isPathAuthorized(path.join(repo, 'AGENTS.md'))).toBe(true);

    await fsp.rename(repo, backup);
    await fsp.mkdir(repo);
    await fsp.writeFile(path.join(repo, 'AGENTS.md'), 'replaced');
    expect(guard.isPathAuthorized(path.join(repo, 'AGENTS.md'))).toBe(false);
    const snapshot = guard.snapshot();
    const current = await fsp.lstat(repo, { bigint: true });
    expect(snapshot.roots[0]!.ino).not.toBe(current.ino);

    await fsp.rm(repo, { recursive: true, force: true });
    await fsp.rename(backup, repo);
    expect(guard.isPathAuthorized(path.join(repo, 'AGENTS.md'))).toBe(true);
  });
});
