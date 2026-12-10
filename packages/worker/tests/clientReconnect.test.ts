/**
 * 回归：Hub 瞬断后 Worker 自动重连，新会话仍可派活
 * 背景：2026-12-09 线上回归 P1-0（阻断）——断线时 SessionManager 被永久关闭，
 *       重连只恢复了 WebSocket，导致之后所有新建/续接会话都报「本地 Worker 已断开」。
 * 本用例走原生运行时（sessionManager.ensure）路径，覆盖真实触发点。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AgentRuntime, CodingAgentAdapter } from '../src/index.js';
import { buildDefaultCapabilities, createWorkerRuntime } from '../src/index.js';

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 8000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待超时：${label}`);
}

function listen(wss: WebSocketServer): Promise<number> {
  return new Promise((resolve, reject) => {
    wss.once('error', reject);
    wss.once('listening', () => {
      const addr = wss.address();
      if (typeof addr !== 'object' || !addr) {
        reject(new Error('WebSocketServer 未返回端口'));
        return;
      }
      resolve(addr.port);
    });
  });
}

describe('Worker 断线重连后运行时恢复', () => {
  it('Hub 瞬断并自动重连后，新会话派活不再报 SESSION_MANAGER_CLOSED', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-reconnect-'));
    const previousNbotHome = process.env.NBOT_HOME;
    process.env.NBOT_HOME = path.join(tmpDir, 'home');
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const connections: WebSocket[] = [];
    const hellosBySocket: number[] = [];

    wss.on('connection', (socket) => {
      connections.push(socket);
      hellosBySocket.push(0);
      const index = connections.length - 1;
      socket.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as { type?: string };
          if (msg.type === 'worker.hello') {
            hellosBySocket[index] += 1;
          }
        } catch {
          // 忽略非 JSON 帧
        }
      });
    });

    const runTurnCalls: string[] = [];
    const fallbackAdapter: CodingAgentAdapter = {
      id: 'codex',
      displayName: 'Codex',
      preferredTransport: 'acp',
      async detect() {
        return {
          id: 'codex',
          name: 'Codex',
          ready: true,
          version: 'mock-reconnect',
          transport: 'acp',
        };
      },
      async *runTurn(ctx) {
        runTurnCalls.push(ctx.sessionId);
        yield { kind: 'done', content: '不应走旧适配器' };
      },
    };

    const nativeRuntime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-codex-reconnect',
      async detect() {
        return { ready: true, version: 'mock-native' };
      },
      async openSession() {
        return {
          externalRef: 'thread-reconnect-1',
          runtimeKind: 'codex-app-server',
          implementation: 'mock-codex-reconnect',
          async *send() {
            yield { eventId: 'evt-reconnect-1', kind: 'done', content: '重连后正常完成' };
          },
          async respondApproval() {
            // 本测试不涉及审批
          },
          async cancel() {
            // 本测试不涉及取消
          },
          async close() {
            // 本测试不涉及关闭
          },
        };
      },
      async resumeSession() {
        throw new Error('本测试不应触发续接');
      },
      async listCapabilities() {
        return buildDefaultCapabilities({
          agentId: 'codex',
          runtimeKind: 'codex-app-server',
          implementation: 'mock-codex-reconnect',
          providerLabel: 'Mock Codex',
          reason: '测试不探测能力目录',
        });
      },
    };

    let runtime: ReturnType<typeof createWorkerRuntime> | null = null;
    try {
      const port = await listen(wss);
      runtime = createWorkerRuntime({
        hubWsUrl: `ws://127.0.0.1:${port}`,
        workerToken: 'reconnect-test-token',
        nodeKey: 'reconnect-test-worker',
        authorizedDirs: [tmpDir],
        heartbeatIntervalMs: 60_000,
        reconnectBaseDelayMs: 20,
        adapterOverrides: { codex: fallbackAdapter },
        runtimes: [nativeRuntime],
      });
      await runtime.start();
      await waitFor(() => connections.length === 1, 'Worker 首次连接');
      await waitFor(() => hellosBySocket[0] === 1, '首次 hello');

      // 模拟 Hub 进程重启/网络闪断：服务端直接断开底层连接
      connections[0].terminate();
      await waitFor(() => connections.length === 2, 'Worker 自动重连');
      await waitFor(() => hellosBySocket[1] === 1, '重连后 hello');

      const streamEvents: Array<Record<string, unknown>> = [];
      connections[1].on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as {
            type?: string;
            payload?: Record<string, unknown>;
          };
          if (msg.type === 'code.stream' && msg.payload) {
            streamEvents.push(msg.payload);
          }
        } catch {
          // 忽略非 JSON 帧
        }
      });

      connections[1].send(
        JSON.stringify({
          type: 'code.run_turn',
          payload: {
            sessionId: 'reconnect-session-1',
            projectId: 'reconnect-project-1',
            agentId: 'codex',
            cwd: tmpDir,
            prompt: '重连后继续干活',
            workflowSkill: 'none',
            permissionMode: 'full',
            runtimeKind: 'codex-app-server',
          },
        })
      );

      await waitFor(
        () => streamEvents.some((ev) => ev.kind === 'done' || ev.kind === 'error'),
        '重连后收到终态事件'
      );
      const errorEvent = streamEvents.find((ev) => ev.kind === 'error');
      expect(errorEvent).toBeUndefined();
      expect(runTurnCalls).toEqual([]);
      expect(
        streamEvents.find((ev) => ev.kind === 'done')?.content
      ).toContain('重连后正常完成');
    } finally {
      if (runtime) {
        await runtime.stop();
      }
      for (const socket of connections) {
        socket.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (previousNbotHome === undefined) {
        delete process.env.NBOT_HOME;
      } else {
        process.env.NBOT_HOME = previousNbotHome;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
