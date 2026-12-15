import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ContextExclusionSnapshot } from '@nbot/shared';
import {
  WorkerClient,
  buildDefaultCapabilities,
  normalizeAgentEvent,
  type AgentRuntime,
  type CodingAgentAdapter,
} from '../src/index.js';

interface Frame {
  type: string;
  reqId?: string;
  method?: string;
  params?: Record<string, unknown>;
  payload: Record<string, unknown>;
}

const skillMarker = '【指定工作流技能规范：wf-execute';

/** 每个用例独立临时仓库、NBOT_HOME 与真实 WebSocket；外部助手均由替身接收最终字节。 */
async function fixture() {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'nbot-client-context-'));
  const home = path.join(workspace, 'home');
  const repo = path.join(workspace, 'repo');
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'AGENTS.md'), '# 项目自有规则\n', 'utf8');
  vi.stubEnv('NBOT_HOME', home);

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') reject(new Error('测试监听端口不可用'));
      else resolve(address.port);
    });
  });
  const received: Frame[] = [];
  const sockets: WebSocket[] = [];
  server.on('connection', (socket) => {
    sockets.push(socket);
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as Frame;
      received.push(frame);
      if (frame.type === 'rpc.request' && frame.reqId) {
        socket.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true,
          data: { authorizedDirs: [repo], authorizationApplied: true } }));
      }
    });
  });

  let nativeReady = true;
  let turn = 0;
  const nativeSends: string[] = [];
  const nativeResumes: string[] = [];
  const native: AgentRuntime = {
    id: 'codex', runtimeKind: 'codex-app-server', implementation: 'native-context-fixture',
    async detect() { return nativeReady ? { ready: true } : { ready: false, reason: 'fixture native off' }; },
    async openSession() { return makeNativeSession(`native-ref-${++turn}`); },
    async resumeSession(ref) { nativeResumes.push(ref); return makeNativeSession(ref); },
    async listCapabilities() {
      return buildDefaultCapabilities({ agentId: 'codex', runtimeKind: 'codex-app-server',
        implementation: 'native-context-fixture', providerLabel: 'Fixture', supportsResume: true });
    },
  };
  function makeNativeSession(externalRef: string) {
    return {
      runtimeKind: 'codex-app-server' as const,
      implementation: 'native-context-fixture',
      externalRef,
      async *send(input: {
        text: string; onAccepted?: () => void;
      }) {
        nativeSends.push(input.text);
        input.onAccepted?.();
        yield normalizeAgentEvent({ kind: 'done', content: 'native ok' });
      },
      async setOptions() {},
      async respondApproval() {},
      async cancel() {},
      async close() {},
    };
  }

  const legacySends: Record<string, string[]> = { codex: [], agy: [] };
  const legacyAdapter = (id: 'codex' | 'agy'): CodingAgentAdapter => ({
    id, displayName: id, preferredTransport: 'acp',
    async detect() { return { id, name: id, ready: true, transport: 'acp' }; },
    async *runTurn(ctx) {
      legacySends[id].push(ctx.prompt);
      yield { kind: 'done' as const, content: `${id} legacy ok`, externalSessionRef: `${id}-legacy-ref` };
    },
  });

  let worker: WorkerClient | undefined;
  const startWorker = async () => {
    worker = new WorkerClient({
      hubWsUrl: `ws://127.0.0.1:${port}`,
      workerToken: 'context-fixture',
      nodeKey: 'context-fixture',
      nbotHome: home,
      authorizedDirs: [repo],
      runtimes: [native],
      adapterOverrides: { codex: legacyAdapter('codex'), agy: legacyAdapter('agy') },
      reconnectBaseDelayMs: 60_000,
      heartbeatIntervalMs: 60_000,
    });
    await worker.start();
    return waitFor('worker.hello', () => true);
  };
  const waitFor = async (type: string, match: (payload: Record<string, unknown>) => boolean, startAt = 0) =>
    vi.waitFor(() => {
      const frame = received.slice(startAt).find((item) => item.type === type && match(item.payload));
      if (!frame) throw new Error(`等待帧 ${type}: ${JSON.stringify(received.filter((item) => item.type === type))}`);
      return frame;
    }, { timeout: 10_000 });
  const send = (type: string, payload: Record<string, unknown>) => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('Worker 尚未连接');
    socket.send(JSON.stringify({ type, payload }));
  };
  const run = (input: {
    sessionId: string; clientMsgId: string; dispatchSeq: string; receiptStoreId: string;
    agentId?: 'codex' | 'agy'; runtimeKind?: 'codex-app-server' | 'acp'; workflowSkill?: string;
    workflowMode?: string; prompt?: string; contextExclusion?: unknown; handoffSummary?: string; sessionRef?: string;
  }) => send('code.run_turn', {
    sessionId: input.sessionId,
    clientMsgId: input.clientMsgId,
    dispatchSeq: input.dispatchSeq,
    stopEpoch: '0',
    receiptStoreId: input.receiptStoreId,
    leaseToken: `lease-${input.clientMsgId}`,
    agentId: input.agentId ?? 'codex',
    cwd: repo,
    runtimeKind: input.runtimeKind ?? 'codex-app-server',
    workflowSkill: input.workflowSkill ?? 'wf-execute',
    workflowMode: input.workflowMode ?? 'nbot',
    permissionMode: 'full',
    projectId: 'fixture-project',
    prompt: input.prompt ?? '请继续当前任务',
    ...(input.contextExclusion === undefined ? {} : { contextExclusion: input.contextExclusion }),
    ...(input.handoffSummary ? { handoffSummary: input.handoffSummary } : {}),
    ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
  });
  const deliveryFor = (clientMsgId: string) => received.filter((frame) =>
    frame.type === 'code.context.delivery' && frame.payload.clientMsgId === clientMsgId).at(-1);
  const terminalFor = (clientMsgId: string) => received.find((frame) => frame.type === 'code.stream' &&
    frame.payload.clientMsgId === clientMsgId && ['done', 'error'].includes(String(frame.payload.kind)));
  const stop = async () => {
    await worker?.stop();
    worker = undefined;
  };
  const close = async () => {
    await stop();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  };
  return { workspace, home, repo, startWorker, stop, close, waitFor, send, run, received,
    deliveryFor, terminalFor, nativeSends, nativeResumes, legacySends, setNativeReady: (value: boolean) => { nativeReady = value; } };
}

afterEach(() => vi.unstubAllEnvs());

function scopeKey(): string {
  return 'a'.repeat(64);
}

function snapshot(excluded: { once?: string[]; session?: string[] }): ContextExclusionSnapshot {
  return {
    v: 1, scopeKey: scopeKey(),
    onceExcludedIds: (excluded.once ?? []) as ContextExclusionSnapshot['onceExcludedIds'],
    sessionExcludedIds: (excluded.session ?? []) as ContextExclusionSnapshot['sessionExcludedIds'],
  };
}

describe('Worker 排除送达与不安全通道阻断', () => {
  it('原生与旧适配器只接收已过滤最终字节，首条两项均无、后条恢复技能仍排路径，其他会话不受影响', async () => {
    const h = await fixture();
    try {
      const hello = await h.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      const firstScope = scopeKey();
      const first = snapshot({ once: ['builtin.skill:wf-execute'], session: ['project.hint:agents'] });
      first.scopeKey = firstScope;
      h.run({ sessionId: 'session-1', clientMsgId: 'first', dispatchSeq: '1', receiptStoreId, contextExclusion: first });
      await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1), { timeout: 30_000 });
      expect(h.nativeSends[0]).not.toContain(skillMarker);
      expect(h.nativeSends[0]).not.toContain('已存在自有规则文件（AGENTS.md');
      expect(h.nativeSends[0]).toContain('【通用工程与表达底线】');
      expect(h.nativeSends[0]).toContain('请继续当前任务');
      const firstDelivery = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'first');
      expect(firstDelivery.payload).toMatchObject({
        v: 1, sessionId: 'session-1', clientMsgId: 'first', dispatchSeq: '1', receiptStoreId, scopeKey: firstScope,
        delivery: { state: 'delivered', effectiveExcludedIds: ['builtin.skill:wf-execute', 'project.hint:agents'],
          includedIds: ['builtin.general'], deliveredAt: expect.any(String), reason: null },
        readEvidence: [{ itemId: 'builtin.general', at: expect.any(String), purpose: 'injection' }],
      });

      h.run({ sessionId: 'session-1', clientMsgId: 'second', dispatchSeq: '2', receiptStoreId,
        contextExclusion: snapshot({ session: ['project.hint:agents'] }) });
      await vi.waitFor(() => expect(h.nativeSends).toHaveLength(2));
      expect(h.nativeSends[1]).toContain(skillMarker);
      expect(h.nativeSends[1]).not.toContain('已存在自有规则文件（AGENTS.md');
      const secondDelivery = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'second');
      expect(secondDelivery.payload.delivery).toMatchObject({
        state: 'delivered',
        effectiveExcludedIds: ['project.hint:agents'],
        includedIds: ['builtin.skill:wf-execute', 'builtin.general'],
      });
      expect(secondDelivery.payload.readEvidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ itemId: 'builtin.skill:wf-execute', purpose: 'injection' }),
        expect.objectContaining({ itemId: 'builtin.general', purpose: 'injection' }),
      ]));

      // 其他会话没有该会话的排除偏好：路径提示正常出现，旧适配器接收同样过滤后的用户任务。
      h.run({ sessionId: 'session-2', clientMsgId: 'other', dispatchSeq: '1', receiptStoreId,
        agentId: 'agy', runtimeKind: 'acp', contextExclusion: { v: 1, scopeKey: firstScope, onceExcludedIds: [], sessionExcludedIds: [] } });
      await vi.waitFor(() => expect(h.legacySends.agy).toHaveLength(1));
      expect(h.legacySends.agy[0]).toContain('已存在自有规则文件（AGENTS.md');
      expect(h.legacySends.agy[0]).toContain('请继续当前任务');
      expect(h.deliveryFor('other')).toBeUndefined();

      await fs.access(path.join(h.home, 'dispatch-receipts.json'));
      const persisted = await fs.readFile(path.join(h.home, 'dispatch-receipts.json'), 'utf8');
      expect(persisted).not.toContain('请继续当前任务');
      expect(persisted).not.toContain('【通用工程与表达底线】');
    } finally {
      await h.close();
    }
  }, 30_000);

  it('原生回退旧适配器仍过滤；重复派发与租约回补只回执不重跑', async () => {
    const h = await fixture();
    try {
      const hello = await h.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      h.setNativeReady(false);
      h.run({ sessionId: 'session-fallback', clientMsgId: 'fallback', dispatchSeq: '1', receiptStoreId,
        contextExclusion: snapshot({ once: ['builtin.skill:wf-execute'], session: ['project.hint:agents'] }) });
      await vi.waitFor(() => expect(h.legacySends.codex).toHaveLength(1));
      expect(h.legacySends.codex[0]).not.toContain(skillMarker);
      expect(h.legacySends.codex[0]).not.toContain('已存在自有规则文件（AGENTS.md');
      const delivered = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'fallback');
      expect(delivered.payload.delivery).toMatchObject({ state: 'delivered' });

      // 同一代际重发只补回执和原送达证据，不重新联系外部助手。
      h.run({ sessionId: 'session-fallback', clientMsgId: 'fallback', dispatchSeq: '1', receiptStoreId,
        contextExclusion: snapshot({ once: ['builtin.skill:wf-execute'], session: ['project.hint:agents'] }) });
      await h.waitFor('code.queue_ack', (payload) => payload.clientMsgId === 'fallback' && payload.interrupted !== true);
      await vi.waitFor(() => expect(h.received.filter((frame) => frame.type === 'code.context.delivery' &&
        frame.payload.clientMsgId === 'fallback').length).toBeGreaterThanOrEqual(2));
      expect(h.legacySends.codex).toHaveLength(1);

      // 重启后通过租约回补查询同一 clientMsgId，仍回原送达证据且零重跑。
      await h.stop();
      await h.startWorker();
      const beforeProbe = h.received.length;
      h.send('code.queue_receipt_probe', { sessionId: 'session-fallback', clientMsgId: 'fallback',
        dispatchSeq: '1', receiptStoreId, leaseToken: 'probe-lease' });
      const recovered = await h.waitFor('code.context.delivery',
        (payload) => payload.clientMsgId === 'fallback', beforeProbe);
      expect(recovered.payload.delivery).toMatchObject({ state: 'delivered' });
      expect(h.legacySends.codex).toHaveLength(1);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('交接摘要、不透明恢复、非 NBot 模式和非法快照零接触外部助手', async () => {
    const h = await fixture();
    try {
      const hello = await h.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      const excluded = snapshot({ once: ['builtin.skill:wf-execute'], session: ['project.hint:agents'] });

      h.run({ sessionId: 'blocked-handoff', clientMsgId: 'handoff', dispatchSeq: '1', receiptStoreId,
        contextExclusion: excluded, handoffSummary: '旧的 NBot 交接摘要' });
      let delivery = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'handoff');
      expect(delivery.payload.delivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED', includedIds: [] });
      await h.waitFor('code.stream', (payload) => payload.clientMsgId === 'handoff' && payload.kind === 'error');

      h.run({ sessionId: 'blocked-resume', clientMsgId: 'resume', dispatchSeq: '1', receiptStoreId,
        contextExclusion: excluded, sessionRef: 'opaque-native-session' });
      delivery = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'resume');
      expect(delivery.payload.delivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' });

      h.run({ sessionId: 'blocked-mode', clientMsgId: 'mode', dispatchSeq: '1', receiptStoreId,
        workflowMode: 'native', contextExclusion: excluded });
      delivery = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'mode');
      expect(delivery.payload.delivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' });

      h.run({ sessionId: 'invalid', clientMsgId: 'invalid', dispatchSeq: '1', receiptStoreId,
        contextExclusion: { v: 1, scopeKey: scopeKey(), onceExcludedIds: ['not-a-workflow-item'], sessionExcludedIds: [] } });
      await h.waitFor('code.stream', (payload) => payload.clientMsgId === 'invalid' && payload.kind === 'error');

      expect(h.nativeSends).toEqual([]);
      expect(h.nativeResumes).toEqual([]);
      expect(h.legacySends.codex).toEqual([]);
      expect(h.legacySends.agy).toEqual([]);
    } finally {
      await h.close();
    }
  }, 30_000);
});
