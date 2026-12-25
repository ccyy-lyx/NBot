import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { CodexAppServerRuntime } from '../src/runtime/codexAppServerRuntime.js';
import { CursorSdkRuntime } from '../src/runtime/cursorSdkRuntime.js';
import { OpenCodeServerRuntime } from '../src/runtime/opencodeServerRuntime.js';
import { createWorkflowFixture, makeWritableRecursive } from './fixtures/workflowFixture.js';
// @ts-expect-error 测试夹具是无类型声明的 .mjs 文件，仅测试进程内使用
import { startMockOpenCodeServer } from './fixtures/mockOpenCodeServer.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mockCodexAppServer = path.join(testDir, 'fixtures', 'mockCodexAppServer.mjs');

interface Frame {
  type: string;
  reqId?: string;
  method?: string;
  params?: Record<string, unknown>;
  ok?: boolean;
  error?: string;
  data?: Record<string, unknown>;
  payload: Record<string, unknown>;
}

const skillMarker = '【指定工作流技能规范：wf-execute';

/** 每个用例独立临时仓库、NBOT_HOME 与真实 WebSocket；外部助手均由替身接收最终字节。 */
async function fixture(options: { nativeRuntime?: AgentRuntime } = {}) {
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
  const defaultNative: AgentRuntime = {
    id: 'codex', runtimeKind: 'codex-app-server', implementation: 'native-context-fixture',
    async detect() { return nativeReady ? { ready: true } : { ready: false, reason: 'fixture native off' }; },
    async openSession() { return makeNativeSession(`native-ref-${++turn}`); },
    async resumeSession(ref) { nativeResumes.push(ref); return makeNativeSession(ref); },
    async listCapabilities() {
      return buildDefaultCapabilities({ agentId: 'codex', runtimeKind: 'codex-app-server',
        implementation: 'native-context-fixture', providerLabel: 'Fixture', supportsResume: true });
    },
  };
  const native: AgentRuntime = options.nativeRuntime ?? defaultNative;
  function makeNativeSession(externalRef: string) {
    return {
      runtimeKind: 'codex-app-server' as const,
      implementation: 'native-context-fixture',
      externalRef,
      async *send(input: {
        text: string; onAccepted?: () => void | Promise<void>;
      }) {
        nativeSends.push(input.text);
        await input.onAccepted?.();
        yield normalizeAgentEvent({ kind: 'done', content: 'native ok' });
      },
      async setOptions() {},
      async respondApproval() {},
      async cancel() {},
      async close() {},
    };
  }

  const legacySends: Record<string, string[]> = { codex: [], agy: [] };
  const legacyModes: Record<string, 'normal' | 'empty' | 'error_done'> = { codex: 'normal', agy: 'normal' };
  const legacyAdapter = (id: 'codex' | 'agy'): CodingAgentAdapter => ({
    id, displayName: id, preferredTransport: 'acp',
    async detect() { return { id, name: id, ready: true, transport: 'acp' }; },
    async *runTurn(ctx) {
      legacySends[id].push(ctx.prompt);
      if (legacyModes[id] === 'empty') return;
      if (legacyModes[id] === 'error_done') {
        yield { kind: 'error' as const, content: `${id} legacy rejected` };
        yield { kind: 'done' as const, content: `${id} legacy synthesized` };
        return;
      }
      await ctx.onAccepted?.();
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
  let nextRpc = 0;
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const reqId = `workflow-${++nextRpc}`;
    sockets.at(-1)!.send(JSON.stringify({ type: 'rpc.request', reqId, method, params }));
    return vi.waitFor(() => {
      const frame = received.find((item) => item.type === 'rpc.response' && item.reqId === reqId);
      if (!frame) throw new Error(`等待 ${method} 响应`);
      return frame;
    }, { timeout: 10_000 });
  };
  const run = (input: {
    sessionId: string; clientMsgId: string; dispatchSeq: string; receiptStoreId: string;
    agentId?: string; runtimeKind?: string; workflowSkill?: string;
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
    makeWritableRecursive(home);
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  };
  const getBundle = () => {
    if (!worker) throw new Error('Worker 尚未启动');
    return worker.getBundle();
  };
  const setBundle = (bundle: ReturnType<WorkerClient['getBundle']>) => {
    if (!worker) throw new Error('Worker 尚未启动');
    (worker as unknown as { bundle: unknown }).bundle = bundle;
  };
  return { workspace, home, repo, startWorker, stop, close, waitFor, send, rpc, run, received,
    deliveryFor, terminalFor, nativeSends, nativeResumes, legacySends, getBundle, setBundle,
    setNativeReady: (value: boolean) => { nativeReady = value; },
    setLegacyMode: (id: 'codex' | 'agy', mode: 'normal' | 'empty' | 'error_done') => { legacyModes[id] = mode; } };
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

describe('工作流完整下发', () => {
  it('真实 Worker 预览、Codex turn/start 与旧适配器保留长文尾部，按需读取上一次有效副本', async () => {
    const runtime = new CodexAppServerRuntime({
      spawnForTest: { command: process.execPath, args: [mockCodexAppServer] },
    });
    const h = await fixture({ nativeRuntime: runtime });
    const stateFile = path.join(h.workspace, 'received.json');
    vi.stubEnv('MOCK_CODEX_STATE_FILE', stateFile);
    const source = path.join(h.workspace, 'source');
    const resource = '.agents/skills/wf-execute/resources/后端开发执行规范.md';
    const prompt = '请执行本次检查';
    const skill = 'wf-execute';
    const text = '长文标记前的内容。'.repeat(1300);
    createWorkflowFixture(source, { extraFiles: {
      'AGENTS.md': `${text}入口尾部`,
      '.agents/skills/wf-execute/SKILL.md': `[后端](resources/后端开发执行规范.md)\n${text}技能尾部`,
      '.agents/rules/通用工程与表达底线.md': `${text}规则尾部`,
      [resource]: '只在需要时读取的后端规范',
    } });
    try {
      const hello = await h.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      const refreshed = await h.rpc('workflow.refresh', { sourcePath: source });
      expect(refreshed.ok, refreshed.error).toBe(true);
      const version = h.getBundle().bundleVersion;
      const preview = (workflowSkill: string, workflowMode = 'nbot') => h.rpc('workflow.preview_injection', {
        skill: workflowSkill, cwd: h.repo, userPrompt: prompt, workflowMode,
      });
      const manual = await preview(skill);
      expect(manual.data).toMatchObject({ truncated: false, bundleVersion: version, detectedProjectRules: ['AGENTS.md'] });
      h.run({ sessionId: 'native', clientMsgId: 'native', dispatchSeq: '1', receiptStoreId, prompt });
      await vi.waitFor(() => expect(h.terminalFor('native')?.payload.kind).toBe('done'), { timeout: 15_000 });
      const capture = JSON.parse(await fs.readFile(stateFile, 'utf8')).threads['thread-1'];
      const received = capture.history[0] as string;
      expect(received === manual.data?.finalPrompt).toBe(true);
      expect(received.includes('技能尾部')).toBe(true);
      expect(received.includes('规则尾部')).toBe(true);
      expect(received.endsWith(prompt)).toBe(true);
      const mounted = path.join(await fs.realpath(h.home), 'workflows', 'coding_flow', version);
      expect(capture.additionalDirectories).toContain(mounted);
      expect(received.includes(path.join(mounted, resource))).toBe(true);
      expect(received.includes('只在需要时读取的后端规范')).toBe(false);
      await fs.unlink(path.join(source, resource));
      const failed = await h.rpc('workflow.refresh', { sourcePath: source });
      expect(failed.ok).toBe(false);
      expect(failed.error).toContain(resource);
      expect(h.getBundle().bundleVersion).toBe(version);
      expect(await fs.readFile(path.join(mounted, resource), 'utf8')).toBe('只在需要时读取的后端规范');

      for (const workflowSkill of ['auto', skill]) {
        const result = await preview(workflowSkill);
        h.run({ sessionId: workflowSkill, clientMsgId: workflowSkill, dispatchSeq: '1', receiptStoreId,
          agentId: 'agy', runtimeKind: 'acp', workflowSkill, prompt });
        await vi.waitFor(() => expect(h.terminalFor(workflowSkill)?.payload.kind).toBe('done'));
        const legacy = h.legacySends.agy.at(-1)!;
        expect(legacy === result.data?.finalPrompt).toBe(true);
        expect(legacy.includes(workflowSkill === 'auto' ? '入口尾部' : '技能尾部')).toBe(true);
        expect(legacy.includes(path.join(mounted, resource))).toBe(true);
      }
      const off = await preview(skill, 'off');
      expect(off.data).toMatchObject({ finalPrompt: prompt, truncated: false, detectedProjectRules: [] });
      h.run({ sessionId: 'native', clientMsgId: 'off', dispatchSeq: '2', receiptStoreId, workflowMode: 'off', prompt });
      await vi.waitFor(() => expect(h.terminalFor('off')?.payload.kind).toBe('done'), { timeout: 15_000 });
      const latest = JSON.parse(await fs.readFile(stateFile, 'utf8')).threads['thread-1'];
      expect(latest.history.at(-1)).toBe(prompt);
      expect(latest.additionalDirectories).not.toContain(mounted);
      expect(await fs.readdir(h.repo)).toEqual(['AGENTS.md']);
    } finally {
      await h.close();
    }
  }, 45_000);

  it('超过 UTF-8 发送上限时预览与实际均明确失败，外部助手收到零次调用', async () => {
    const h = await fixture();
    try {
      const hello = await h.startWorker();
      const bundle = h.getBundle();
      h.setBundle({ ...bundle, skillDocs: { ...bundle.skillDocs, 'wf-execute': '界'.repeat(360_000) } });
      const result = await h.rpc('workflow.preview_injection', { skill: 'wf-execute', cwd: h.repo });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/工作流.*上限/);
      h.run({ sessionId: 'limit', clientMsgId: 'limit', dispatchSeq: '1', receiptStoreId: String(hello.payload.receiptStoreId) });
      await vi.waitFor(() => expect(h.terminalFor('limit')?.payload.kind).toBe('error'));
      expect(h.terminalFor('limit')?.payload.content).toMatch(/工作流.*上限/);
      expect(h.nativeSends).toEqual([]);
      expect(h.legacySends.codex).toEqual([]);
    } finally {
      await h.close();
    }
  });
});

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

  it('真实内置 wf-execute 只排项目基线后最终输入零基线指令且保留技能、通用底线与用户原话', async () => {
    const h = await fixture();
    try {
      const hello = await h.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      const exclusion = snapshot({ session: ['project.hint:baseline'] });
      h.run({ sessionId: 'baseline-only', clientMsgId: 'baseline-only', dispatchSeq: '1', receiptStoreId,
        workflowSkill: 'wf-execute', prompt: '保留我的原始用户指令', contextExclusion: exclusion });
      await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1), { timeout: 30_000 });
      const finalInput = h.nativeSends[0]!;
      expect(finalInput).toContain('【指定工作流技能规范：wf-execute');
      expect(finalInput).toContain('【通用工程与表达底线】');
      expect(finalInput).toContain('凡涉及新功能开发');
      expect(finalInput).toContain('保留我的原始用户指令');
      expect(finalInput).toContain('零污染铁律');
      expect(finalInput).toContain('Git 安全红线');
      expect(finalInput).not.toContain('项目基线');
      expect(finalInput).not.toContain('../../rules/项目基线.md');
      expect(finalInput).not.toContain('.agents/rules/项目基线.md');
      expect(finalInput).not.toContain('存在时必读');
      const delivery = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'baseline-only');
      expect(delivery.payload.delivery).toMatchObject({
        state: 'delivered', effectiveExcludedIds: ['project.hint:baseline'], reason: null,
      });
    } finally {
      await h.close();
    }
  }, 30_000);

  it('内置摘录混合块无法安全拆分时接触适配器前阻断，适配器调用为零', async () => {
    const h = await fixture();
    try {
      const hello = await h.startWorker();
      const bundle = h.getBundle();
      h.setBundle({
        ...bundle,
        skillDocs: {
          ...bundle.skillDocs,
          'wf-execute': [
            '# 混合不可拆分样例',
            '```text',
            '读取 .agents/rules/项目基线.md 后再执行固定安全门禁',
            '```',
          ].join('\n'),
        },
      });
      h.run({ sessionId: 'mixed-block', clientMsgId: 'mixed-block', dispatchSeq: '1',
        receiptStoreId: String(hello.payload.receiptStoreId),
        workflowSkill: 'wf-execute', contextExclusion: snapshot({ once: ['project.hint:baseline'] }) });
      const delivery = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'mixed-block');
      expect(delivery.payload.delivery).toMatchObject({
        state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED', includedIds: [],
      });
      expect(delivery.payload.notSubmittedToAssistant).toEqual({
        v: 1, notSubmittedToAssistant: true, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED',
      });
      expect(h.nativeSends).toEqual([]);
      expect(h.legacySends.codex).toEqual([]);
      expect(h.legacySends.agy).toEqual([]);

      // 断线重启后按同一派发身份补报本地持久化的阻断证明，不重新接触外部助手。
      await h.stop();
      await h.startWorker();
      const beforeReplay = h.received.length;
      h.send('code.queue_receipt_probe', { sessionId: 'mixed-block', clientMsgId: 'mixed-block',
        dispatchSeq: '1', receiptStoreId: String(hello.payload.receiptStoreId), leaseToken: 'probe' });
      const replayed = await h.waitFor('code.context.delivery',
        (payload) => payload.clientMsgId === 'mixed-block', beforeReplay);
      expect(replayed.payload.notSubmittedToAssistant).toEqual({
        v: 1, notSubmittedToAssistant: true, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED',
      });
      expect(h.nativeSends).toEqual([]);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('旧适配器空迭代与只有错误加合成 done 都不推断送达，只有显式确认才写回执', async () => {
    const h = await fixture();
    try {
      const hello = await h.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      const exclusion = snapshot({ once: ['builtin.skill:wf-execute'] });
      h.setLegacyMode('codex', 'empty');
      h.run({ sessionId: 'empty-iteration', clientMsgId: 'empty', dispatchSeq: '1', receiptStoreId,
        agentId: 'codex', runtimeKind: 'acp', contextExclusion: exclusion });
      await vi.waitFor(() => expect(h.terminalFor('empty')).toBeDefined(), { timeout: 10_000 });
      expect(h.deliveryFor('empty')).toBeUndefined();

      h.setLegacyMode('codex', 'error_done');
      h.run({ sessionId: 'error-done', clientMsgId: 'error-done', dispatchSeq: '1', receiptStoreId,
        agentId: 'codex', runtimeKind: 'acp', contextExclusion: exclusion });
      await vi.waitFor(() => expect(h.terminalFor('error-done')).toBeDefined(), { timeout: 10_000 });
      expect(h.deliveryFor('error-done')).toBeUndefined();
      expect(h.legacySends.codex).toHaveLength(2);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('默认 auto 保留内置入口并排除项目路径提示时最终字节有效、零项目指令且仓库字节不变', async () => {
    const h = await fixture();
    try {
      const hello = await h.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      const repoBefore = await fs.readFile(path.join(h.repo, 'AGENTS.md'));
      h.run({ sessionId: 'auto-entry', clientMsgId: 'auto-entry', dispatchSeq: '1', receiptStoreId,
        workflowSkill: 'auto', workflowMode: 'nbot', prompt: '保留我的原始用户指令',
        contextExclusion: snapshot({ once: ['project.hint:agents'] }) });
      await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1), { timeout: 30_000 });
      const finalInput = h.nativeSends[0]!;
      expect(finalInput).toContain('【内置入口：门禁与双通道分流规范】');
      expect(finalInput).toContain('零污染铁律');
      expect(finalInput).toContain('【主人原始任务指令】');
      expect(finalInput).toContain('保留我的原始用户指令');
      expect(finalInput).not.toContain('AGENTS.md');
      expect(finalInput).not.toContain('摘自内置');
      const delivered = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'auto-entry');
      expect(delivered.payload).toMatchObject({
        delivery: { state: 'delivered', effectiveExcludedIds: ['project.hint:agents'], reason: null },
        readEvidence: [expect.objectContaining({ itemId: 'builtin.entry', purpose: 'injection' })],
      });
      expect((delivered.payload.delivery as { includedIds: string[] }).includedIds).toContain('builtin.entry');
      const repoAfter = await fs.readFile(path.join(h.repo, 'AGENTS.md'));
      expect(repoAfter.equals(repoBefore)).toBe(true);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('真实 Cursor 与 OpenCode 适配器仅在明确接收本轮后写送达，拒绝/失败保持 unknown', async () => {
    const cursorRuntime = new CursorSdkRuntime({
      workerScript: path.join(testDir, 'fixtures', 'mockCursorSdkWorker.mjs'),
    });
    const cursorFixture = await fixture({ nativeRuntime: cursorRuntime });
    try {
      const hello = await cursorFixture.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      const exclusion = snapshot({ once: ['builtin.skill:wf-execute'] });
      cursorFixture.run({ sessionId: 'cursor-ok', clientMsgId: 'cursor-ok', dispatchSeq: '1', receiptStoreId,
        agentId: 'cursor', runtimeKind: 'cursor-sdk', workflowSkill: 'wf-execute', contextExclusion: exclusion });
      const delivered = await cursorFixture.waitFor('code.context.delivery',
        (payload) => payload.clientMsgId === 'cursor-ok');
      expect(delivered.payload).toMatchObject({
        delivery: { state: 'delivered', effectiveExcludedIds: ['builtin.skill:wf-execute'], reason: null },
      });
      await vi.waitFor(() => expect(cursorFixture.terminalFor('cursor-ok')).toBeDefined(), { timeout: 30_000 });

      cursorFixture.run({ sessionId: 'cursor-reject', clientMsgId: 'cursor-reject', dispatchSeq: '1', receiptStoreId,
        agentId: 'cursor', runtimeKind: 'cursor-sdk', workflowSkill: 'wf-execute', prompt: 'mock-ok-false',
        contextExclusion: exclusion });
      await vi.waitFor(() => expect(cursorFixture.terminalFor('cursor-reject')).toBeDefined(), { timeout: 30_000 });
      expect(cursorFixture.deliveryFor('cursor-reject')).toBeUndefined();
    } finally {
      await cursorFixture.close();
      await cursorRuntime.close();
    }

    const opencodeMock = await startMockOpenCodeServer() as { url: string; close(): Promise<void> };
    const opencodeRuntime = new OpenCodeServerRuntime({ baseUrl: opencodeMock.url });
    const opencodeFixture = await fixture({ nativeRuntime: opencodeRuntime });
    try {
      const hello = await opencodeFixture.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      opencodeFixture.run({ sessionId: 'opencode-ok', clientMsgId: 'opencode-ok', dispatchSeq: '1', receiptStoreId,
        agentId: 'opencode', runtimeKind: 'opencode-server', workflowSkill: 'wf-execute',
        contextExclusion: snapshot({ once: ['builtin.skill:wf-execute'] }) });
      const delivered = await opencodeFixture.waitFor('code.context.delivery',
        (payload) => payload.clientMsgId === 'opencode-ok');
      expect(delivered.payload).toMatchObject({
        delivery: { state: 'delivered', effectiveExcludedIds: ['builtin.skill:wf-execute'], reason: null },
      });
      await vi.waitFor(() => expect(opencodeFixture.terminalFor('opencode-ok')).toBeDefined(), { timeout: 30_000 });
    } finally {
      await opencodeFixture.close();
      await opencodeRuntime.close();
      await opencodeMock.close();
    }
  }, 60_000);

  it('真实 Codex 能力返回后启动报错不送达，真实成功仅确认一次且断线后补证不重跑', async () => {
    const failing = new CodexAppServerRuntime({
      spawnForTest: { command: process.execPath, args: [mockCodexAppServer] },
      env: { MOCK_CODEX_TURN_MODE: 'error' },
    });
    const failed = await fixture({ nativeRuntime: failing });
    try {
      const hello = await failed.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      failed.run({ sessionId: 'codex-start-fail', clientMsgId: 'start-fail', dispatchSeq: '1', receiptStoreId,
        workflowSkill: 'wf-execute', contextExclusion: snapshot({ once: ['builtin.skill:wf-execute'] }) });
      await vi.waitFor(() => expect(failed.terminalFor('start-fail')).toBeDefined(), { timeout: 30_000 });
      expect(failed.deliveryFor('start-fail')).toBeUndefined();
    } finally {
      await failed.close();
    }

    const real = new CodexAppServerRuntime({
      spawnForTest: { command: process.execPath, args: [mockCodexAppServer] },
    });
    const h = await fixture({ nativeRuntime: real });
    try {
      const hello = await h.startWorker();
      const receiptStoreId = String(hello.payload.receiptStoreId);
      h.run({ sessionId: 'codex-real-ok', clientMsgId: 'real-ok', dispatchSeq: '1', receiptStoreId,
        workflowSkill: 'wf-execute', contextExclusion: snapshot({ once: ['builtin.skill:wf-execute'] }) });
      const delivered = await h.waitFor('code.context.delivery', (payload) => payload.clientMsgId === 'real-ok');
      expect(delivered.payload).toMatchObject({
        v: 1, sessionId: 'codex-real-ok', clientMsgId: 'real-ok', dispatchSeq: '1', receiptStoreId,
        delivery: { state: 'delivered', effectiveExcludedIds: ['builtin.skill:wf-execute'],
          includedIds: ['project.hint:agents', 'builtin.general'] },
      });
      await vi.waitFor(() => expect(h.terminalFor('real-ok')).toBeDefined(), { timeout: 30_000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.received.filter((frame) => frame.type === 'code.context.delivery' &&
        frame.payload.clientMsgId === 'real-ok' && (frame.payload.delivery as { state?: string })?.state === 'delivered'))
        .toHaveLength(1);

      await h.stop();
      await h.startWorker();
      const beforeProbe = h.received.length;
      h.send('code.queue_receipt_probe', { sessionId: 'codex-real-ok', clientMsgId: 'real-ok',
        dispatchSeq: '1', receiptStoreId, leaseToken: 'probe-lease' });
      const replayed = await h.waitFor('code.context.delivery',
        (payload) => payload.clientMsgId === 'real-ok', beforeProbe);
      expect(replayed.payload.delivery).toMatchObject({ state: 'delivered',
        includedIds: ['project.hint:agents', 'builtin.general'] });
    } finally {
      await h.close();
    }
  }, 60_000);
});
