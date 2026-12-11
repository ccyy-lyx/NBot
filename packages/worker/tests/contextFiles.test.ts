import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanContextFiles } from '../src/runtime/contextFiles.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nbot-context-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe('B3-8 仓库规则扫描', () => {
  it('列出 AGENTS.md、CLAUDE.md 与规则目录，跳过子目录', async () => {
    const cwd = await makeTempDir();
    await fs.writeFile(path.join(cwd, 'AGENTS.md'), '# rules');
    await fs.writeFile(path.join(cwd, 'CLAUDE.md'), '# claude');
    await fs.mkdir(path.join(cwd, '.cursor', 'rules'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.cursor', 'rules', 'a.mdc'), 'a');
    await fs.mkdir(path.join(cwd, '.agents', 'rules'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.agents', 'rules', 'b.md'), 'b');
    await fs.mkdir(path.join(cwd, '.cursor', 'rules', 'nested'), {
      recursive: true,
    });
    await fs.writeFile(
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
