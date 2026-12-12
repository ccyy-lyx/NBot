import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

  it('合法 UTF-8 文件返回内容与真实路径', async () => {
    const dir = makeHome();
    const file = path.join(dir, 'hello.txt');
    fs.writeFileSync(file, '你好，NBot', 'utf8');
    const { call } = createClient([dir]);
    const response = await call({ path: file });
    expect(response?.ok).toBe(true);
    expect(response?.data?.content).toBe('你好，NBot');
  });
});
