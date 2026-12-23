import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerClient } from '../src/client.js';

const tempDirs: string[] = [];
function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-chat-read-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createClient(authorizedDirs: string[]) {
  const client = new WorkerClient({
    hubWsUrl: 'ws://127.0.0.1:1',
    workerToken: 'token',
    nodeKey: 'test',
    nbotHome: path.join(authorizedDirs[0]!, 'home'),
    authorizedDirs,
  });
  const responses: Array<Record<string, unknown>> = [];
  client.sendRaw = (msg) => {
    responses.push(msg);
    return true;
  };
  const call = async (params: Record<string, unknown>) => {
    await (
      client as unknown as {
        handleRpcRequest(
          reqId: string,
          method: string,
          params: Record<string, unknown>
        ): Promise<void>;
      }
    ).handleRpcRequest('req-1', 'chat.read_file', params);
    return responses.at(-1) as
      | { ok: boolean; data?: { content?: string }; error?: string }
      | undefined;
  };
  return { call };
}

describe('R3 chat.read_file 本机读取安全', () => {
  it('拒绝相对路径、目录、非法 UTF-8 和超限文件', async () => {
    const dir = makeHome();
    const { call } = createClient([dir]);
    expect((await call({ path: 'relative.txt' }))?.error).toContain(
      'CHAT_READ_FILE_RELATIVE'
    );
    expect((await call({ path: dir }))?.error).toContain(
      'CHAT_READ_FILE_NOT_FILE'
    );
    const binary = path.join(dir, 'binary.bin');
    fs.writeFileSync(binary, Buffer.from([0xc3, 0x28, 0x00]));
    expect((await call({ path: binary }))?.error).toContain(
      'CHAT_READ_FILE_NOT_UTF8'
    );
    const large = path.join(dir, 'large.txt');
    fs.writeFileSync(large, 'a'.repeat(200 * 1024 + 1));
    expect((await call({ path: large }))?.error).toContain(
      'CHAT_READ_FILE_TOO_LARGE'
    );
  });

  it('R6/E-B02 句柄与 realpath 文件身份不一致时拒绝', async () => {
    const dir = makeHome();
    const file = path.join(dir, 'identity.txt');
    const other = path.join(dir, 'identity-other.txt');
    fs.writeFileSync(file, '身份校验', 'utf8');
    fs.writeFileSync(other, '身份校验', 'utf8');
    const sourceStat = fs.statSync(file);
    fs.utimesSync(other, sourceStat.atime, sourceStat.mtime);
    const originalOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
        const target = String(args[0]);
        return originalOpen(
          target === file ? other : args[0],
          ...(args.slice(1) as [string?, number?])
        );
      }) as typeof fs.promises.open);
    try {
      const { call } = createClient([dir]);
      const response = await call({ path: file });
      expect(response?.ok).toBe(false);
      expect(response?.error).toContain('CHAT_READ_FILE_RACE');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('R7/E-B02 授权校验后、打开前路径被替换时拒绝', async () => {
    const dir = makeHome();
    const file = path.join(dir, 'replace-before-open.txt');
    fs.writeFileSync(file, '原始内容', 'utf8');
    const originalOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce((async (
        ...args: Parameters<typeof fs.promises.open>
      ) => {
        fs.rmSync(file);
        fs.writeFileSync(file, '替换内容', 'utf8');
        return originalOpen(...args);
      }) as typeof fs.promises.open);
    try {
      const { call } = createClient([dir]);
      const response = await call({ path: file });
      expect(response?.ok).toBe(false);
      expect(response?.error).toContain('CHAT_READ_FILE_RACE');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('R6/E-B02 读取期间文件增长超过上限时拒绝，不返回半截内容', async () => {
    const dir = makeHome();
    const file = path.join(dir, 'growing.txt');
    fs.writeFileSync(file, '0123456789', 'utf8');
    const originalOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await originalOpen(...args);
        const originalStat = handle.stat.bind(handle);
        let first = true;
        handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) => {
          const result = await originalStat(...statArgs);
          if (first) {
            first = false;
            fs.appendFileSync(file, 'b'.repeat(200 * 1024));
          }
          return result;
        }) as typeof handle.stat;
        return handle;
      }) as typeof fs.promises.open);
    try {
      const { call } = createClient([dir]);
      const response = await call({ path: file });
      expect(response?.ok).toBe(false);
      expect(response?.error).toContain('CHAT_READ_FILE_TOO_LARGE');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('合法 UTF-8 文件返回内容与真实路径', async () => {
    const dir = makeHome();
    const file = path.join(dir, 'hello.txt');
    fs.writeFileSync(file, '你好，NBot', 'utf8');
    const { call } = createClient([dir]);
    const response = await call({ path: file });
    expect(response?.ok).toBe(true);
    expect(response?.data?.content).toBe('你好，NBot');
  });

  it('S8/DR-03 同名文件只读已授权目录，另一目录与越界路径均被路径安全拦截', async () => {
    const root = makeHome();
    const dirA = path.join(root, 'authorized-a');
    const dirB = path.join(root, 'authorized-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const fileA = path.join(dirA, 'same-name.txt');
    const fileB = path.join(dirB, 'same-name.txt');
    fs.writeFileSync(fileA, 'MARKER-FROM-STUDY-A', 'utf8');
    fs.writeFileSync(fileB, 'MARKER-FROM-LIVING-B', 'utf8');
    const { call } = createClient([dirA]);

    // 已授权目录内同名文件可读，返回本机已授权目录的内容标记。
    const allowed = await call({ path: fileA });
    expect(allowed?.ok).toBe(true);
    expect(allowed?.data?.content).toBe('MARKER-FROM-STUDY-A');

    // 另一台电脑的同名文件（未授权目录）被兜底拦截，不泄露内容。
    const sibling = await call({ path: fileB });
    expect(sibling?.ok).toBe(false);
    expect(sibling?.error).toContain('路径安全拦截');
    expect(sibling?.error).not.toContain('MARKER-FROM-LIVING-B');

    // 通过 ../ 路径穿越到未授权目录同样被拦截。
    const traversal = await call({
      path: path.join(dirA, '..', path.basename(dirB), 'same-name.txt'),
    });
    expect(traversal?.ok).toBe(false);
    expect(traversal?.error).toContain('路径安全拦截');

    // 授权目录内的链接指向未授权目录时按真实路径拒绝。
    const link = path.join(dirA, 'linked-b');
    fs.symlinkSync(dirB, link, process.platform === 'win32' ? 'junction' : 'dir');
    const linked = await call({ path: path.join(link, 'same-name.txt') });
    expect(linked?.ok).toBe(false);
    expect(linked?.error).toContain('路径安全拦截');
    expect(linked?.error).not.toContain('MARKER-FROM-LIVING-B');
  });
});
