import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadOrCreateInstallId,
  resolveInstallIdPath,
} from '../src/installIdentity.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-install-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M1 S10 Worker 安装身份', () => {
  it('首次生成并持久化，第二次读取保持同一 installId', () => {
    const home = makeTempDir();
    const first = loadOrCreateInstallId(home);
    const second = loadOrCreateInstallId(home);
    expect(first).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(second).toBe(first);

    const raw = JSON.parse(
      fs.readFileSync(resolveInstallIdPath(home), 'utf8')
    ) as { installId: string };
    expect(raw.installId).toBe(first);
  });

  it('文件损坏时重新生成而不是崩溃', () => {
    const home = makeTempDir();
    fs.writeFileSync(resolveInstallIdPath(home), '{bad-json', 'utf8');
    const id = loadOrCreateInstallId(home);
    expect(id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(loadOrCreateInstallId(home)).toBe(id);
  });
});
