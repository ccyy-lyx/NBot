import { describe, expect, it } from 'vitest';
import {
  clearLastCodeSession,
  readLastCodeSession,
  writeLastCodeSession,
} from '../src/lib/lastCodeSession';

function makeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    map,
  };
}

describe('M1 S26 最近 Code 会话记忆', () => {
  it('按安装节点读取；节点变化时清空，避免误开旧工作区', () => {
    const storage = makeStorage();
    writeLastCodeSession(storage, {
      sessionId: 'sess-1',
      projectId: 'proj-1',
      workerNodeId: 'node-a',
    });
    expect(readLastCodeSession(storage, 'node-a')).toMatchObject({
      sessionId: 'sess-1',
      projectId: 'proj-1',
    });
    expect(readLastCodeSession(storage, 'node-b')).toBeNull();
    expect(storage.map.size).toBe(0);
  });

  it('损坏 JSON 自动清空；手动 clear 生效', () => {
    const storage = makeStorage();
    storage.setItem('nbot.code.last-session', '{bad-json');
    expect(readLastCodeSession(storage, null)).toBeNull();
    expect(storage.map.size).toBe(0);

    writeLastCodeSession(storage, { sessionId: 'sess-2' });
    clearLastCodeSession(storage);
    expect(storage.map.size).toBe(0);
  });
});
