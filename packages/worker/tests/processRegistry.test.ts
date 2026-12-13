import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessRegistry } from '../src/runtime/processRegistry.js';

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-proc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('B2-4 S1 进程注册表', () => {
  it('注册/删除并原子写入 processes.json', async () => {
    const home = makeHome();
    const registry = new ProcessRegistry({
      nbotHome: home,
      installId: 'install-1',
      getStartTime: async () => 't1',
      isAlive: () => true,
    });
    await registry.load();
    await registry.register({
      sessionId: 's1',
      runtimeKind: 'acp',
      externalRef: 'ref-1',
      cwd: 'D:/repo',
      pid: 100,
    });
    const entries = await registry.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      sessionId: 's1',
      pid: 100,
      startedAt: 't1',
      installId: 'install-1',
    });
    expect(fs.existsSync(path.join(home, 'processes.json'))).toBe(true);

    await registry.remove('s1');
    expect(await registry.list()).toEqual([]);
  });

  it('只停止同安装且 PID+启动时间匹配的进程', async () => {
    const home = makeHome();
    const stopTree = vi.fn(async () => undefined);
    const registry = new ProcessRegistry({
      nbotHome: home,
      installId: 'install-1',
      getStartTime: async () => 't1',
      isAlive: () => true,
      stopTree,
    });
    await registry.load();
    await registry.register({
      sessionId: 'owned',
      runtimeKind: 'acp',
      externalRef: 'ref-1',
      cwd: 'D:/repo',
      pid: 100,
    });
    // 直接写一条不同安装/不同启动时间的记录
    const file = path.join(home, 'processes.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    parsed.entries.push(
      {
        pid: 200,
        startedAt: 't1',
        installId: 'other-install',
        sessionId: 'other-install',
        runtimeKind: 'acp',
        externalRef: null,
        cwd: 'D:/repo',
        accountFingerprint: null,
        updatedAt: new Date().toISOString(),
      },
      {
        pid: 300,
        startedAt: 'old',
        installId: 'install-1',
        sessionId: 'pid-reused',
        runtimeKind: 'acp',
        externalRef: null,
        cwd: 'D:/repo',
        accountFingerprint: null,
        updatedAt: new Date().toISOString(),
      }
    );
    fs.writeFileSync(file, JSON.stringify(parsed));

    await registry.load();
    const result = await registry.reconcile();
    expect(result.stopped).toEqual(['owned']);
    expect(result.skipped).toEqual(
      expect.arrayContaining(['other-install', 'pid-reused'])
    );
    expect(stopTree).toHaveBeenCalledTimes(1);
    expect(stopTree).toHaveBeenCalledWith(100);
  });

  it('PID 不存在不杀；损坏注册表备份并视为空', async () => {    const home = makeHome();
    const file = path.join(home, 'processes.json');
    fs.writeFileSync(file, '{broken');
    const stopTree = vi.fn(async () => undefined);
    const registry = new ProcessRegistry({
      nbotHome: home,
      installId: 'install-1',
      isAlive: () => false,
      getStartTime: async () => null,
      stopTree,
    });
    await registry.load();
    expect(await registry.list()).toEqual([]);
    expect(
      fs
        .readdirSync(home)
        .some((name) => name.startsWith('processes.json.corrupt-'))
    ).toBe(true);

    await registry.register({
      sessionId: 'dead',
      runtimeKind: 'acp',
      externalRef: null,
      cwd: 'D:/repo',
      pid: 999,
    });
    const result = await registry.reconcile();
    expect(result.stopped).toEqual([]);
    expect(stopTree).not.toHaveBeenCalled();
  });

  it('并发保存串行化，不因临时文件冲突失败', async () => {
    const home = makeHome();
    const registry = new ProcessRegistry({
      nbotHome: home,
      installId: 'install-1',
      getStartTime: async () => 't1',
      isAlive: () => false,
    });
    await registry.load();
    await expect(
      Promise.all([
        registry.register({
          sessionId: 'a',
          runtimeKind: 'acp',
          externalRef: null,
          cwd: 'D:/repo',
          pid: 1,
        }),
        registry.register({
          sessionId: 'b',
          runtimeKind: 'acp',
          externalRef: null,
          cwd: 'D:/repo',
          pid: 2,
        }),
      ])
    ).resolves.toHaveLength(2);
    await registry.remove('a');
    const parsed = JSON.parse(
      fs.readFileSync(path.join(home, 'processes.json'), 'utf8')
    ) as { entries: Array<{ sessionId: string }> };
    expect(parsed.entries.map((entry) => entry.sessionId)).toEqual(['b']);
  });

  it('另一个仍存活的 Worker 持有的会话不被误杀', async () => {
    const home = makeHome();
    const file = path.join(home, 'processes.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        entries: [
          {
            pid: 500,
            startedAt: 't1',
            installId: 'install-1',
            sessionId: 'peer-session',
            runtimeKind: 'acp',
            externalRef: null,
            cwd: 'D:/repo',
            accountFingerprint: null,
            updatedAt: new Date().toISOString(),
            ownerPid: 4242,
            ownerStartedAt: 'owner-t',
          },
        ],
      })
    );
    const stopTree = vi.fn(async () => undefined);
    const registry = new ProcessRegistry({
      nbotHome: home,
      installId: 'install-1',
      isAlive: (pid) => pid === 500 || pid === 4242,
      getStartTime: async (pid) => (pid === 4242 ? 'owner-t' : 't1'),
      stopTree,
    });
    await registry.load();
    const result = await registry.reconcile();
    expect(result.stopped).toEqual([]);
    expect(result.skipped).toContain('peer-session');
    expect(stopTree).not.toHaveBeenCalled();
    const remaining = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      entries: Array<{ sessionId: string }>;
    };
    expect(remaining.entries.map((entry) => entry.sessionId)).toContain(
      'peer-session'
    );
  });

  it('两个注册表实例并发写入时通过文件锁合并，不互相覆盖', async () => {
    const home = makeHome();
    const create = () =>
      new ProcessRegistry({
        nbotHome: home,
        installId: 'install-1',
        getStartTime: async () => 't1',
      });
    const first = create();
    const second = create();
    await Promise.all([first.load(), second.load()]);
    await Promise.all([
      first.register({
        sessionId: 'one',
        runtimeKind: 'acp',
        externalRef: null,
        cwd: 'D:/repo',
        pid: 11,
      }),
      second.register({
        sessionId: 'two',
        runtimeKind: 'acp',
        externalRef: null,
        cwd: 'D:/repo',
        pid: 22,
      }),
    ]);
    const parsed = JSON.parse(
      fs.readFileSync(path.join(home, 'processes.json'), 'utf8')
    ) as { entries: Array<{ sessionId: string }> };
    expect(
      parsed.entries.map((entry) => entry.sessionId).sort()
    ).toEqual(['one', 'two']);
  });
});
