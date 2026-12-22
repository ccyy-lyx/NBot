import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { CodeSessionContext, ContextScanRequest } from '@nbot/shared';
import { createContextScanIo, createWorkerRuntime, type ContextScanIo } from '@nbot/worker';
import { createApp } from '../src/app.js';
import { createDbContext } from '../src/db/index.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

it('从 0051 升级时保留原会话，新增可空偏好、快照和回执列', async () => {
  const previous = await mkdtemp(path.join(tmpdir(), 'nbot-context-migrations-'));
  const db = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
  try {
    const migrations = path.resolve('apps/server/drizzle');
    const names = (await readdir(migrations)).filter((name) => /^00[0-4]\d_|^005[01]_/.test(name));
    await Promise.all(names.map((name) => copyFile(path.join(migrations, name), path.join(previous, name))));
    expect((await db.runMigrations(previous)).at(-1)).toBe('0051_code_attention.sql');
    const [node] = await db.query<{ id: string }>("INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('old', 'local', 'test') RETURNING id");
    const [project] = await db.query<{ id: string }>("INSERT INTO authorized_projects (worker_node_id,name,abs_path) VALUES ($1,'old','/fixture') RETURNING id", [node.id]);
    const [session] = await db.query<{ id: string }>("INSERT INTO code_sessions (project_id,agent_id,title) VALUES ($1,'codex','old') RETURNING id", [project.id]);
    await db.query("INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id) VALUES ($1,'owner','old','old')", [session.id]);
    await db.query("INSERT INTO code_send_queue (code_session_id,client_msg_id,content) VALUES ($1,'old','old')", [session.id]);

    expect(await db.runMigrations()).toContain('0052_code_context_cache.sql');
    expect(await db.runMigrations()).toEqual([]);
    expect(await db.query('SELECT title,context_prefs_revision,context_session_exclusions FROM code_sessions WHERE id=$1', [session.id]))
      .toEqual([{ title: 'old', context_prefs_revision: null, context_session_exclusions: null }]);
    for (const table of ['code_messages', 'code_send_queue']) {
      expect(await db.query(`SELECT content,context_exclusion_snapshot,context_delivery FROM ${table} WHERE code_session_id=$1`, [session.id]))
        .toEqual([{ content: 'old', context_exclusion_snapshot: null, context_delivery: null }]);
    }
    expect(await db.query('SELECT * FROM code_session_context_cache')).toEqual([]);
  } finally {
    await db.close();
    await rm(previous, { recursive: true, force: true });
  }
}, 30_000);

type Frame = { type: string; method?: string; reqId?: string; payload?: unknown; params?: ContextScanRequest };

async function withContextFixture(run: (fixture: Awaited<ReturnType<typeof makeContextFixture>>) => Promise<void>) {
  const home = await mkdtemp(path.join(realpathSync.native(tmpdir()), 'nbot-context-integration-'));
  const cleanups: Array<() => Promise<unknown> | void> = [];
  vi.stubEnv('NBOT_HOME', home);
  try {
    await run(await makeContextFixture(home, cleanups));
  } finally {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  }
}

async function makeContextFixture(home: string, cleanups: Array<() => Promise<unknown> | void>) {
  const jwtSecret = randomUUID();
  const workerToken = randomUUID();
  const installId = randomUUID();
  const configured = await dispatchDatabaseUrl();
  const databaseUrl = configured === 'pglite://memory' ? `pglite://${path.join(home, 'db')}` : configured;
  const repo = path.join(home, 'repo');
  await mkdir(repo);
  let hub: Awaited<ReturnType<typeof createApp>>;
  let wsUrl: string;
  let worker: ReturnType<typeof createWorkerRuntime> | undefined;
  let peer: WebSocket | undefined;
  const allSockets = new Set<WebSocket>();
  const boot = async () => {
    hub = await createApp({ databaseUrl, jwtSecret, workerToken, masterKey: randomUUID(), logger: false,
      enableBackupScheduler: false, workerGraceMs: 60 });
    wsUrl = (await hub.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
  };
  const stopWorker = async () => {
    peer?.terminate();
    peer = undefined;
    await worker?.stop();
    worker = undefined;
    await vi.waitFor(() => expect(hub.workerHub.isOnline()).toBe(false));
  };
  const closeHub = async () => {
    for (const socket of allSockets) socket.terminate();
    allSockets.clear();
    await hub.close();
  };
  await boot();
  cleanups.push(closeHub, stopWorker);

  const setup = await hub!.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner', payload: {
    username: 'context_owner', displayName: 'Owner', password: `Test-${randomUUID()}`,
  } });
  expect(setup.statusCode).toBe(201);
  const ownerToken: string = setup.json().data.accessToken;
  const ownerId: string = setup.json().data.user.id;
  const request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, token = ownerToken) =>
    hub.app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const invite = await request('POST', '/api/v1/family/invites', { maxUses: 1 });
  const family = await request('POST', '/api/v1/auth/join-invite', { username: 'context_family', displayName: 'Family',
    password: `Test-${randomUUID()}`, inviteCode: invite.json().data.code });
  expect(family.statusCode).toBe(201);
  const familyToken: string = family.json().data.accessToken;

  async function connect(endpoint: string, headers?: Record<string, string>) {
    const ws = new WebSocket(`${wsUrl}${endpoint}`, { headers });
    allSockets.add(ws);
    const frames: Frame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return { ws, frames };
  }
  const client = async (token = ownerToken) => {
    const connection = await connect('/ws/client');
    connection.ws.send(JSON.stringify({ type: 'auth', token }));
    await vi.waitFor(() => expect(connection.frames.some(({ type }) => type === 'ws.connected')).toBe(true));
    return connection.frames;
  };
  const waitRegistration = () => vi.waitFor(() => expect(hub.workerHub.captureCodeContextConnection()).not.toBeNull(), { timeout: 5000 });
  const startWorker = async (contextScanIo?: ContextScanIo) => {
    worker = createWorkerRuntime({ hubWsUrl: `${wsUrl}/ws/worker`, workerToken, nodeKey: 'context-worker', installId,
      nbotHome: path.join(home, 'worker'), authorizedDirs: [repo], reconnectBaseDelayMs: 60_000, runtimes: [],
      ...(contextScanIo ? { contextScanIo } : {}) });
    await worker.start();
    await waitRegistration();
  };
  const startPeer = async (contextProtocol?: 1, id = installId) => {
    const connection = await connect('/ws/worker', { 'x-worker-token': workerToken });
    peer = connection.ws;
    const scans: Array<{ params: ContextScanRequest; respond: (data: unknown) => void }> = [];
    peer.on('message', (raw) => {
      const { method, reqId, params } = JSON.parse(raw.toString()) as Frame;
      if (!reqId) return;
      const respond = (data: unknown) => {
        if (connection.ws.readyState === WebSocket.OPEN) connection.ws.send(JSON.stringify({ type: 'rpc.response', reqId, ok: true, data }));
      };
      if (method === 'code.context_scan' && params) scans.push({ params, respond });
      else if (method === 'projects.sync_dirs') respond({ authorizedDirs: (params as { authorizedDirs?: unknown } | undefined)?.authorizedDirs, authorizationApplied: true });
      else respond({});
    });
    peer.send(JSON.stringify({ type: 'worker.hello', payload: { nodeKey: 'context-worker', installId: id, contextProtocol, authorizationSync: 3 } }));
    await waitRegistration();
    return scans;
  };
  await startWorker();
  const project = await request('POST', '/api/v1/code/projects', { name: 'Context probe', absPath: repo });
  expect(project.statusCode).toBe(201);
  const projectId: string = project.json().data.id;
  const session = async (agentId = 'claude') => {
    const response = await request('POST', '/api/v1/code/sessions', { projectId, agentId, workflowSkill: 'wf-execute' });
    expect(response.statusCode).toBe(201);
    return `/api/v1/code/sessions/${response.json().data.id}/context`;
  };
  const read = async (url: string, scan = false): Promise<CodeSessionContext> => {
    const response = await request(scan ? 'POST' : 'GET', scan ? `${url}/scan` : url);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data;
  };
  const restart = async () => { await stopWorker(); await closeHub(); await boot(); };
  return { home, repo, projectId, ownerId, familyToken, get db() { return hub.dbContext; }, request, session,
    read, client, stopWorker, startWorker, startPeer, restart };
}

it('M3-A/C 真实扫描分清三种关系和时点，换端、离线和 Hub 重启仍读取同一次结果', async () => {
  await withContextFixture(async (f) => {
    const url = await f.session();
    const codex = await f.session('codex');
    const one = await f.client();
    const two = await f.client();
    const family = await f.client(f.familyToken);
    const synthetic = `private fixture ${randomUUID()}`;
    const agents = path.join(f.repo, 'AGENTS.md');
    await writeFile(agents, `- 提交前必须运行检查\n- 必须保留日志\n- 生产代码不得保留调试打印\n${synthetic}`);
    await writeFile(path.join(f.repo, 'CLAUDE.md'), '- Run checks before committing\n- Do not retain logs');
    const modified = new Date('2022-01-01T00:00:00.000Z');
    await utimes(agents, modified, modified);
    expect(await f.read(url)).toMatchObject({ source: 'none', snapshot: null });
    expect((await f.request('GET', url, undefined, f.familyToken)).statusCode).toBe(403);
    expect((await f.request('POST', `${url}/scan`, undefined, f.familyToken)).statusCode).toBe(403);
    const fresh = await f.read(url, true);
    expect(fresh).toMatchObject({ source: 'fresh', workerState: 'online', workdirKind: 'project', failure: null });
    expect(fresh.snapshot?.relations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'duplicate', topic: 'precommit_check', scope: 'agent', preferredId: null }),
      expect.objectContaining({ kind: 'possible_conflict', topic: 'log_retention', basis: 'external_priority_unverified', preferredId: null }),
      expect.objectContaining({ kind: 'overrides', topic: 'log_retention', rightId: 'builtin.general', preferredId: 'rule:AGENTS.md' }),
    ]));
    const agentRule = fresh.snapshot!.files.find(({ id }) => id === 'rule:AGENTS.md')!;
    expect(agentRule).toMatchObject({ fileMtime: modified.toISOString(), read: { purpose: 'scan' }, externalReadAt: null });
    expect(agentRule.read!.lastReadAt).not.toBe(agentRule.fileMtime);
    expect(agentRule.read!.lastReadAt <= fresh.snapshot!.lastScannedAt).toBe(true);
    expect(fresh.snapshot!.files).toContainEqual(expect.objectContaining({ id: 'rule:CLAUDE.md', externalReadAt: null }));
    expect(fresh.addons).toContainEqual(expect.objectContaining({ id: 'project.hint:agents', read: null }));
    expect(fresh.addons.map(({ id }) => id)).not.toContain('project.hint:claude');
    expect((await f.read(codex, true)).snapshot!.relations.filter(({ scope }) => scope === 'agent')).toEqual([]);

    for (const frames of [one, two]) await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ type: 'code.context.changed',
      payload: { sessionId: fresh.sessionId, scopeKey: fresh.scopeKey, change: 'scanned' } })));
    expect(family.filter(({ type }) => type === 'code.context.changed')).toEqual([]);
    const stored = await f.db.query('SELECT snapshot,read_evidence FROM code_session_context_cache WHERE code_session_id=$1', [fresh.sessionId]);
    const observed = JSON.stringify([fresh, stored, one.filter(({ type }) => type === 'code.context.changed')]);
    expect(observed).not.toContain(synthetic);
    expect(observed).not.toContain(JSON.stringify(f.repo).slice(1, -1));
    await f.restart();
    expect(await f.read(url)).toMatchObject({ source: 'cache', workerState: 'offline', snapshot: fresh.snapshot });
    expect(await f.read(url, true)).toMatchObject({ source: 'cache', failure: 'WORKER_OFFLINE', snapshot: fresh.snapshot });
    await f.startWorker();
    const refreshed = await f.read(url, true);
    expect(refreshed.snapshot!.lastScannedAt > fresh.snapshot!.lastScannedAt).toBe(true);
    expect(refreshed.snapshot!.files[0].read!.lastReadAt >= agentRule.read!.lastReadAt).toBe(true);
  });
}, 60_000);

it('M3-A 未知日志对象只记部分未检查，经 Hub 缓存回读不产生错误冲突', async () => {
  await withContextFixture(async (f) => {
    const url = await f.session();
    await writeFile(path.join(f.repo, 'AGENTS.md'), '- 必须保留应用日志\n');
    await writeFile(path.join(f.repo, 'CLAUDE.md'), '- 严禁保留错误日志\n');
    const fresh = await f.read(url, true);
    expect(fresh.snapshot?.coverage).toBe('partial');
    expect(fresh.snapshot?.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);
    expect(fresh.snapshot?.skipped).toEqual(expect.arrayContaining([
      { relativePath: 'AGENTS.md', reason: 'unknown_scope' },
      { relativePath: 'CLAUDE.md', reason: 'unknown_scope' },
    ]));
    await f.restart();
    const cached = await f.read(url);
    expect(cached).toMatchObject({ source: 'cache', workerState: 'offline' });
    expect(cached.snapshot?.coverage).toBe('partial');
    expect(cached.snapshot?.relations.filter((relation) => relation.topic === 'log_retention')).toEqual([]);
    expect(cached.snapshot?.skipped).toEqual(expect.arrayContaining([
      { relativePath: 'AGENTS.md', reason: 'unknown_scope' },
      { relativePath: 'CLAUDE.md', reason: 'unknown_scope' },
    ]));
  });
}, 60_000);

it('扫描遵守 worktree、链接和预算，并在范围或授权变化后隔离旧缓存', async () => {
  await withContextFixture(async (f) => {
    const url = await f.session();
    const first = await f.read(url, true);
    const worktree = path.join(f.repo, 'other-worktree');
    const other = path.join(f.home, 'outside');
    const outside = path.join(other, 'escaped.md');
    await mkdir(path.join(worktree, '.agents', 'rules'), { recursive: true });
    await mkdir(path.join(worktree, '.cursor'), { recursive: true });
    await mkdir(other);
    await writeFile(outside, 'Private external rule');
    await symlink(other, path.join(worktree, '.cursor', 'rules'), process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(outside, path.join(worktree, '.agents', 'rules', 'link.md'), 'file');
    await writeFile(path.join(worktree, 'AGENTS.md'), '- Run checks before committing');
    await writeFile(path.join(worktree, '.agents', 'rules', 'large.md'), Buffer.alloc(65_537, 32));
    await writeFile(path.join(worktree, '.agents', 'rules', 'sk-fixtureonly.md'), 'Noise');
    for (let i = 0; i < 105; i++) await writeFile(path.join(worktree, '.agents', 'rules', `rule-${String(i).padStart(3, '0')}.txt`), '- Run checks before committing');
    await f.db.query("UPDATE code_sessions SET worktree_path=$2, worktree_status='ready' WHERE id=$1", [first.sessionId, worktree]);
    expect(await f.read(url)).toMatchObject({ source: 'none', workdirKind: 'worktree', snapshot: null });
    const newScope = await f.read(url, true);
    expect(newScope.scopeKey).not.toBe(first.scopeKey);
    expect(newScope).toMatchObject({ source: 'fresh', snapshot: { coverage: 'partial', skipped: expect.arrayContaining([
      { relativePath: '.cursor/rules', reason: 'linked' },
      { relativePath: '.agents/rules/link.md', reason: 'linked' },
      { relativePath: '.agents/rules/large.md', reason: 'oversize' },
      { relativePath: null, reason: 'budget' },
    ]) } });
    expect(newScope.snapshot!.files.length).toBeLessThanOrEqual(100);
    expect(newScope.snapshot!.relations).toHaveLength(120);
    expect(JSON.stringify(newScope)).not.toMatch(/escaped\.md|fixtureonly|Private external rule/);
    await f.db.query("UPDATE code_sessions SET agent_id='codex' WHERE id=$1", [first.sessionId]);
    expect(await f.read(url)).toMatchObject({ scopeKey: newScope.scopeKey, snapshot: null });
    await f.db.query('UPDATE code_sessions SET worktree_path=$2 WHERE id=$1', [first.sessionId, other]);
    const forbidden = await f.request('POST', `${url}/scan`);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('CONTEXT_DIR_FORBIDDEN');
    expect(await f.read(url)).toMatchObject({ source: 'none', snapshot: null, failure: 'CONTEXT_DIR_FORBIDDEN' });
  });
}, 60_000);

it('迟到、跨连接、超限或撤权后的 RPC 无法覆盖快照', async () => {
  await withContextFixture(async (f) => {
    const url = await f.session();
    const original = await f.read(url, true);
    await f.stopWorker();
    const legacy = await f.startPeer();
    expect(await f.read(url, true)).toMatchObject({ failure: 'CONTEXT_UNSUPPORTED', snapshot: original.snapshot });
    expect(legacy).toEqual([]);
    await f.stopWorker();
    await f.startPeer(1, randomUUID());
    expect(await f.read(url, true)).toMatchObject({ failure: 'WORKER_INSTALL_MISMATCH', snapshot: original.snapshot });
    await f.stopWorker();
    const calls = await f.startPeer(1);
    const waitCall = async (count: number) => {
      await vi.waitFor(() => expect(calls).toHaveLength(count));
      return calls.at(-1)!;
    };
    const scan = () => f.request('POST', `${url}/scan`);
    const response = ({ scopeKey, scanGeneration }: ContextScanRequest, summary: unknown) => ({ v: 1, scopeKey, scanGeneration, summary });
    const busy = scan();
    const firstCall = await waitCall(1);
    expect(firstCall.params.cwd).toBe(f.repo);
    expect((await scan()).json().error.code).toBe('CONTEXT_SCAN_IN_PROGRESS');
    firstCall.respond(response(firstCall.params, { ...original.snapshot, unexpected: 'x'.repeat(130 * 1024) }));
    expect((await busy).json().data).toMatchObject({ failure: 'CONTEXT_UNSUPPORTED', snapshot: original.snapshot });
    const badGeneration = scan();
    const secondCall = await waitCall(2);
    secondCall.respond(response(firstCall.params, original.snapshot));
    expect((await badGeneration).json().error.code).toBe('CONTEXT_SCOPE_CHANGED');
    expect((await f.read(url)).snapshot).toEqual(original.snapshot);
    const changed = scan();
    const thirdCall = await waitCall(3);
    await f.db.query("UPDATE code_sessions SET workflow_mode='native' WHERE id=$1", [original.sessionId]);
    thirdCall.respond(response(thirdCall.params, original.snapshot));
    expect((await changed).json().error.code).toBe('CONTEXT_SCOPE_CHANGED');
    expect((await f.read(url)).snapshot).toBeNull();

    const revoked = scan();
    const fourthCall = await waitCall(4);
    await f.db.query('UPDATE users SET token_version=token_version+1 WHERE id=$1', [f.ownerId]);
    fourthCall.respond(response(fourthCall.params, original.snapshot));
    expect((await revoked).statusCode).toBe(401);
    expect(await f.db.query('SELECT snapshot FROM code_session_context_cache WHERE code_session_id=$1', [original.sessionId])).toEqual([{ snapshot: null }]);
  });
}, 60_000);

it('A9 慢目录超过 5 秒返回 CONTEXT_SCAN_TIMEOUT，保留旧扫描时间与旧缓存', async () => {
  await withContextFixture(async (f) => {
    await mkdir(path.join(f.repo, '.agents', 'rules'), { recursive: true });
    await writeFile(path.join(f.repo, '.agents', 'rules', 'rule.md'), '- 提交前必须运行检查\n');
    const url = await f.session();
    const first = await f.read(url, true);
    expect(first.source).toBe('fresh');
    const oldTime = first.snapshot!.lastScannedAt;
    await f.stopWorker();
    const base = createContextScanIo();
    let delayed = false;
    const slowIo: ContextScanIo = {
      ...base,
      opendir: async (target) => {
        if (!delayed && target.includes(`${path.sep}.agents${path.sep}rules`)) {
          delayed = true;
          await new Promise((resolve) => setTimeout(resolve, 5_150));
        }
        return base.opendir(target);
      },
    };
    await f.startWorker(slowIo);
    const timeout = await f.read(url, true);
    expect(timeout).toMatchObject({ source: 'cache', failure: 'CONTEXT_SCAN_TIMEOUT', snapshot: { lastScannedAt: oldTime } });
    expect(timeout.snapshot!.lastScannedAt).toBe(oldTime);
    const [row] = await f.db.query<{ last_scanned_at: string | Date | null; last_failure_code: string | null }>(
      'SELECT last_scanned_at,last_failure_code FROM code_session_context_cache WHERE code_session_id=$1', [first.sessionId]);
    expect(row?.last_failure_code).toBe('CONTEXT_SCAN_TIMEOUT');
    expect(new Date(row!.last_scanned_at!).toISOString()).toBe(oldTime);
    const recovered = await f.read(url, true);
    expect(recovered).toMatchObject({ source: 'fresh', failure: null });
    expect(recovered.snapshot!.lastScannedAt > oldTime).toBe(true);
  });
}, 60_000);
