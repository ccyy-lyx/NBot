import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { CodeAttentionEventDto, CodeAttentionGroupDto, CodeAttentionListDto } from '@nbot/shared';
import { createDbContext } from '../src/db/index.js';
import { recordRunAttention } from '../src/services/codeAttention.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);

function percentile(sorted: number[], fraction: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index]!;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * 隔离测试时钟接缝：仅在本测试新建的一次性 PostgreSQL 测试库安装 test_clock schema，
 * 通过库级 search_path 让实际业务 SQL 的 NOW()/clock_timestamp() 读取可控时间。
 * 不改动产品代码或真实业务写入路径；测试结束由 dispatchDatabase 清理整库。
 */
async function installIsolatedTestClock(databaseUrl: string, initialIso: string) {
  const setup = new pg.Client({ connectionString: databaseUrl });
  await setup.connect();
  try {
    const [dbRow] = (await setup.query<{ name: string }>('SELECT current_database() AS name')).rows;
    const databaseName = dbRow!.name;
    if (!/^[a-z0-9_]+$/.test(databaseName)) throw new Error(`unexpected test database name: ${databaseName}`);
    await setup.query('CREATE SCHEMA test_clock');
    await setup.query(`CREATE TABLE test_clock.clock_state (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      clock_value TIMESTAMPTZ NOT NULL
    )`);
    await setup.query('INSERT INTO test_clock.clock_state (clock_value) VALUES ($1::timestamptz)', [initialIso]);
    await setup.query(`CREATE FUNCTION test_clock.now() RETURNS TIMESTAMPTZ LANGUAGE sql VOLATILE
      AS $$ SELECT clock_value FROM test_clock.clock_state WHERE singleton $$`);
    await setup.query(`CREATE FUNCTION test_clock.clock_timestamp() RETURNS TIMESTAMPTZ LANGUAGE sql VOLATILE
      AS $$ SELECT clock_value FROM test_clock.clock_state WHERE singleton $$`);
    await setup.query(`ALTER DATABASE "${databaseName}" SET search_path = test_clock, public, pg_catalog`);
  } finally {
    await setup.end();
  }
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  return {
    async set(iso: string) {
      await client.query('UPDATE test_clock.clock_state SET clock_value = $1::timestamptz WHERE singleton', [iso]);
    },
    async read() {
      const [row] = (await client.query<{ value: string }>(
        'SELECT clock_value::text AS value FROM test_clock.clock_state WHERE singleton'
      )).rows;
      return row!.value;
    },
    async close() { await client.end(); },
  };
}

type PerfRunFrame = {
  sessionId: string; clientMsgId: string; runId: string;
  dispatchSeq: string; stopEpoch: string; receiptStoreId: string;
};

type PerfWorkerFrame = {
  type?: string; reqId?: string; method?: string; payload?: Record<string, unknown>;
};

/** 回环真实 Worker 协议客户端：注册后接收 code.run_turn 并由真实上行帧驱动运行状态机。 */
async function connectPerfWorker(
  address: string, workerToken: string,
  options: { projectPath: string; receiptStoreId: string; installId: string; nodeKey: string },
) {
  const ws = new WebSocket(`${address}/ws/worker`, { headers: { 'x-worker-token': workerToken } });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const pendingTurns = new Map<string, (payload: Record<string, unknown>) => void>();
  const pendingAcks = new Map<string, () => void>();
  let autoResponder: ((payload: Record<string, unknown>) => boolean) | null = null;
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as PerfWorkerFrame;
    if (frame.reqId) {
      const data = frame.method === 'projects.sync_dirs'
        ? { authorizedDirs: [options.projectPath], authorizationApplied: true } : {};
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
      }
      return;
    }
    if (frame.type === 'code.run_turn' && typeof frame.payload?.clientMsgId === 'string') {
      if (autoResponder?.(frame.payload)) return;
      const waiter = pendingTurns.get(frame.payload.clientMsgId);
      if (waiter) { pendingTurns.delete(frame.payload.clientMsgId); waiter(frame.payload); }
      return;
    }
    if (frame.type === 'code.stream_ack' && typeof frame.payload?.eventId === 'string') {
      const waiter = pendingAcks.get(frame.payload.eventId);
      if (waiter) { pendingAcks.delete(frame.payload.eventId); waiter(); }
      return;
    }
    if (frame.type === 'code.abort_session' && frame.payload && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'code.abort_ack',
        payload: {
          sessionId: frame.payload.sessionId, stopEpoch: frame.payload.stopEpoch,
          receiptStoreId: options.receiptStoreId,
        },
      }));
    }
  });
  const send = (type: string, payload: Record<string, unknown>) => {
    if (ws.readyState !== WebSocket.OPEN) throw new Error('perf worker socket is not open');
    ws.send(JSON.stringify({ type, payload }));
  };
  const waitRunTurn = (clientMsgId: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => { pendingTurns.delete(clientMsgId); reject(new Error(`run_turn timeout ${clientMsgId}`)); }, 15_000);
    pendingTurns.set(clientMsgId, (payload) => { clearTimeout(timer); resolve(payload); });
  });
  const waitStreamAck = (eventId: string) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { pendingAcks.delete(eventId); reject(new Error(`stream_ack timeout ${eventId}`)); }, 15_000);
    pendingAcks.set(eventId, () => { clearTimeout(timer); resolve(); });
  });
  send('worker.hello', {
    installId: options.installId, nodeKey: options.nodeKey, agents: { codex: { ready: true } },
    dispatchProtocol: 1, receiptStoreId: options.receiptStoreId, authorizationSync: 3,
  });
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    send('worker.heartbeat', { nodeKey: options.nodeKey, agents: { codex: { ready: true } } });
  }, 5_000);
  return {
    ws, send, waitRunTurn, waitStreamAck,
    setAutoResponder(handler: ((payload: Record<string, unknown>) => boolean) | null) { autoResponder = handler; },
    close() { clearInterval(heartbeat); ws.terminate(); },
  };
}

type ReferenceEventRow = {
  id: string; sessionId: string; kind: string; sourceId: string | null;
  occurredAtMs: number; read: boolean; ignored: boolean; settled: boolean;
  approvalStatus: string | null; questionStatus: string | null;
  archivedAt: Date | null; archivedThrough: Date | null;
};
type ReferenceGroup = {
  anchorId: string; sessionId: string; kind: string;
  firstAtMs: number; lastAtMs: number; sourceCount: number; unreadCount: number;
  members: Array<{ id: string; occurredAtMs: number; read: boolean }>;
};
const RECENT_KIND_SET = new Set(['failed', 'disconnected', 'aborted', 'root_completed']);
const RECENT_WINDOW_MS = 168 * 60 * 60 * 1000;
const GROUP_WINDOW_MS = 10 * 60 * 1000;

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 独立参考算法：只读权威事件/来源表，在测试侧重算分组、排序、未读与视图。 */
function buildReferenceAttention(rows: ReferenceEventRow[], nowMs: number) {
  const visible = (row: ReferenceEventRow) => !row.archivedAt &&
    (!row.archivedThrough || row.occurredAtMs > row.archivedThrough.getTime());
  const active = (row: ReferenceEventRow) => {
    if (row.settled || !visible(row)) return false;
    if (row.kind === 'approval') return row.approvalStatus === 'pending';
    if (row.kind === 'question') return row.questionStatus === 'pending';
    return row.occurredAtMs > nowMs - RECENT_WINDOW_MS;
  };
  const activeRows = rows.filter(active);
  const partitions = new Map<string, ReferenceEventRow[]>();
  for (const row of activeRows) {
    if (!RECENT_KIND_SET.has(row.kind) || row.ignored) continue;
    const key = `${row.sessionId}:${row.kind}`;
    const list = partitions.get(key) ?? [];
    list.push(row);
    partitions.set(key, list);
  }
  const groups: ReferenceGroup[] = [];
  for (const list of partitions.values()) {
    list.sort((left, right) => left.occurredAtMs - right.occurredAtMs || compareIds(left.id, right.id));
    let current: ReferenceGroup | null = null;
    for (const row of list) {
      if (!current || row.occurredAtMs > current.firstAtMs + GROUP_WINDOW_MS) {
        current = {
          anchorId: row.id, sessionId: row.sessionId, kind: row.kind,
          firstAtMs: row.occurredAtMs, lastAtMs: row.occurredAtMs, sourceCount: 1,
          unreadCount: row.read ? 0 : 1,
          members: [{ id: row.id, occurredAtMs: row.occurredAtMs, read: row.read }],
        };
        groups.push(current);
      } else {
        current.lastAtMs = row.occurredAtMs;
        current.sourceCount += 1;
        if (!row.read) current.unreadCount += 1;
        current.members.push({ id: row.id, occurredAtMs: row.occurredAtMs, read: row.read });
      }
    }
  }
  groups.sort((left, right) => right.lastAtMs - left.lastAtMs || compareIds(right.anchorId, left.anchorId));
  const activePending = activeRows.filter((row) => row.kind === 'approval' || row.kind === 'question');
  const pendingRows = activePending.filter((row) => !row.ignored)
    .sort((left, right) => right.occurredAtMs - left.occurredAtMs || compareIds(right.id, left.id));
  const ignoredRows = activeRows.filter((row) => row.ignored)
    .sort((left, right) => right.occurredAtMs - left.occurredAtMs || compareIds(right.id, left.id));
  const pendingUnread = pendingRows.filter((row) => !row.read).length;
  const ignoredPending = activePending.filter((row) => row.ignored).length;
  const recentUnread = activeRows.filter((row) => RECENT_KIND_SET.has(row.kind) && !row.ignored && !row.read).length;
  return {
    groups, pendingRows, ignoredRows,
    counts: {
      unreadCount: pendingUnread + recentUnread,
      pendingCount: activePending.length,
      ignoredPendingCount: ignoredPending,
    },
  };
}

function parseExplainPlan(plan: string) {
  const lines = plan.split('\n');
  const nodes = lines.filter((line) => line.includes('(cost=')).map((line) => {
    const actual = /\(actual time=[\d.]+\.\.([\d.]+) rows=(\d+) loops=(\d+)\)/.exec(line);
    return {
      node: line.trim(),
      actualRows: actual ? Number(actual[2]) : null,
      loops: actual ? Number(actual[3]) : null,
    };
  });
  return {
    nodes,
    buffers: lines.filter((line) => line.includes('Buffers:')).map((line) => line.trim()),
    planningMs: /Planning Time: ([\d.]+) ms/.exec(plan)?.[1] ?? null,
    executionMs: /Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? null,
  };
}

describe('S13 收件箱分组性能与执行计划（隔离 PostgreSQL 16.13）', () => {
  it.runIf(hasPostgres)(
    '5,000 与 10,000 条高密单分区/多会话多类别分布：真实查询索引限页 p50/p95、EXPLAIN、冷重建、追加与到期',
    async () => {
      const summary: Array<Record<string, unknown>> = [];
      const version = await (async () => {
        const db = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
        try {
          const [row] = await db.query<{ server_version: string }>('SHOW server_version');
          return row?.server_version ?? 'unknown';
        } finally {
          await db.close();
        }
      })();

      for (const profile of ['dense', 'mixed'] as const) {
        for (const total of [5_000, 10_000]) {
          const home = await mkdtemp(path.join(os.tmpdir(), 'nbot-s13-perf-'));
          vi.stubEnv('NBOT_HOME', home);
          const databaseUrl = await dispatchDatabaseUrl();
          const bundle = await createApp({
            databaseUrl,
            logger: false,
            jwtSecret: randomUUID(),
            masterKey: randomUUID(),
            enableBackupScheduler: false,
          });
          try {
            const db = bundle.dbContext;
            const setup = await bundle.app.inject({
              method: 'POST', url: '/api/v1/auth/setup-owner',
              payload: { username: `perf_${profile}_${total}`, displayName: 'Perf', password: `Test-${randomUUID()}` },
            });
            expect(setup.statusCode).toBe(201);
            const token = setup.json().data.accessToken as string;
            const ownerId = setup.json().data.user.id as string;
            const auth = { authorization: `Bearer ${token}` };

            const [node] = await db.query<{ id: string }>(
              `INSERT INTO worker_nodes (node_key, hostname, platform)
               VALUES ($1, 'local', 'linux') RETURNING id`, [`perf-${profile}-${total}`]);
            const [project] = await db.query<{ id: string }>(
              `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
               VALUES ($1, $2, $3) RETURNING id`, [node!.id, `perf-${profile}`, `C:/perf/${profile}`]);
            const sessionCount = profile === 'dense' ? 1 : 5;
            const sessions: string[] = [];
            for (let index = 0; index < sessionCount; index += 1) {
              const [session] = await db.query<{ id: string }>(
                `INSERT INTO code_sessions (project_id, agent_id, title)
                 VALUES ($1, 'codex', $2) RETURNING id`, [project!.id, `perf-${profile}-${index}`]);
              sessions.push(session!.id);
            }

            // P 为待办提问（其中 20% 被忽略、25% 已读），其余 R 为最近动态来源；总量严格等于 5,000/10,000。
            const pendingCount = Math.floor(total / 10);
            const recentCount = total - pendingCount;
            const questionSession = sessions[0]!;
            await db.query(
              `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
               SELECT $1, 'perf-q-' || g::text, 'perf', '[]'::jsonb, 'pending',
                 NOW() - ((g % 24) * INTERVAL '1 hour')
               FROM generate_series(1, $2::int) g`, [questionSession, pendingCount]);
            await db.query(
              `WITH qs AS (
                 SELECT id, created_at, ROW_NUMBER() OVER (ORDER BY req_id) AS rn
                 FROM code_questions WHERE req_id LIKE 'perf-q-%'
               )
               INSERT INTO code_attention_events
                 (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, read_at, ignored_at)
               SELECT $1, $2, 'question', 'question:' || id::text, id, created_at,
                 CASE WHEN rn % 4 = 0 THEN NOW() - INTERVAL '1 hour' END,
                 CASE WHEN rn % 5 = 0 THEN NOW() - INTERVAL '2 hours' END
               FROM qs`, [ownerId, questionSession]);

            if (profile === 'dense') {
              // 单一会话单一类型高密分区：每 50 条落在同一 10 分钟组内（间隔 11 秒，组间隔 12 分钟），共 recentCount/50 组。
              await db.query(
                `WITH base AS (SELECT NOW() - INTERVAL '6 days' AS t0)
                 INSERT INTO code_attention_events
                   (owner_user_id, code_session_id, kind, source_key, occurred_at, read_at)
                 SELECT $1, $2, 'failed', 'perf-dense:' || g::text,
                   base.t0 + (((g - 1) / 50) * INTERVAL '12 minutes') + (((g - 1) % 50) * INTERVAL '11 seconds'),
                   CASE WHEN g % 3 = 0 THEN base.t0 + (((g - 1) / 50) * INTERVAL '12 minutes') END
                 FROM generate_series(1, $3::int) g CROSS JOIN base`,
                [ownerId, sessions[0]!, recentCount]
              );
            } else {
              // 多会话(5)×多类别(4)共 20 个分区：每 15 分钟一条，严格超过 10 分钟窗口，各自成组。
              const kinds = ['failed', 'disconnected', 'aborted', 'root_completed'];
              await db.query(
                `WITH base AS (SELECT NOW() - INTERVAL '6 days 12 hours' AS t0)
                 INSERT INTO code_attention_events
                   (owner_user_id, code_session_id, kind, source_key, occurred_at, read_at)
                 SELECT $1, ($2::uuid[])[1 + ((g - 1) % 5)],
                   ($3::text[])[1 + ((((g - 1) / 5) % 4)::int)],
                   'perf-mixed:' || g::text,
                   base.t0 + (((g - 1) / 20) * INTERVAL '15 minutes') + (((g - 1) % 20) * INTERVAL '1 second'),
                   CASE WHEN g % 3 = 0 THEN base.t0 + (((g - 1) / 20) * INTERVAL '15 minutes') END
                 FROM generate_series(1, $4::int) g CROSS JOIN base`,
                [ownerId, sessions, kinds, recentCount]
              );
            }
            const expectedGroups = profile === 'dense' ? recentCount / 50 : recentCount;
            expect(await db.query('SELECT count(*)::int AS count FROM code_attention_events'))
              .toEqual([{ count: total }]);

            const get = async (query: string) => {
              const response = await bundle.app.inject({
                method: 'GET', url: `/api/v1/code/attention${query}`, headers: auth,
              });
              expect(response.statusCode, response.body).toBe(200);
              return response.json().data;
            };
            const capture = async <T>(work: () => Promise<T>) => {
              const queries: Array<{ sql: string; params?: unknown[] }> = [];
              const original = bundle.dbContext.withTransaction.bind(bundle.dbContext);
              const spy = vi.spyOn(bundle.dbContext, 'withTransaction').mockImplementation(function patched(transactionWork) {
                return original((tx) => transactionWork({
                  ...tx,
                  query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
                    queries.push({ sql, params });
                    return tx.query<R>(sql, params);
                  },
                }));
              });
              try {
                const result = await work();
                return { result, queries };
              } finally {
                spy.mockRestore();
              }
            };
            const explainQueries = async (
              label: string,
              queries: Array<{ sql: string; params?: unknown[] }>,
              predicate: (sql: string) => boolean
            ) => {
              const matching = queries.filter(({ sql }) => predicate(sql));
              expect(matching.length, `${profile}/${total} missing captured SQL for ${label}`).toBeGreaterThan(0);
              const statements: Array<{ label: string; sql: string; plan: string }> = [];
              for (const [index, candidate] of matching.entries()) {
                const rows = await db.query<{ 'QUERY PLAN': string }>(
                  `EXPLAIN (ANALYZE, BUFFERS) ${candidate.sql}`, candidate.params
                );
                const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
                statements.push({ label: `${label}#${index}`, sql: candidate.sql, plan });
              }
              return statements;
            };
            const measure = async (work: () => Promise<unknown>, iterations = 25) => {
              for (let index = 0; index < 2; index += 1) await work();
              const samples: number[] = [];
              for (let index = 0; index < iterations; index += 1) {
                const started = performance.now();
                await work();
                samples.push(performance.now() - started);
              }
              const sorted = samples.slice().sort((left, right) => left - right);
              return {
                iterations,
                p50Ms: round(percentile(sorted, 0.5)),
                p95Ms: round(percentile(sorted, 0.95)),
                minMs: round(sorted[0]!),
                maxMs: round(sorted[sorted.length - 1]!),
              };
            };

            // 首次读取触发冷重建（无整理状态→全量重算分组与计数）。
            const coldStarted = performance.now();
            const firstList = await get('?view=all&limit=30') as CodeAttentionListDto;
            const coldRebuildMs = round(performance.now() - coldStarted);
            expect(firstList.recent).toHaveLength(30);
            expect(firstList.recent[0]?.sourceCount).toBe(profile === 'dense' ? 50 : 1);
            expect(firstList.recent[0]?.items.length).toBe(profile === 'dense' ? 30 : 1);
            expect(firstList.pending).toHaveLength(30);
            expect(firstList.ignored).toHaveLength(30);

            // 独立核对分组数量、未读与待办计数。
            const [groupStats] = await db.query<{ groups: number; min_count: string; max_count: string }>(
              `SELECT count(*)::int AS groups, min(source_count)::text AS min_count, max(source_count)::text AS max_count
                 FROM code_attention_recent_groups WHERE owner_user_id = $1`, [ownerId]);
            expect(groupStats).toEqual({
              groups: expectedGroups,
              min_count: profile === 'dense' ? '50' : '1',
              max_count: profile === 'dense' ? '50' : '1',
            });
            const [expectedCounts] = await db.query<{
              pending_unread: number; pending: number; ignored_pending: number; recent_unread: number;
            }>(`SELECT
                (SELECT count(*)::int FROM code_attention_events WHERE owner_user_id = $1 AND kind = 'question'
                   AND settled_at IS NULL AND read_at IS NULL AND ignored_at IS NULL) AS pending_unread,
                (SELECT count(*)::int FROM code_attention_events WHERE owner_user_id = $1 AND kind = 'question'
                   AND settled_at IS NULL) AS pending,
                (SELECT count(*)::int FROM code_attention_events WHERE owner_user_id = $1 AND kind = 'question'
                   AND settled_at IS NULL AND ignored_at IS NOT NULL) AS ignored_pending,
                (SELECT count(*)::int FROM code_attention_events WHERE owner_user_id = $1 AND kind <> 'question'
                   AND settled_at IS NULL AND read_at IS NULL AND ignored_at IS NULL) AS recent_unread`,
            [ownerId]);
            expect(firstList.counts).toEqual({
              pendingCount: expectedCounts!.pending,
              ignoredPendingCount: expectedCounts!.ignored_pending,
              unreadCount: expectedCounts!.pending_unread + expectedCounts!.recent_unread,
            });
            await db.exec(`ANALYZE code_attention_events; ANALYZE code_attention_recent_groups;
              ANALYZE code_attention_group_cache_meta; ANALYZE code_questions; ANALYZE code_sessions;
              ANALYZE authorized_projects`);

            const revision = firstList.revision;
            const firstGroup = firstList.recent[0]!;
            const recentPage1 = await get('?view=recent&limit=30') as CodeAttentionListDto;
            expect(recentPage1.recent).toHaveLength(30);
            const recentCursor = recentPage1.nextCursor!;
            expect(recentCursor).toBeTruthy();
            const recentPage2 = await get(`?view=recent&limit=30&cursor=${encodeURIComponent(recentCursor)}`) as CodeAttentionListDto;
            expect(recentPage2.recent).toHaveLength(30);
            expect(new Set([...recentPage1.recent, ...recentPage2.recent].map(({ id }) => id)).size).toBe(60);
            const pendingPage1 = await get('?view=pending&limit=30') as CodeAttentionListDto;
            expect(pendingPage1.pending).toHaveLength(30);
            const pendingCursor = pendingPage1.nextCursor!;
            expect(pendingCursor).toBeTruthy();
            const ignoredPage1 = await get('?view=ignored&limit=30') as CodeAttentionListDto;
            expect(ignoredPage1.ignored).toHaveLength(30);
            const ignoredCursor = ignoredPage1.nextCursor!;
            expect(ignoredCursor).toBeTruthy();
            const groupPage1 = await get(`/groups/${firstGroup.id}?revision=${revision}&limit=30`) as CodeAttentionGroupDto;
            expect(groupPage1.items).toHaveLength(profile === 'dense' ? 30 : 1);
            const groupCursor = groupPage1.cursor;

            const timings: Record<string, unknown> = {
              listAllFirstPage: await measure(() => get('?view=all&limit=30')),
              listRecentFirstPage: await measure(() => get('?view=recent&limit=30')),
              listRecentNextPage: await measure(() =>
                get(`?view=recent&limit=30&cursor=${encodeURIComponent(recentCursor)}`)),
              listPendingFirstPage: await measure(() => get('?view=pending&limit=30')),
              listPendingNextPage: await measure(() =>
                get(`?view=pending&limit=30&cursor=${encodeURIComponent(pendingCursor)}`)),
              listIgnoredFirstPage: await measure(() => get('?view=ignored&limit=30')),
              listIgnoredNextPage: await measure(() =>
                get(`?view=ignored&limit=30&cursor=${encodeURIComponent(ignoredCursor)}`)),
              counts: await measure(() => get('/counts')),
              groupDetailFirstPage: await measure(() =>
                get(`/groups/${firstGroup.id}?revision=${revision}&limit=30`)),
              ...(groupCursor ? {
                groupDetailNextPage: await measure(() =>
                  get(`/groups/${firstGroup.id}?revision=${revision}&limit=30&cursor=${encodeURIComponent(groupCursor)}`)),
              } : {}),
            };

            // 抓取真实热查询 SQL 并保存 EXPLAIN (ANALYZE, BUFFERS) 执行计划。
            const allCapture = await capture(() => get('?view=all&limit=30'));
            const groupCapture = await capture(() =>
              get(`/groups/${firstGroup.id}?revision=${revision}&limit=30`));
            const countCapture = await capture(() => get('/counts'));
            const plans = [
              ...await explainQueries('list', allCapture.queries, (sql) =>
                sql.includes('FROM code_attention_recent_groups g') && !sql.includes('anchor_id = $3')),
              ...await explainQueries('preview', allCapture.queries, (sql) => sql.includes('CROSS JOIN LATERAL')),
              ...await explainQueries('pending', allCapture.queries, (sql) =>
                sql.includes("e.kind IN ('approval','question') AND e.ignored_at IS NULL") && sql.includes('ORDER BY e.occurred_at DESC')),
              ...await explainQueries('ignored', allCapture.queries, (sql) =>
                sql.includes('e.ignored_at IS NOT NULL') && sql.includes('ORDER BY e.occurred_at DESC')),
              ...await explainQueries('counts', countCapture.queries, (sql) =>
                sql.includes('AS pending_unread') && sql.includes('COUNT(*) AS pending')),
              ...await explainQueries('group-anchor', groupCapture.queries, (sql) =>
                sql.includes('FROM code_attention_recent_groups g') && sql.includes('g.anchor_id = $3')),
              ...await explainQueries('group-items', groupCapture.queries, (sql) =>
                sql.includes('AND (e.occurred_at, e.id) >= ($4::timestamptz, $5::uuid)')),
            ];
            const allPlans = plans.map(({ label, plan }) => `${label}\n${plan}`).join('\n\n');
            expect(allPlans).not.toMatch(/Seq Scan on code_attention_events\b/);
            if (profile === 'mixed') expect(allPlans).not.toMatch(/Seq Scan on code_attention_recent_groups\b/);
            const planByLabel = new Map(plans.map(({ label, plan }) => [label, plan]));
            const denseListPlan = planByLabel.get('list#0') ?? '';
            if (profile === 'dense') {
              // 高密单分区只有 90/180 个小分组，规划器按统计选择 Seq Scan 属合法计划；
              // 仅在小基准且结果/时延断言不变时接受，混合大表仍强制索引以防真实退化。
              expect(expectedGroups).toBeLessThanOrEqual(200);
              expect(denseListPlan).toMatch(/idx_attention_groups_recent|Seq Scan on code_attention_recent_groups/);
              if (denseListPlan.includes('Seq Scan on code_attention_recent_groups')) {
                expect(firstList.recent).toHaveLength(30);
                expect(firstList.recent[0]?.sourceCount).toBe(50);
              }
            } else {
              expect(denseListPlan).toContain('idx_attention_groups_recent');
            }
            expect(planByLabel.get('preview#0')).toMatch(/idx_attention_(active_session|recent_source)/);
            expect(planByLabel.get('pending#0')).toContain('idx_attention_pending_owner');
            expect(planByLabel.get('ignored#0')).toContain('idx_attention_ignored_owner');
            expect(planByLabel.get('counts#0')).toContain('idx_attention_pending_owner');
            expect(planByLabel.get('group-items#0')).toContain('idx_attention_recent_source');
            if (profile === 'mixed') expect(planByLabel.get('group-anchor#0')).toContain('code_attention_recent_groups_pkey');
            for (const [key, metric] of Object.entries(timings)) {
              const p95 = (metric as { p95Ms: number }).p95Ms;
              expect(p95, `${profile}/${total} ${key} p95=${p95}`).toBeLessThan(1_000);
            }
            expect(coldRebuildMs).toBeLessThan(30_000);

            // 普通追加：真实 recordRunAttention 写入口追加最新结局，走增量尾部路径，代号不变。
            const [metaBeforeAppend] = await db.query<{ generation: string; source_revision: string }>(
              `SELECT generation::text AS generation, source_revision::text AS source_revision
                 FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]);
            const appendSeq = 800_000 + total + (profile === 'mixed' ? 1 : 0);
            await db.query(`INSERT INTO code_messages
                (code_session_id, sender_type, content, client_msg_id, dispatch_seq, dispatch_transport_state)
              VALUES ($1, 'owner', 'perf-append', $2, $3, 'invoked')`,
            [sessions[0], randomUUID(), appendSeq]);
            const appendStarted = performance.now();
            const appendChange = await db.withTransaction((tx) =>
              recordRunAttention(tx, sessions[0]!, 'failed', { dispatchSeq: appendSeq, at: new Date().toISOString() }));
            const appendMs = round(performance.now() - appendStarted);
            expect(appendChange).toBeDefined();
            const [metaAfterAppend] = await db.query<{ generation: string; source_revision: string; dirty: boolean }>(
              `SELECT generation::text AS generation, source_revision::text AS source_revision, dirty
                 FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]);
            expect(metaAfterAppend!.generation).toBe(metaBeforeAppend!.generation);
            expect(metaAfterAppend!.dirty).toBe(false);
            expect(metaAfterAppend!.source_revision).toBe(appendChange!.revision);
            expect(await db.query(`SELECT count(*)::int AS count FROM code_attention_recent_groups
              WHERE owner_user_id = $1`, [ownerId])).toEqual([{ count: expectedGroups + 1 }]);

            // 到期：近七天边界来源到期后读路径结清、推进版本并作废旧游标；独立新会话保证尾部追加路径干净。
            const nearExpiry = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 + 3_500);
            const expirySeq = 900_000 + total + (profile === 'mixed' ? 1 : 0);
            const [expirySession] = await db.query<{ id: string }>(
              `INSERT INTO code_sessions (project_id, agent_id, title)
               VALUES ($1, 'codex', $2) RETURNING id`, [project!.id, `perf-expiry-${profile}-${total}`]);
            await db.query(`INSERT INTO code_messages
                (code_session_id, sender_type, content, client_msg_id, dispatch_seq, dispatch_transport_state)
              VALUES ($1, 'owner', 'perf-expiry', $2, $3, 'invoked')`,
            [expirySession!.id, randomUUID(), expirySeq]);
            await db.withTransaction((tx) =>
              recordRunAttention(tx, expirySession!.id, 'aborted', { dispatchSeq: expirySeq, at: nearExpiry.toISOString() }));
            const beforeExpiryList = await get('?view=all&limit=30') as CodeAttentionListDto;
            const expiryPage = await get('?view=recent&limit=1') as CodeAttentionListDto;
            expect(expiryPage.nextCursor).toBeTruthy();
            const expiryRevisionBefore = (await get('/counts')).revision as string;
            expect(expiryRevisionBefore).toBe(beforeExpiryList.revision);
            const waitMs = nearExpiry.getTime() + 7 * 24 * 60 * 60 * 1000 - Date.now() + 250;
            if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
            const expiryStarted = performance.now();
            const expiredCursorResponse = await bundle.app.inject({
              method: 'GET',
              url: `/api/v1/code/attention?view=recent&limit=1&cursor=${encodeURIComponent(expiryPage.nextCursor!)}`,
              headers: auth,
            });
            const expiryRefreshMs = round(performance.now() - expiryStarted);
            expect(expiredCursorResponse.statusCode).toBe(409);
            expect(expiredCursorResponse.json().error.code).toBe('ATTENTION_CURSOR_STALE');
            const afterExpiryCounts = await get('/counts');
            expect(BigInt(afterExpiryCounts.revision)).toBeGreaterThan(BigInt(expiryRevisionBefore));
            expect(await db.query(`SELECT count(*)::int AS count FROM code_attention_events
              WHERE owner_user_id = $1 AND source_key = $2 AND settled_reason = 'expired'`,
            [ownerId, `run:seq:${expirySeq}`])).toEqual([{ count: 1 }]);

            // 大账号单条变化观测：忽略一条动态仅读取固定批次源行与旧分组，复用后续旧锚，不重写无关分区。
            const targetKey = profile === 'dense'
              ? `perf-dense:${Math.floor(expectedGroups / 2) * 50 + 25}`
              : `perf-mixed:${Math.floor(expectedGroups / 2) + 1}`;
            const [ignoreTarget] = await db.query<{ id: string; code_session_id: string; kind: string }>(
              `SELECT id::text AS id, code_session_id::text AS code_session_id, kind
                 FROM code_attention_events WHERE owner_user_id = $1 AND source_key = $2 AND settled_at IS NULL`,
              [ownerId, targetKey]);
            expect(ignoreTarget).toBeDefined();
            const [readTarget] = await db.query<{ id: string }>(
              `SELECT id::text AS id FROM code_attention_events
                WHERE owner_user_id = $1 AND kind = 'question' AND settled_at IS NULL
                  AND ignored_at IS NULL AND read_at IS NULL LIMIT 1`, [ownerId]);
            expect(readTarget).toBeDefined();
            const groupRows = async () => db.query<{
              anchor_id: string; code_session_id: string; kind: string; first_at: string; xmin: string;
            }>(`SELECT anchor_id::text AS anchor_id, code_session_id::text AS code_session_id, kind,
                  first_at::text AS first_at, xmin::text AS xmin
                 FROM code_attention_recent_groups WHERE owner_user_id = $1 ORDER BY anchor_id`, [ownerId]);
            const groupsBefore = await groupRows();
            const [metaBeforeSingle] = await db.query<{ generation: string }>(
              `SELECT generation::text AS generation FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]);
            const appliedQueries: Array<{ sql: string; rows: number }> = [];
            const lockSpans: number[] = [];
            const memorySamples: number[] = [process.memoryUsage().rss];
            const originalWithTx = db.withTransaction.bind(db);
            const txSpy = vi.spyOn(db, 'withTransaction').mockImplementation((work) => {
              let lockStarted: number | null = null;
              return originalWithTx(async (tx) => work({
                ...tx,
                query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
                  if (sql.includes('code_attention_owner_state') && sql.includes('revision = code_attention_owner_state.revision + 1')) {
                    if (lockStarted === null) lockStarted = performance.now();
                  }
                  const result = await tx.query<R>(sql, params);
                  appliedQueries.push({ sql, rows: result.length });
                  memorySamples.push(process.memoryUsage().rss);
                  return result;
                },
              })).finally(() => {
                if (lockStarted !== null) lockSpans.push(performance.now() - lockStarted);
              });
            });
            const ignoreResponsePromise = bundle.app.inject({
              method: 'PATCH', url: '/api/v1/code/attention/events', headers: auth,
              payload: { action: 'ignore', ids: [ignoreTarget!.id] },
            });
            await new Promise((resolve) => setImmediate(resolve));
            const concurrentStarted = performance.now();
            const readResponsePromise = bundle.app.inject({
              method: 'PATCH', url: `/api/v1/code/attention/events/${readTarget!.id}/read`, headers: auth,
            });
            const [ignoreResponse, readResponse] = await Promise.all([ignoreResponsePromise, readResponsePromise]);
            const concurrentWriteLatencyMs = round(performance.now() - concurrentStarted);
            txSpy.mockRestore();
            expect(ignoreResponse.statusCode, ignoreResponse.body).toBe(200);
            expect(readResponse.statusCode, readResponse.body).toBe(200);
            const groupsAfter = await groupRows();
            const afterByAnchor = new Map(groupsAfter.map((row) => [row.anchor_id, row]));
            const beforeByAnchor = new Map(groupsBefore.map((row) => [row.anchor_id, row]));
            const changedAnchors = groupsBefore
              .filter((row) => {
                const next = afterByAnchor.get(row.anchor_id);
                return !next || next.xmin !== row.xmin;
              })
              .map((row) => row.anchor_id);
            const addedAnchors = groupsAfter
              .filter((row) => !beforeByAnchor.has(row.anchor_id))
              .map((row) => row.anchor_id);
            expect(changedAnchors).toHaveLength(1);
            expect(addedAnchors).toHaveLength(0);
            for (const row of groupsBefore) {
              if (row.anchor_id === changedAnchors[0]) continue;
              const next = afterByAnchor.get(row.anchor_id);
              expect(next, `${profile}/${total} unrelated group row rewritten`).toMatchObject({
                code_session_id: row.code_session_id, kind: row.kind, first_at: row.first_at, xmin: row.xmin,
              });
            }
            expect(changedAnchors).toEqual(expect.arrayContaining([expect.any(String)]));
            const [metaAfterSingle] = await db.query<{ generation: string; dirty: boolean }>(
              `SELECT generation::text AS generation, dirty FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]);
            expect(metaAfterSingle).toEqual({ generation: metaBeforeSingle!.generation, dirty: false });
            const partitionSourceQueries = appliedQueries.filter((query) =>
              query.sql.includes('FROM code_attention_events e') &&
              query.sql.includes('ORDER BY e.occurred_at ASC, e.id ASC LIMIT $7'));
            const oldGroupQueries = appliedQueries.filter((query) =>
              query.sql.includes('FROM code_attention_recent_groups') &&
              query.sql.includes('ORDER BY first_at ASC, anchor_id ASC LIMIT $9'));
            expect(partitionSourceQueries.length).toBeLessThanOrEqual(1);
            expect(partitionSourceQueries.every((query) => query.rows <= 100)).toBe(true);
            expect(oldGroupQueries.every((query) => query.rows <= 200)).toBe(true);
            expect(appliedQueries.some((query) => query.sql.includes('ORDER BY e.code_session_id, e.kind, e.occurred_at'))).toBe(false);
            expect(lockSpans.length).toBeGreaterThan(0);
            const lockHoldMs = round(Math.max(...lockSpans));
            expect(lockHoldMs).toBeLessThan(2_000);
            expect(concurrentWriteLatencyMs).toBeLessThan(2_000);
            const memoryPeakBytes = Math.max(...memorySamples);
            const memoryBaselineBytes = memorySamples[0]!;
            const memoryPeakDeltaBytes = memoryPeakBytes - memoryBaselineBytes;
            expect(memorySamples.length).toBeGreaterThan(5);
            expect(memoryPeakDeltaBytes).toBeLessThan(128 * 1024 * 1024);
            const singleChange = {
              profile, totalEvents: total,
              ignoreSourceKey: targetKey,
              affectedPartition: `${ignoreTarget!.code_session_id}:${ignoreTarget!.kind}`,
              sourceQueryCount: partitionSourceQueries.length,
              sourceRowsRead: partitionSourceQueries.reduce((sum, query) => sum + query.rows, 0),
              oldGroupRowsRead: oldGroupQueries.reduce((sum, query) => sum + query.rows, 0),
              rewrittenGroupRows: changedAnchors.length,
              addedGroupRows: addedAnchors.length,
              lockHoldMs,
              lockSpansMs: lockSpans.map(round),
              concurrentWriteLatencyMs,
              memoryBaselineBytes,
              memoryPeakBytes,
              memoryPeakDeltaBytes,
              memorySamples: memorySamples.length,
              queryCount: appliedQueries.length,
            };
            console.log(`[S13][SINGLE-CHANGE] ${JSON.stringify(singleChange)}`);

            const record = {
              profile, totalEvents: total, recentEvents: recentCount, pendingEvents: pendingCount,
              expectedGroups,
              serverVersion: version,
              node: process.version,
              cpu: os.cpus()[0]?.model ?? 'unknown',
              totalMemBytes: os.totalmem(),
              coldRebuildMs,
              appendMs,
              expiryRefreshMs,
              timings,
              plans,
              singleChange,
            };
            summary.push(record);
            if (process.env.NBOT_S13_PERF_OUT) {
              await writeFile(process.env.NBOT_S13_PERF_OUT, JSON.stringify(summary, null, 2), 'utf8');
            }
            console.log(`[S13][PERF] ${JSON.stringify({
              profile, total, expectedGroups, coldRebuildMs, appendMs, expiryRefreshMs, timings,
            })}`);
          } finally {
            await bundle.close();
            vi.unstubAllEnvs();
            await rm(home, { recursive: true, force: true });
          }
        }
      }
      const outputPath = process.env.NBOT_S13_PERF_OUT;
      if (outputPath) await writeFile(outputPath, JSON.stringify(summary, null, 2), 'utf8');
    },
    900_000
  );

  it.runIf(hasPostgres)(
    'M2-ENG-08/M2-BIZ-09 真实 Hub API 与运行状态机入口 5,000/10,000 条：独立参考分组对照、首屏/续页 EXPLAIN、冷重建、单条改动、追加、到期与内存锁并发',
    async () => {
      const realRecords: Array<Record<string, unknown>> = [];
      const realPlanTexts: string[] = [];
      const evidenceDir = process.env.NBOT_S13_REAL_PERF_EVIDENCE_DIR;
      const environmentBase = {
        node: process.version,
        platform: os.platform(),
        release: os.release(),
        cpu: os.cpus()[0]?.model ?? 'unknown',
        cpuCount: os.cpus().length,
        totalMemBytes: os.totalmem(),
      };
      const serverInfo = await (async () => {
        let dropDatabase: (() => Promise<void>) | undefined;
        const db = await createDbContext({
          databaseUrl: await dispatchDatabaseUrl((cleanup) => { dropDatabase = cleanup; }),
        });
        try {
          const [row] = await db.query<{
            version: string; timezone: string; shared_buffers: string; work_mem: string;
            effective_cache_size: string; max_connections: string;
          }>(`SELECT current_setting('server_version') AS version,
            current_setting('TimeZone') AS timezone,
            current_setting('shared_buffers') AS shared_buffers,
            current_setting('work_mem') AS work_mem,
            current_setting('effective_cache_size') AS effective_cache_size,
            current_setting('max_connections') AS max_connections`);
          return row!;
        } finally {
          await db.close();
          if (dropDatabase) await dropDatabase();
        }
      })();

      for (const profile of ['dense', 'mixed'] as const) {
        for (const total of [5_000, 10_000]) {
          const profileStarted = performance.now();
          const recentCount = profile === 'dense' ? total / 5 : total * 6 / 100;
          const pendingCount = total - recentCount;
          const pendingSessionCount = 10;
          const recentKinds = ['failed', 'root_completed', 'aborted'] as const;
          const sessionCount = profile === 'dense' ? 1 : 5;
          const home = await mkdtemp(path.join(os.tmpdir(), 'nbot-s13-real-perf-'));
          vi.stubEnv('NBOT_HOME', home);
          let dropDatabase: (() => Promise<void>) | undefined;
          const databaseUrl = await dispatchDatabaseUrl((cleanup) => { dropDatabase = cleanup; });
          // 隔离时钟基准置于真实时间之后 8 天：所有铺数时点均晚于真实 Date.now()，
          // 避免直发预占对账按真实 cutoff 把刚由真实入口写入的活动派发误判为过期。
          const realAnchorMs = Date.now();
          const T0Ms = realAnchorMs + 8 * 24 * 60 * 60 * 1000;
          const T0Iso = new Date(T0Ms).toISOString();
          const initialClockIso = new Date(T0Ms - Math.round(6.75 * 24 * 60 * 60 * 1000)).toISOString();
          const clock = await installIsolatedTestClock(databaseUrl, initialClockIso);
          const workerToken = randomUUID();
          const bundle = await createApp({
            databaseUrl, logger: false, jwtSecret: randomUUID(), masterKey: randomUUID(),
            workerToken, enableBackupScheduler: false, workerGraceMs: 60,
          });
          let worker: Awaited<ReturnType<typeof connectPerfWorker>> | undefined;
          try {
            const db = bundle.dbContext;
            const [seam] = await db.query<{ seam: Date | string; direct: Date | string; searchPath: string }>(
              `SELECT NOW() AS seam, test_clock.now() AS direct, current_setting('search_path') AS "searchPath"`
            );
            expect(new Date(seam!.seam).getTime()).toBe(new Date(seam!.direct).getTime());
            expect(Math.abs(new Date(seam!.seam).getTime() - new Date(initialClockIso).getTime())).toBeLessThanOrEqual(1);
            expect(seam!.searchPath).toContain('test_clock');

            const address = (await bundle.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
            const setupOwner = await bundle.app.inject({
              method: 'POST', url: '/api/v1/auth/setup-owner',
              payload: { username: `perf_real_${profile}_${total}`, displayName: 'Perf Real', password: `Test-${randomUUID()}` },
            });
            expect(setupOwner.statusCode, setupOwner.body).toBe(201);
            const auth = { authorization: `Bearer ${setupOwner.json().data.accessToken as string}` };
            const ownerId = setupOwner.json().data.user.id as string;
            const request = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) =>
              bundle.app.inject({ method, url, payload, headers: auth });
            const getData = async (suffix: string) => {
              const response = await request('GET', `/api/v1/code/attention${suffix}`);
              expect(response.statusCode, response.body).toBe(200);
              return response.json().data as unknown;
            };
            const patchEvents = async (body: { action: 'ignore' | 'unignore'; ids: string[] }) => {
              const response = await request('PATCH', '/api/v1/code/attention/events', body);
              expect(response.statusCode, response.body).toBe(200);
              return response.json().data as { revision: string; changedIds: string[]; counts: Record<string, number> };
            };
            const readEvents = async (ids: string[]) => {
              let revision = '0';
              let counts: Record<string, number> = {};
              const changedIds: string[] = [];
              for (const id of ids) {
                const response = await request('PATCH', `/api/v1/code/attention/events/${id}/read`);
                expect(response.statusCode, response.body).toBe(200);
                const data = response.json().data as { revision: string; changedIds: string[]; counts: Record<string, number> };
                revision = data.revision;
                counts = data.counts;
                changedIds.push(...data.changedIds);
              }
              return { revision, changedIds: changedIds.sort(), counts };
            };

            const projectPath = path.join(home, 'project');
            await mkdir(projectPath);
            const receiptStoreId = randomUUID();
            worker = await connectPerfWorker(address, workerToken, {
              projectPath, receiptStoreId, installId: randomUUID(), nodeKey: `perf-real-${profile}-${total}`,
            });
            await vi.waitFor(() => {
              expect(bundle.workerHub.isQueueDispatchReady()).toBe(true);
              expect(bundle.workerHub.captureCodeDispatchConnection()).not.toBeNull();
            }, { timeout: 20_000 });
            const projectResponse = await request('POST', '/api/v1/code/projects', {
              name: `Perf real ${profile}`, absPath: projectPath,
            });
            expect(projectResponse.statusCode, projectResponse.body).toBe(201);
            const projectId = projectResponse.json().data.id as string;
            const createSession = async () => {
              const response = await request('POST', '/api/v1/code/sessions', {
                projectId, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp',
              });
              expect(response.statusCode, response.body).toBe(201);
              return response.json().data.id as string;
            };
            const recentSessions: string[] = [];
            for (let index = 0; index < sessionCount; index += 1) recentSessions.push(await createSession());

            const waitTerminalProcessed = async (sessionId: string, runId: string) => {
              const started = performance.now();
              for (;;) {
                const [row] = await db.query<{ done: boolean }>(
                  `SELECT terminal_processed_at IS NOT NULL AS done FROM code_turn_runs
                    WHERE code_session_id = $1 AND run_id = $2`, [sessionId, runId]
                );
                if (row?.done) return;
                if (performance.now() - started > 20_000) {
                  const runs = await db.query(`SELECT run_id, status, dispatch_seq, terminal_seq, terminal_processed_at FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2`, [sessionId, runId]);
                  const sessions = await db.query(`SELECT status, dispatch_seq, active_dispatch_seq, active_run_id, recovery_status FROM code_sessions WHERE id = $1`, [sessionId]);
                  const events = await db.query(`SELECT kind, source_key, settled_reason FROM code_attention_events WHERE code_session_id = $1 ORDER BY occurred_at DESC LIMIT 3`, [sessionId]);
                  throw new Error(`terminal processing timeout ${sessionId} runs=${JSON.stringify(runs)} sessions=${JSON.stringify(sessions)} events=${JSON.stringify(events)}`);
                }
                await new Promise<void>((resolve) => setTimeout(resolve, 1));
              }
            };
            const dispatchRun = async (sessionId: string): Promise<PerfRunFrame> => {
              const clientMsgId = `perf-${randomUUID()}`;
              const runId = randomUUID();
              const turnPromise = worker!.waitRunTurn(clientMsgId);
              const response = await request('POST', `/api/v1/code/sessions/${sessionId}/messages`, {
                clientMsgId, content: 'perf synthetic task',
              });
              expect(response.statusCode, response.body).toBe(201);
              const payload = await turnPromise;
              expect(payload.sessionId).toBe(sessionId);
              return {
                sessionId, clientMsgId, runId,
                dispatchSeq: String(payload.dispatchSeq), stopEpoch: String(payload.stopEpoch),
                receiptStoreId: String(payload.receiptStoreId ?? receiptStoreId),
              };
            };
            const sendStream = async (
              run: PerfRunFrame, kind: 'error' | 'done' | 'status', eventId = randomUUID(), waitTerminal = true,
            ) => {
              const ack = worker!.waitStreamAck(eventId);
              worker!.send('code.stream', {
                sessionId: run.sessionId, eventId, kind, content: kind === 'done' ? 'perf synthetic done' : 'perf synthetic failure',
                runId: run.runId, clientMsgId: run.clientMsgId, dispatchSeq: run.dispatchSeq,
              });
              await ack;
              if (waitTerminal && kind !== 'status') await waitTerminalProcessed(run.sessionId, run.runId);
              return eventId;
            };
            const abortRun = async (run: PerfRunFrame) => {
              const response = await request('POST', `/api/v1/code/sessions/${run.sessionId}/abort`, { force: true });
              expect(response.statusCode, response.body).toBe(200);
              const started = performance.now();
              for (;;) {
                const [row] = await db.query<{ done: boolean }>(
                  `SELECT COALESCE(dispatch_stop_epoch, 0) = COALESCE(dispatch_stop_ack_epoch, 0)
                     AND active_dispatch_seq IS NULL AS done FROM code_sessions WHERE id = $1`, [run.sessionId]
                );
                if (row?.done) return;
                if (performance.now() - started > 20_000) throw new Error(`abort ack timeout ${run.sessionId}`);
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            };
            const activatePendingRun = async (sessionId: string) => {
              const run = await dispatchRun(sessionId);
              worker!.send('code.queue_ack', {
                sessionId, clientMsgId: run.clientMsgId, runId: run.runId,
                dispatchSeq: run.dispatchSeq, receiptStoreId: run.receiptStoreId,
              });
              const started = performance.now();
              for (;;) {
                const [row] = await db.query<{ ready: boolean }>(
                  `SELECT active_run_id = $2 AND active_dispatch_client_msg_id = $3
                     AND status IN ('running', 'waiting_approval', 'waiting_question') AS ready
                   FROM code_sessions WHERE id = $1`, [sessionId, run.runId, run.clientMsgId]
                );
                if (row?.ready) return run;
                if (performance.now() - started > 20_000) throw new Error(`pending run bind timeout ${sessionId}`);
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            };

            // 铺数阶段仅对隔离测试事务设置 SET LOCAL synchronous_commit=off（不改变 SQL/业务路径），
            // 冷重建、单条改动、追加与到期测量前恢复默认，测量事务使用持久提交配置。
            const originalSeedWithTx = bundle.dbContext.withTransaction.bind(bundle.dbContext);
            const seedTxSpy = vi.spyOn(bundle.dbContext, 'withTransaction').mockImplementation(function patched(transactionWork) {
              return originalSeedWithTx(async (tx) => {
                await tx.exec('SET LOCAL synchronous_commit = off');
                return transactionWork(tx);
              });
            });
            const autoPlans = new Map<string, PerfRunFrame & { eventId: string; kind: 'error' | 'done' }>();
            worker.setAutoResponder((payload) => {
              const clientMsgId = typeof payload.clientMsgId === 'string' ? payload.clientMsgId : '';
              const plan = autoPlans.get(clientMsgId);
              if (!plan) return false;
              autoPlans.delete(clientMsgId);
              plan.dispatchSeq = String(payload.dispatchSeq ?? '');
              plan.stopEpoch = String(payload.stopEpoch ?? '0');
              plan.receiptStoreId = String(payload.receiptStoreId ?? receiptStoreId);
              worker!.send('code.stream', {
                sessionId: plan.sessionId, eventId: plan.eventId, kind: plan.kind,
                content: plan.kind === 'done' ? 'perf synthetic done' : 'perf synthetic failure',
                runId: plan.runId, clientMsgId: plan.clientMsgId, dispatchSeq: plan.dispatchSeq,
              });
              return true;
            });
            const dispatchAutoRun = async (sessionId: string, kind: 'error' | 'done') => {
              const clientMsgId = `perf-${randomUUID()}`;
              const plan: PerfRunFrame & { eventId: string; kind: 'error' | 'done' } = {
                sessionId, clientMsgId, runId: randomUUID(), dispatchSeq: '', stopEpoch: '0', receiptStoreId: '',
                eventId: randomUUID(), kind,
              };
              const ack = worker!.waitStreamAck(plan.eventId);
              autoPlans.set(clientMsgId, plan);
              const response = await request('POST', `/api/v1/code/sessions/${sessionId}/messages`, {
                clientMsgId, content: 'perf synthetic task',
              });
              expect(response.statusCode, response.body).toBe(201);
              await ack;
              await waitTerminalProcessed(sessionId, plan.runId);
              return plan;
            };
            const sampleRuns: {
              failed: Array<{ run: PerfRunFrame; eventId: string }>;
              root_completed: Array<{ run: PerfRunFrame; eventId: string }>;
              aborted: Array<{ run: PerfRunFrame }>;
            } = { failed: [], root_completed: [], aborted: [] };
            console.log(`[S13][REAL-STAGE] ${JSON.stringify({ profile, total, stage: 'seed-recent-start', clock: await clock.read() })}`);
            const recentSeedStarted = performance.now();
            if (profile === 'dense') {
              // 高密单分区：5k=90 组 / 10k=180 组同会话同类分组；首组固定 50 条覆盖组内续页，其余 10~11 条。
              const groupCount = Math.max(90, Math.round(recentCount * 0.09));
              const remaining = recentCount - 50;
              const baseGroupSize = Math.floor(remaining / (groupCount - 1));
              const extraGroups = remaining - baseGroupSize * (groupCount - 1);
              const windowStartMs = T0Ms - 6 * 24 * 60 * 60 * 1000;
              for (let groupIndex = 0; groupIndex < groupCount; groupIndex += 1) {
                await clock.set(new Date(windowStartMs + groupIndex * 12 * 60 * 1000).toISOString());
                const groupSize = groupIndex === 0
                  ? 50
                  : baseGroupSize + (groupIndex <= extraGroups ? 1 : 0);
                for (let member = 0; member < groupSize; member += 1) {
                  const run = await dispatchAutoRun(recentSessions[0]!, 'error');
                  if (sampleRuns.failed.length < 8) sampleRuns.failed.push({ run, eventId: run.eventId });
                }
              }
            } else {
              // 多会话×多类型×多组：先全部 root_completed（成功终态），再 failed，最后 aborted，
              // 避免后续成功终态把先前异常按 newer_success 结清，保留 300/600 条有效近期动态。
              const perPartitionSlots = recentCount / (sessionCount * recentKinds.length);
              const scheduleKinds = ['root_completed', 'failed', 'aborted'] as const;
              const totalSlots = perPartitionSlots * scheduleKinds.length;
              const windowStartMs = T0Ms - totalSlots * 15 * 60 * 1000 - 60 * 60 * 1000;
              for (let slotIndex = 0; slotIndex < totalSlots; slotIndex += 1) {
                await clock.set(new Date(windowStartMs + slotIndex * 15 * 60 * 1000).toISOString());
                const kind = scheduleKinds[Math.floor(slotIndex / perPartitionSlots)]!;
                await Promise.all(recentSessions.map(async (sessionId) => {
                  if (kind === 'aborted') {
                    const run = await dispatchRun(sessionId);
                    await abortRun(run);
                    if (sampleRuns.aborted.length < 8) sampleRuns.aborted.push({ run });
                  } else {
                    const run = await dispatchAutoRun(sessionId, kind === 'failed' ? 'error' : 'done');
                    if (sampleRuns[kind].length < 8) sampleRuns[kind].push({ run, eventId: run.eventId });
                  }
                }));
              }
            }
            const recentSeedMs = round(performance.now() - recentSeedStarted);
            console.log(`[S13][REAL-STAGE] ${JSON.stringify({ profile, total, stage: 'seed-recent-done', recentSeedMs })}`);

            await clock.set(T0Iso);
            const pendingRuns: PerfRunFrame[] = [];
            for (let index = 0; index < pendingSessionCount; index += 1) {
              pendingRuns.push(await activatePendingRun(await createSession()));
            }
            const pendingSeedStarted = performance.now();
            const replayQuestionFrames: Array<Record<string, unknown>> = [];
            const replayApprovalFrames: Array<Record<string, unknown>> = [];
            const replayProbeRuns = new Map<string, PerfRunFrame>();
            for (let index = 0; index < pendingCount; index += 1) {
              const pendingRun = pendingRuns[index % pendingSessionCount]!;
              if (index % 2 === 0) {
                const workerReqId = randomUUID();
                const frame: Record<string, unknown> = {
                  sessionId: pendingRun.sessionId, clientMsgId: pendingRun.clientMsgId, runId: pendingRun.runId,
                  dispatchSeq: pendingRun.dispatchSeq, workerReqId, actionType: 'terminal_exec',
                  commandText: 'echo perf synthetic', targetPath: null, scope: 'inside',
                };
                worker!.send('code.approval.requested', frame);
                if (replayApprovalFrames.length < 8) {
                  replayApprovalFrames.push(frame);
                  replayProbeRuns.set(pendingRun.sessionId, pendingRun);
                }
              } else {
                const reqId = randomUUID();
                const frame: Record<string, unknown> = {
                  sessionId: pendingRun.sessionId, clientMsgId: pendingRun.clientMsgId, runId: pendingRun.runId,
                  dispatchSeq: pendingRun.dispatchSeq, reqId, title: 'perf pending question', questions: [],
                };
                worker!.send('code.question.requested', frame);
                if (replayQuestionFrames.length < 8) {
                  replayQuestionFrames.push(frame);
                  replayProbeRuns.set(pendingRun.sessionId, pendingRun);
                }
              }
            }
            const pendingSeedWaitStarted = performance.now();
            for (;;) {
              const [row] = await db.query<{ count: number }>(
                `SELECT count(*)::int AS count FROM code_attention_events
                  WHERE owner_user_id = $1 AND kind IN ('approval', 'question') AND settled_at IS NULL`, [ownerId]
              );
              if (row?.count === pendingCount) break;
              if (performance.now() - pendingSeedWaitStarted > 120_000) {
                throw new Error(`pending seed timeout ${row?.count ?? 0}/${pendingCount}`);
              }
              await new Promise<void>((resolve) => setTimeout(resolve, 10));
            }
            const pendingSeedMs = round(performance.now() - pendingSeedStarted);
            seedTxSpy.mockRestore();
            const [measurementSetting] = await db.query<{ synchronous_commit: string }>(
              "SELECT current_setting('synchronous_commit') AS synchronous_commit"
            );
            expect(measurementSetting!.synchronous_commit).toBe('on');

            // 首个 GET 触发真实冷重建：此前所有来源写入均由真实入口完成，投影处于脏状态。
            const coldStarted = performance.now();
            const coldList = await getData('?view=all&limit=30') as CodeAttentionListDto;
            const coldRebuildMs = round(performance.now() - coldStarted);
            expect(coldList.recent).toHaveLength(30);
            expect(coldList.recent[0]?.sourceCount).toBe(profile === 'dense'
              ? Math.floor((recentCount - 50) / (Math.max(90, Math.round(recentCount * 0.09)) - 1))
              : 1);
            expect(coldList.pending).toHaveLength(30);
            expect(coldList.ignored).toHaveLength(0);

            const baseEventRows = await db.query<{
              id: string; kind: string; session_id: string; source_key: string; settled: boolean;
            }>(
              `SELECT id::text AS id, kind, code_session_id::text AS session_id, source_key,
                      (settled_at IS NOT NULL) AS settled
                 FROM code_attention_events WHERE owner_user_id = $1
                ORDER BY code_session_id, kind, source_key`, [ownerId]
            );
            expect(baseEventRows).toHaveLength(total);
            const pendingSourceEvents = baseEventRows.filter((row) =>
              (row.kind === 'approval' || row.kind === 'question') && !row.settled);
            const recentSourceEvents = baseEventRows.filter((row) => RECENT_KIND_SET.has(row.kind) && !row.settled);
            expect(pendingSourceEvents).toHaveLength(pendingCount);
            expect(recentSourceEvents.length).toBeGreaterThan(0);
            expect(coldList.counts).toEqual({
              unreadCount: pendingCount + recentSourceEvents.length,
              pendingCount, ignoredPendingCount: 0,
            });
            const pendingIgnoreIds = pendingSourceEvents.filter((_, index) => index % 20 === 0).map(({ id }) => id);
            const pendingReadIds = pendingSourceEvents.filter((_, index) => index % 4 === 1 && index % 20 !== 0).map(({ id }) => id);
            const recentIgnoreIds = recentSourceEvents.filter((_, index) => index % 20 === 0).map(({ id }) => id);
            const recentReadIds = recentSourceEvents.filter((_, index) => {
              const mod = index % 10;
              return mod >= 1 && mod <= 3 && index % 20 !== 0;
            }).map(({ id }) => id);
            const distributionStarted = performance.now();
            const readIds = [...pendingReadIds, ...recentReadIds];
            let readBatchRequests = 0;
            let readChanged = 0;
            for (let index = 0; index < readIds.length; index += 100) {
              const chunk = readIds.slice(index, index + 100);
              const result = await readEvents(chunk);
              expect(result.changedIds).toEqual([...chunk].sort());
              readBatchRequests += 1;
              readChanged += result.changedIds.length;
            }
            let ignoreRequests = 0;
            for (const id of [...recentIgnoreIds, ...pendingIgnoreIds]) {
              const result = await patchEvents({ action: 'ignore', ids: [id] });
              expect(result.changedIds).toEqual([id]);
              ignoreRequests += 1;
            }
            const distributionMs = round(performance.now() - distributionStarted);
            const eventStats = await db.query<{
              kind: string; count: number; read_count: number; ignored_count: number; settled_count: number;
            }>(`SELECT kind, count(*)::int AS count,
                  count(*) FILTER (WHERE read_at IS NOT NULL)::int AS read_count,
                  count(*) FILTER (WHERE ignored_at IS NOT NULL)::int AS ignored_count,
                  count(*) FILTER (WHERE settled_at IS NOT NULL)::int AS settled_count
                 FROM code_attention_events WHERE owner_user_id = $1
                GROUP BY kind ORDER BY kind`, [ownerId]);
            const [sourceTableStats] = await db.query<{
              questions: number; approvals: number; turn_runs: number; messages: number; session_events: number;
              recent_groups: number; sessions: number;
            }>(`SELECT
                (SELECT count(*)::int FROM code_questions q JOIN code_sessions s ON s.id = q.code_session_id
                  JOIN authorized_projects p ON p.id = s.project_id WHERE p.worker_node_id = $2) AS questions,
                (SELECT count(*)::int FROM code_approvals a JOIN code_sessions s ON s.id = a.code_session_id
                  JOIN authorized_projects p ON p.id = s.project_id WHERE p.worker_node_id = $2) AS approvals,
                (SELECT count(*)::int FROM code_turn_runs r JOIN code_sessions s ON s.id = r.code_session_id
                  JOIN authorized_projects p ON p.id = s.project_id WHERE p.worker_node_id = $2) AS turn_runs,
                (SELECT count(*)::int FROM code_messages m JOIN code_sessions s ON s.id = m.code_session_id
                  JOIN authorized_projects p ON p.id = s.project_id WHERE p.worker_node_id = $2) AS messages,
                (SELECT count(*)::int FROM code_session_events e JOIN code_sessions s ON s.id = e.code_session_id
                  JOIN authorized_projects p ON p.id = s.project_id WHERE p.worker_node_id = $2) AS session_events,
                (SELECT count(*)::int FROM code_attention_recent_groups WHERE owner_user_id = $1) AS recent_groups,
                (SELECT count(*)::int FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
                  WHERE p.worker_node_id = $2) AS sessions`,
              [ownerId, (await db.query<{ worker_node_id: string }>(
                'SELECT worker_node_id FROM authorized_projects WHERE id = $1', [projectId]
              ))[0]!.worker_node_id]);

            const currentList = await getData('?view=all&limit=30') as CodeAttentionListDto;
            const revision = currentList.revision;
            expect(currentList.ignored).toHaveLength(30);
            const toMs = (value: Date | string) => value instanceof Date ? value.getTime() : new Date(value).getTime();
            const readReferenceRows = async (): Promise<ReferenceEventRow[]> => {
              const rows = await db.query<{
                id: string; sessionId: string; kind: string; sourceId: string | null;
                occurredAt: Date | string; read: boolean; ignored: boolean; settled: boolean;
                approvalStatus: string | null; questionStatus: string | null;
                archivedAt: Date | string | null; archivedThrough: Date | string | null;
              }>(`SELECT e.id::text AS id, e.code_session_id::text AS "sessionId", e.kind,
                    e.source_id::text AS "sourceId", e.occurred_at AS "occurredAt",
                    (e.read_at IS NOT NULL) AS read, (e.ignored_at IS NOT NULL) AS ignored,
                    (e.settled_at IS NOT NULL) AS settled,
                    a.status AS "approvalStatus", q.status AS "questionStatus",
                    s.archived_at AS "archivedAt", s.attention_archived_through_at AS "archivedThrough"
                  FROM code_attention_events e
                  JOIN code_sessions s ON s.id = e.code_session_id
                  JOIN authorized_projects p ON p.id = s.project_id
                  LEFT JOIN code_approvals a ON e.kind = 'approval' AND a.id = e.source_id AND a.code_session_id = s.id
                  LEFT JOIN code_questions q ON e.kind = 'question' AND q.id = e.source_id AND q.code_session_id = s.id
                 WHERE e.owner_user_id = $1`, [ownerId]);
              return rows.map((row) => ({
                ...row,
                occurredAtMs: toMs(row.occurredAt),
                archivedAt: row.archivedAt ? new Date(toMs(row.archivedAt)) : null,
                archivedThrough: row.archivedThrough ? new Date(toMs(row.archivedThrough)) : null,
              }));
            };
            const [clockNow] = await db.query<{ now: Date | string }>('SELECT clock_timestamp() AS now');
            const referenceNowMs = toMs(clockNow!.now);
            expect(Math.abs(referenceNowMs - T0Ms)).toBeLessThanOrEqual(2);
            const reference = buildReferenceAttention(await readReferenceRows(), referenceNowMs);
            const compareEvent = (dto: CodeAttentionEventDto, expected: ReferenceEventRow) => {
              expect(dto.id).toBe(expected.id);
              expect(dto.sessionId).toBe(expected.sessionId);
              expect(dto.kind).toBe(expected.kind);
              expect(dto.sourceId).toBe(expected.sourceId);
              expect(new Date(dto.occurredAt).getTime()).toBe(expected.occurredAtMs);
              expect(dto.readAt !== null).toBe(expected.read);
              expect(dto.ignoredAt !== null).toBe(expected.ignored);
            };
            const compareGroup = (dto: CodeAttentionGroupDto, expected: ReferenceGroup, fullItems: boolean) => {
              expect(dto.id).toBe(expected.anchorId);
              expect(dto.sessionId).toBe(expected.sessionId);
              expect(dto.kind).toBe(expected.kind);
              expect(new Date(dto.firstAt).getTime()).toBe(expected.firstAtMs);
              expect(new Date(dto.lastAt).getTime()).toBe(expected.lastAtMs);
              expect(dto.sourceCount).toBe(expected.sourceCount);
              expect(dto.unreadCount).toBe(expected.unreadCount);
              if (fullItems) {
                expect(dto.items.map(({ id }) => id)).toEqual(expected.members.map(({ id }) => id));
                expect(dto.items.map(({ occurredAt }) => new Date(occurredAt).getTime()))
                  .toEqual(expected.members.map(({ occurredAtMs }) => occurredAtMs));
                expect(dto.items.map(({ readAt }) => readAt !== null)).toEqual(expected.members.map(({ read }) => read));
              }
            };
            expect(currentList.counts).toEqual(reference.counts);
            expect(currentList.pending.map(({ id }) => id)).toEqual(reference.pendingRows.slice(0, 30).map(({ id }) => id));
            currentList.pending.forEach((dto, index) => compareEvent(dto, reference.pendingRows[index]!));
            expect(currentList.ignored.map(({ id }) => id)).toEqual(reference.ignoredRows.slice(0, 30).map(({ id }) => id));
            currentList.ignored.forEach((dto, index) => compareEvent(dto, reference.ignoredRows[index]!));
            expect(currentList.recent.map(({ id }) => id)).toEqual(reference.groups.slice(0, 30).map(({ anchorId }) => anchorId));
            currentList.recent.forEach((dto, index) => {
              const expected = reference.groups[index]!;
              compareGroup(dto, expected, false);
              expect(dto.items.map(({ id }) => id)).toEqual(expected.members.slice(0, 30).map(({ id }) => id));
            });
            const collectPages = async (view: 'recent' | 'pending' | 'ignored', limit = 100) => {
              const groups: CodeAttentionGroupDto[] = [];
              const events: CodeAttentionEventDto[] = [];
              const revisions = new Set<string>();
              let cursor: string | undefined;
              let pages = 0;
              for (;;) {
                const suffix = `?view=${view}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
                const data = await getData(suffix) as CodeAttentionListDto;
                revisions.add(data.revision);
                pages += 1;
                if (view === 'recent') groups.push(...data.recent);
                else if (view === 'pending') events.push(...data.pending);
                else events.push(...data.ignored);
                if (!data.nextCursor) break;
                cursor = data.nextCursor;
                expect(pages).toBeLessThan(500);
              }
              return { groups, events, revisions: [...revisions], pages };
            };
            const recentPages = await collectPages('recent');
            expect(recentPages.revisions).toEqual([revision]);
            expect(recentPages.groups).toHaveLength(reference.groups.length);
            const seenRecentIds = new Set<string>();
            recentPages.groups.forEach((dto, index) => {
              const expected = reference.groups[index]!;
              compareGroup(dto, expected, true);
              expect(seenRecentIds.has(dto.id), `${profile}/${total} duplicate group across pages`).toBe(false);
              seenRecentIds.add(dto.id);
            });
            const pendingPages = await collectPages('pending');
            expect(pendingPages.revisions).toEqual([revision]);
            expect(pendingPages.events).toHaveLength(reference.pendingRows.length);
            const seenPendingIds = new Set<string>();
            pendingPages.events.forEach((dto, index) => {
              compareEvent(dto, reference.pendingRows[index]!);
              expect(seenPendingIds.has(dto.id)).toBe(false);
              seenPendingIds.add(dto.id);
            });
            const ignoredPages = await collectPages('ignored');
            expect(ignoredPages.revisions).toEqual([revision]);
            expect(ignoredPages.events).toHaveLength(reference.ignoredRows.length);
            const seenIgnoredIds = new Set<string>();
            ignoredPages.events.forEach((dto, index) => {
              compareEvent(dto, reference.ignoredRows[index]!);
              expect(seenIgnoredIds.has(dto.id)).toBe(false);
              seenIgnoredIds.add(dto.id);
            });
            const detailTargets = profile === 'dense' ? reference.groups : reference.groups.slice(0, 5);
            let detailGroupsCompared = 0;
            let detailPagesCompared = 0;
            for (const expected of detailTargets) {
              let cursor: string | undefined;
              const seenIds: string[] = [];
              let pages = 0;
              for (;;) {
                const data = await getData(
                  `/groups/${expected.anchorId}?revision=${revision}&limit=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
                ) as CodeAttentionGroupDto;
                compareGroup(data, expected, false);
                for (const [itemIndex, item] of data.items.entries()) {
                  const member = expected.members[seenIds.length + itemIndex]!;
                  expect(item.id).toBe(member.id);
                  expect(new Date(item.occurredAt).getTime()).toBe(member.occurredAtMs);
                  expect(item.readAt !== null).toBe(member.read);
                  expect(item.ignoredAt).toBeNull();
                }
                seenIds.push(...data.items.map(({ id }) => id));
                pages += 1;
                expect(pages).toBeLessThan(20);
                if (!data.cursor) break;
                cursor = data.cursor;
              }
              expect(seenIds).toEqual(expected.members.map(({ id }) => id));
              detailGroupsCompared += 1;
              detailPagesCompared += pages;
            }

            const countsBeforeReplay = await getData('/counts') as {
              revision: string; quiet: boolean; counts: Record<string, number>;
            };
            const eventCountBeforeReplay = (await db.query<{ count: number }>(
              'SELECT count(*)::int AS count FROM code_attention_events WHERE owner_user_id = $1', [ownerId]
            ))[0]!.count;
            const groupSnapshotRows = async () => db.query<{
              anchor_id: string; code_session_id: string; kind: string;
              first_at: string; last_at: string; source_count: string; unread_count: string; xmin: string;
            }>(`SELECT anchor_id::text AS anchor_id, code_session_id::text AS code_session_id, kind,
                  first_at::text AS first_at, last_at::text AS last_at,
                  source_count::text AS source_count, unread_count::text AS unread_count, xmin::text AS xmin
                 FROM code_attention_recent_groups WHERE owner_user_id = $1 ORDER BY anchor_id`, [ownerId]);
            const groupsBeforeReplay = await groupSnapshotRows();
            for (const frame of replayQuestionFrames) worker!.send('code.question.requested', frame);
            for (const frame of replayApprovalFrames) worker!.send('code.approval.requested', frame);
            for (const probeRun of replayProbeRuns.values()) {
              await sendStream(probeRun, 'status', randomUUID(), false);
            }
            for (const [sampleKind, samples] of [
              ['error', sampleRuns.failed], ['done', sampleRuns.root_completed],
            ] as const) {
              for (const sample of samples) {
                const ack = worker!.waitStreamAck(sample.eventId);
                worker!.send('code.stream', {
                  sessionId: sample.run.sessionId, eventId: sample.eventId, kind: sampleKind,
                  content: 'perf replay duplicate', runId: sample.run.runId,
                  clientMsgId: sample.run.clientMsgId, dispatchSeq: sample.run.dispatchSeq,
                });
                await ack;
              }
            }
            const abortReplays = sampleRuns.aborted.slice(0, 2);
            for (const sample of abortReplays) {
              const response = await request('POST', `/api/v1/code/sessions/${sample.run.sessionId}/abort`, { force: true });
              expect(response.statusCode, response.body).toBe(200);
            }
            const readReplayIds = readIds.slice(0, Math.min(50, readIds.length));
            const readReplay = readReplayIds.length
              ? await readEvents(readReplayIds) : undefined;
            if (readReplay) {
              expect(readReplay.changedIds).toEqual([]);
              expect(readReplay.revision).toBe(countsBeforeReplay.revision);
            }
            const ignoreReplay = recentIgnoreIds.length
              ? await patchEvents({ action: 'ignore', ids: [recentIgnoreIds[0]!] }) : undefined;
            if (ignoreReplay) {
              expect(ignoreReplay.changedIds).toEqual([]);
              expect(ignoreReplay.revision).toBe(countsBeforeReplay.revision);
            }
            const countsAfterReplay = await getData('/counts') as {
              revision: string; quiet: boolean; counts: Record<string, number>;
            };
            expect(countsAfterReplay.revision).toBe(countsBeforeReplay.revision);
            expect(countsAfterReplay.counts).toEqual(countsBeforeReplay.counts);
            const eventCountAfterReplay = (await db.query<{ count: number }>(
              'SELECT count(*)::int AS count FROM code_attention_events WHERE owner_user_id = $1', [ownerId]
            ))[0]!.count;
            const groupsAfterReplay = await groupSnapshotRows();
            expect(eventCountAfterReplay).toBe(eventCountBeforeReplay);
            expect(groupsAfterReplay).toEqual(groupsBeforeReplay);

            await db.exec(`ANALYZE code_attention_events; ANALYZE code_attention_recent_groups;
              ANALYZE code_attention_group_cache_meta; ANALYZE code_questions; ANALYZE code_approvals;
              ANALYZE code_sessions; ANALYZE authorized_projects`);

            const recentFirst = await getData('?view=recent&limit=30') as CodeAttentionListDto;
            const recentCursor = recentFirst.nextCursor!;
            const pendingFirst = await getData('?view=pending&limit=30') as CodeAttentionListDto;
            const pendingCursor = pendingFirst.nextCursor!;
            const ignoredFirst = await getData('?view=ignored&limit=30') as CodeAttentionListDto;
            const ignoredCursor = ignoredFirst.nextCursor!;
            expect(recentCursor).toBeTruthy();
            expect(pendingCursor).toBeTruthy();
            expect(ignoredCursor).toBeTruthy();
            const detailTarget = reference.groups.find((group) => profile === 'dense' ? group.sourceCount > 30 : true)!;
            const detailFirst = await getData(
              `/groups/${detailTarget.anchorId}?revision=${revision}&limit=30`
            ) as CodeAttentionGroupDto;
            const detailCursor = detailFirst.cursor;
            if (profile === 'dense') expect(detailCursor).toBeTruthy();
            else expect(detailCursor).toBeNull();
            const endpoints: Array<{ key: string; suffix: string }> = [
              { key: 'listAllFirstPage', suffix: '?view=all&limit=30' },
              { key: 'listRecentFirstPage', suffix: '?view=recent&limit=30' },
              { key: 'listRecentNextPage', suffix: `?view=recent&limit=30&cursor=${encodeURIComponent(recentCursor)}` },
              { key: 'listPendingFirstPage', suffix: '?view=pending&limit=30' },
              { key: 'listPendingNextPage', suffix: `?view=pending&limit=30&cursor=${encodeURIComponent(pendingCursor)}` },
              { key: 'listIgnoredFirstPage', suffix: '?view=ignored&limit=30' },
              { key: 'listIgnoredNextPage', suffix: `?view=ignored&limit=30&cursor=${encodeURIComponent(ignoredCursor)}` },
              { key: 'counts', suffix: '/counts' },
              { key: 'groupDetailFirstPage', suffix: `/groups/${detailTarget.anchorId}?revision=${revision}&limit=30` },
              ...(detailCursor ? [{
                key: 'groupDetailNextPage',
                suffix: `/groups/${detailTarget.anchorId}?revision=${revision}&limit=30&cursor=${encodeURIComponent(detailCursor)}`,
              }] : []),
            ];
            const captureGet = async (suffix: string) => {
              const captured: Array<{ sql: string; params?: unknown[] }> = [];
              const original = bundle.dbContext.withTransaction.bind(bundle.dbContext);
              const spy = vi.spyOn(bundle.dbContext, 'withTransaction').mockImplementation(function patched(transactionWork) {
                return original((tx) => transactionWork({
                  ...tx,
                  query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
                    captured.push({ sql, params });
                    return tx.query<R>(sql, params);
                  },
                }));
              });
              try {
                const data = await getData(suffix);
                return { data, queries: captured };
              } finally {
                spy.mockRestore();
              }
            };
            const plans: Array<{
              label: string; endpoint: string; sql: string; paramsCount: number;
              plan: string; summary: ReturnType<typeof parseExplainPlan>;
            }> = [];
            for (const endpoint of endpoints) {
              const { queries } = await captureGet(endpoint.suffix);
              expect(queries.length, `${profile}/${total} captured SQL for ${endpoint.key}`).toBeGreaterThan(0);
              for (const [index, candidate] of queries.entries()) {
                const rows = await db.query<{ 'QUERY PLAN': string }>(
                  `EXPLAIN (ANALYZE, BUFFERS) ${candidate.sql}`, candidate.params
                );
                const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
                const entry = {
                  label: `${endpoint.key}#${index}`, endpoint: endpoint.key,
                  sql: candidate.sql, paramsCount: candidate.params?.length ?? 0,
                  plan, summary: parseExplainPlan(plan),
                };
                plans.push(entry);
                realPlanTexts.push(`### ${profile}/${total} ${entry.label}\nSQL: ${candidate.sql}\nPARAMS: ${JSON.stringify(candidate.params ?? [])}\n${plan}\n`);
              }
            }
            const allPlanText = plans.map(({ plan }) => plan).join('\n');
            // 计数聚合在待办多数分布下由规划器对事件表做聚合扫描（实际扫描行数/耗时随计划原件保存）；
            // 列表、预览、展开、待办、忽略分页查询均命中索引，不扫事件大表。
            expect(plans.filter(({ sql }) =>
              !(sql.includes('AS pending_unread') && sql.includes('COUNT(*) AS pending'))
            ).map(({ plan }) => plan).join('\n')).not.toMatch(/Seq Scan on code_attention_events\b/);
            if (profile === 'mixed') expect(allPlanText).not.toMatch(/Seq Scan on code_attention_recent_groups\b/);
            const ensurePlan = (
              endpointKey: string, predicate: (sql: string) => boolean, expected: string | RegExp, caption: string,
            ) => {
              const matches = plans.filter((entry) => entry.endpoint === endpointKey && predicate(entry.sql));
              expect(matches.length, `${profile}/${total} missing captured SQL ${caption} at ${endpointKey}`).toBeGreaterThan(0);
              for (const match of matches) expect(match.plan, `${profile}/${total} ${caption} plan (${match.label})`).toMatch(expected);
            };
            const listPredicate = (sql: string) =>
              sql.includes('FROM code_attention_recent_groups g') && !sql.includes('g.anchor_id = $3');
            const previewPredicate = (sql: string) => sql.includes('CROSS JOIN LATERAL');
            const pendingPredicate = (sql: string) =>
              sql.includes("e.kind IN ('approval','question') AND e.ignored_at IS NULL") && sql.includes('ORDER BY e.occurred_at DESC');
            const ignoredPredicate = (sql: string) =>
              sql.includes('e.ignored_at IS NOT NULL') && sql.includes('ORDER BY e.occurred_at DESC');
            const countsPredicate = (sql: string) =>
              sql.includes('AS pending_unread') && sql.includes('COUNT(*) AS pending');
            const anchorPredicate = (sql: string) =>
              sql.includes('FROM code_attention_recent_groups g') && sql.includes('g.anchor_id = $3');
            const itemsPredicate = (sql: string) =>
              sql.includes('AND (e.occurred_at, e.id) >= ($4::timestamptz, $5::uuid)');
            // 纯密集组只有 90/180 个小表行，Seq Scan 是合法计划；混合大表仍必须命中索引。
            const listPlanExpected = profile === 'mixed'
              ? 'idx_attention_groups_recent'
              : /idx_attention_groups_recent|Seq Scan on code_attention_recent_groups/;
            for (const key of ['listAllFirstPage', 'listRecentFirstPage']) {
              ensurePlan(key, listPredicate, listPlanExpected, 'list groups');
            }
            ensurePlan('listRecentNextPage', listPredicate, listPlanExpected, 'list groups continuation');
            for (const key of ['listAllFirstPage', 'listRecentFirstPage', 'listRecentNextPage']) {
              ensurePlan(key, previewPredicate, /idx_attention_(active_session|recent_source)/, 'group preview');
            }
            for (const key of ['listPendingFirstPage', 'listPendingNextPage']) {
              ensurePlan(key, pendingPredicate, 'idx_attention_pending_owner', 'pending list');
            }
            for (const key of ['listIgnoredFirstPage', 'listIgnoredNextPage']) {
              ensurePlan(key, ignoredPredicate, 'idx_attention_ignored_owner', 'ignored list');
            }
            ensurePlan('counts', countsPredicate, /idx_attention_pending_owner|Seq Scan on code_attention_events/, 'counts');
            if (profile === 'mixed') {
              ensurePlan('groupDetailFirstPage', anchorPredicate, 'code_attention_recent_groups_pkey', 'group anchor');
            } else {
              expect(plans.filter((entry) => entry.endpoint === 'groupDetailFirstPage' && anchorPredicate(entry.sql)).length).toBeGreaterThan(0);
            }
            ensurePlan('groupDetailFirstPage', itemsPredicate, 'idx_attention_recent_source', 'group items first');
            if (detailCursor) {
              ensurePlan('groupDetailNextPage', itemsPredicate, 'idx_attention_recent_source', 'group items continuation');
            }
            const measure = async (work: () => Promise<unknown>, iterations = 25) => {
              for (let index = 0; index < 2; index += 1) await work();
              const samples: number[] = [];
              for (let index = 0; index < iterations; index += 1) {
                const started = performance.now();
                await work();
                samples.push(round(performance.now() - started));
              }
              const sorted = samples.slice().sort((left, right) => left - right);
              return {
                iterations,
                samplesMs: samples,
                p50Ms: round(percentile(sorted, 0.5)),
                p95Ms: round(percentile(sorted, 0.95)),
                minMs: round(sorted[0]!),
                maxMs: round(sorted[sorted.length - 1]!),
              };
            };
            const timings: Record<string, {
              iterations: number; samplesMs: number[]; p50Ms: number; p95Ms: number; minMs: number; maxMs: number;
            }> = {};
            for (const endpoint of endpoints) {
              timings[endpoint.key] = await measure(() => getData(endpoint.suffix));
            }
            for (const [key, metric] of Object.entries(timings)) {
              expect(metric.p95Ms, `${profile}/${total} ${key} p95=${metric.p95Ms}`).toBeLessThan(1_000);
            }
            expect(coldRebuildMs).toBeLessThan(30_000);

            // 单条变化与并发写观测：选真实入口写入的数据，对一个动态忽略、同时对另一待办标读。
            const recentGroupForIgnore = reference.groups[Math.floor(reference.groups.length / 2)]!;
            const recentTarget = profile === 'dense'
              ? (recentGroupForIgnore.members.find((member) => member.id !== recentGroupForIgnore.anchorId) ?? recentGroupForIgnore.members[0]!)
              : recentGroupForIgnore.members[0]!;
            const readTargetRow = reference.pendingRows.find((row) => !row.ignored && !row.read && row.id !== recentTarget.id);
            expect(readTargetRow).toBeDefined();
            const groupsBeforeSingle = await groupSnapshotRows();
            const [metaBeforeSingle] = await db.query<{ generation: string }>(
              `SELECT generation::text AS generation FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]
            );
            const appliedQueries: Array<{ sql: string; rows: number }> = [];
            const lockSpans: number[] = [];
            const memorySamples: number[] = [process.memoryUsage().rss];
            const originalWithTx = db.withTransaction.bind(db);
            const txSpy = vi.spyOn(db, 'withTransaction').mockImplementation((work) => {
              let lockStarted: number | null = null;
              return originalWithTx(async (tx) => work({
                ...tx,
                query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
                  if (sql.includes('code_attention_owner_state') && sql.includes('revision = code_attention_owner_state.revision + 1')) {
                    if (lockStarted === null) lockStarted = performance.now();
                  }
                  const result = await tx.query<R>(sql, params);
                  appliedQueries.push({ sql, rows: result.length });
                  memorySamples.push(process.memoryUsage().rss);
                  return result;
                },
              })).finally(() => {
                if (lockStarted !== null) lockSpans.push(performance.now() - lockStarted);
              });
            });
            const ignorePromise = request('PATCH', '/api/v1/code/attention/events', {
              action: 'ignore', ids: [recentTarget.id],
            });
            await new Promise<void>((resolve) => setImmediate(resolve));
            const concurrentStarted = performance.now();
            const readPromise = request('PATCH', `/api/v1/code/attention/events/${readTargetRow!.id}/read`);
            const [ignoreResponse, readResponse] = await Promise.all([ignorePromise, readPromise]);
            const concurrentWriteLatencyMs = round(performance.now() - concurrentStarted);
            txSpy.mockRestore();
            expect(ignoreResponse.statusCode, ignoreResponse.body).toBe(200);
            expect(readResponse.statusCode, readResponse.body).toBe(200);
            const groupsAfterSingle = await groupSnapshotRows();
            const afterByAnchor = new Map(groupsAfterSingle.map((row) => [row.anchor_id, row]));
            const beforeByAnchor = new Map(groupsBeforeSingle.map((row) => [row.anchor_id, row]));
            const changedAnchors = groupsBeforeSingle.filter((row) => {
              const next = afterByAnchor.get(row.anchor_id);
              return !next || next.xmin !== row.xmin;
            }).map((row) => row.anchor_id);
            const addedAnchors = groupsAfterSingle
              .filter((row) => !beforeByAnchor.has(row.anchor_id)).map((row) => row.anchor_id);
            expect(changedAnchors).toHaveLength(1);
            expect(addedAnchors).toHaveLength(0);
            for (const row of groupsBeforeSingle) {
              if (row.anchor_id === changedAnchors[0]) continue;
              expect(afterByAnchor.get(row.anchor_id), `${profile}/${total} unrelated group rewritten`).toMatchObject({
                code_session_id: row.code_session_id, kind: row.kind, first_at: row.first_at, xmin: row.xmin,
              });
            }
            const [metaAfterSingle] = await db.query<{ generation: string; dirty: boolean }>(
              `SELECT generation::text AS generation, dirty FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]
            );
            expect(metaAfterSingle).toEqual({ generation: metaBeforeSingle!.generation, dirty: false });
            const partitionSourceQueries = appliedQueries.filter((query) =>
              query.sql.includes('FROM code_attention_events e') &&
              query.sql.includes('ORDER BY e.occurred_at ASC, e.id ASC LIMIT $7'));
            const oldGroupQueries = appliedQueries.filter((query) =>
              query.sql.includes('FROM code_attention_recent_groups') &&
              query.sql.includes('ORDER BY first_at ASC, anchor_id ASC LIMIT $9'));
            expect(partitionSourceQueries.length).toBeLessThanOrEqual(1);
            expect(partitionSourceQueries.every((query) => query.rows <= 100)).toBe(true);
            expect(oldGroupQueries.every((query) => query.rows <= 200)).toBe(true);
            expect(appliedQueries.some((query) => query.sql.includes('ORDER BY e.code_session_id, e.kind, e.occurred_at'))).toBe(false);
            expect(lockSpans.length).toBeGreaterThan(0);
            const lockHoldMs = round(Math.max(...lockSpans));
            expect(lockHoldMs).toBeLessThan(2_000);
            expect(concurrentWriteLatencyMs).toBeLessThan(2_000);
            const memoryPeakBytes = Math.max(...memorySamples);
            const memoryBaselineBytes = memorySamples[0]!;
            const memoryPeakDeltaBytes = memoryPeakBytes - memoryBaselineBytes;
            expect(memorySamples.length).toBeGreaterThan(5);
            expect(memoryPeakDeltaBytes).toBeLessThan(128 * 1024 * 1024);
            const singleChange = {
              profile, totalEvents: total,
              ignoredEventId: recentTarget.id, readEventId: readTargetRow!.id,
              affectedPartition: `${recentGroupForIgnore.sessionId}:${recentGroupForIgnore.kind}`,
              rewrittenGroupRows: changedAnchors.length, addedGroupRows: addedAnchors.length,
              sourceQueryCount: partitionSourceQueries.length,
              sourceRowsRead: partitionSourceQueries.reduce((sum, query) => sum + query.rows, 0),
              oldGroupRowsRead: oldGroupQueries.reduce((sum, query) => sum + query.rows, 0),
              lockHoldMs, lockSpansMs: lockSpans.map(round),
              concurrentWriteLatencyMs, memoryBaselineBytes, memoryPeakBytes, memoryPeakDeltaBytes,
              memorySamples: memorySamples.length, queryCount: appliedQueries.length,
            };
            console.log(`[S13][REAL-SINGLE-CHANGE] ${JSON.stringify(singleChange)}`);

            // 普通追加：真实消息派发 + 失败终态流，从同一真实分区尾部新增一组。
            const appendSession = recentSessions[0]!;
            const [metaBeforeAppend] = await db.query<{ generation: string; source_revision: string }>(
              `SELECT generation::text AS generation, source_revision::text AS source_revision
                 FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]
            );
            const groupsBeforeAppend = await groupSnapshotRows();
            const appendStarted = performance.now();
            const appendRun = await dispatchRun(appendSession);
            const appendEventId = randomUUID();
            await sendStream(appendRun, 'error', appendEventId);
            const appendEndToEndMs = round(performance.now() - appendStarted);
            const [metaAfterAppend] = await db.query<{ generation: string; source_revision: string; dirty: boolean }>(
              `SELECT generation::text AS generation, source_revision::text AS source_revision, dirty
                 FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]
            );
            const groupsAfterAppend = await groupSnapshotRows();
            expect(metaAfterAppend!.generation).toBe(metaBeforeAppend!.generation);
            expect(metaAfterAppend!.dirty).toBe(false);
            expect(BigInt(metaAfterAppend!.source_revision)).toBe(BigInt(metaBeforeAppend!.source_revision) + 1n);
            expect(groupsAfterAppend).toHaveLength(groupsBeforeAppend.length + 1);
            const beforeAppendByAnchor = new Map(groupsBeforeAppend.map((row) => [row.anchor_id, row]));
            const addedAppendAnchors = groupsAfterAppend.filter((row) => !beforeAppendByAnchor.has(row.anchor_id));
            expect(addedAppendAnchors).toHaveLength(1);
            expect(addedAppendAnchors[0]!.source_count).toBe('1');
            expect(addedAppendAnchors[0]!.unread_count).toBe('1');
            for (const row of groupsBeforeAppend) {
              expect(groupsAfterAppend.find((next) => next.anchor_id === row.anchor_id)).toMatchObject({ xmin: row.xmin });
            }
            expect(appendEndToEndMs).toBeLessThan(2_000);
            const appendMetrics = {
              sessionId: appendSession, clientMsgId: appendRun.clientMsgId,
              dispatchSeq: appendRun.dispatchSeq, eventId: appendEventId,
              appendEndToEndMs, generationUnchanged: true,
              groupsBefore: groupsBeforeAppend.length, groupsAfter: groupsAfterAppend.length,
              sourceRevisionBefore: metaBeforeAppend!.source_revision,
              sourceRevisionAfter: metaAfterAppend!.source_revision,
              unrelatedGroupsUnchanged: true, dirty: false,
            };

            // 到期：可控隔离时钟回拨创建真实入口来源到 7 天截止前 3 秒，再推进 4 秒触发到期刷新。
            const expirySession = await createSession();
            const expiryBaseMs = T0Ms - 7 * 24 * 60 * 60 * 1000 + 3_000;
            await clock.set(new Date(expiryBaseMs).toISOString());
            const expiryRun1 = await dispatchRun(expirySession);
            await sendStream(expiryRun1, 'error');
            const expiryRun2 = await dispatchRun(expirySession);
            await sendStream(expiryRun2, 'error');
            await clock.set(T0Iso);
            const expirySourceKeys = [`run:seq:${expiryRun1.dispatchSeq}`, `run:seq:${expiryRun2.dispatchSeq}`];
            const expiryEvents = await db.query<{ id: string; source_key: string }>(
              `SELECT id::text AS id, source_key FROM code_attention_events
                WHERE owner_user_id = $1 AND code_session_id = $2 AND kind = 'failed'
                  AND source_key = ANY($3::text[]) ORDER BY source_key`,
              [ownerId, expirySession, expirySourceKeys]
            );
            expect(expiryEvents).toHaveLength(2);
            expect(expiryEvents.map(({ source_key }) => source_key).sort()).toEqual(expirySourceKeys.sort());
            const expiryIgnoredEvent = expiryEvents.find(({ source_key }) => source_key === `run:seq:${expiryRun1.dispatchSeq}`)!;
            await patchEvents({ action: 'ignore', ids: [expiryIgnoredEvent.id] });
            const expiryPage = await getData('?view=recent&limit=1') as CodeAttentionListDto;
            expect(expiryPage.nextCursor).toBeTruthy();
            const expiryRevisionBefore = (await getData('/counts') as { revision: string }).revision;
            await clock.set(new Date(T0Ms + 4_000).toISOString());
            const expiryStarted = performance.now();
            const expiredCursorResponse = await request(
              'GET', `/api/v1/code/attention?view=recent&limit=1&cursor=${encodeURIComponent(expiryPage.nextCursor!)}`
            );
            const expiryRefreshMs = round(performance.now() - expiryStarted);
            expect(expiredCursorResponse.statusCode).toBe(409);
            expect(expiredCursorResponse.json().error.code).toBe('ATTENTION_CURSOR_STALE');
            const expiredRows = await db.query<{ id: string; settled_reason: string }>(
              `SELECT id::text AS id, settled_reason FROM code_attention_events
                WHERE id = ANY($1::uuid[]) ORDER BY id`,
              [expiryEvents.map(({ id }) => id)]
            );
            expect(expiredRows).toEqual(expiryEvents.map(({ id }) => ({ id, settled_reason: 'expired' })).sort((left, right) => compareIds(left.id, right.id)));
            const afterExpiryCounts = await getData('/counts') as { revision: string };
            expect(BigInt(afterExpiryCounts.revision)).toBeGreaterThan(BigInt(expiryRevisionBefore));
            expect((await getData(`?view=ignored&sessionId=${expirySession}`) as CodeAttentionListDto).ignored).toEqual([]);
            expect(expiryRefreshMs).toBeLessThan(2_000);
            const expiryMetrics = {
              sessionId: expirySession, clockBackdatedAtMs: expiryBaseMs, expiresAtMs: expiryBaseMs + RECENT_WINDOW_MS,
              verifiedDeadlineBeforeMs: T0Ms, verifiedDeadlineAfterMs: T0Ms + 4_000,
              ignoredEventIds: [expiryIgnoredEvent.id], activeEventIds: expiryEvents.map(({ id }) => id),
              expiryRefreshMs, revisionBefore: expiryRevisionBefore, revisionAfter: afterExpiryCounts.revision,
              settledReason: 'expired', settledCount: expiredRows.length,
              ignoredViewForSession: [],
            };

            const record = {
              mode: 'real-entry', profile, totalEvents: total,
              distribution: {
                pendingEvents: pendingCount, recentEvents: recentCount, sessions: sessionCount,
                pendingApprovals: Math.ceil(pendingCount / 2), pendingQuestions: Math.floor(pendingCount / 2),
                recentKinds: [...recentKinds],
                pendingSessions: pendingSessionCount,
                denseGroupCount: profile === 'dense' ? Math.max(90, Math.round(recentCount * 0.09)) : null,
                slotSpacingMinutes: profile === 'dense' ? 12 : 15,
                configuredIgnorePending: pendingIgnoreIds.length,
                configuredReadPending: pendingReadIds.length,
                configuredIgnoreRecent: recentIgnoreIds.length,
                configuredReadRecent: recentReadIds.length,
                readBatchRequests, readChanged, ignoreRequests, distributionMs,
              },
              actual: {
                eventsByKind: eventStats,
                sourceTables: sourceTableStats,
                coldRevision: coldList.revision,
                revision,
                counts: currentList.counts,
                recentGroups: reference.groups.length,
                pendingVisible: reference.pendingRows.length,
                ignoredVisible: reference.ignoredRows.length,
              },
              referenceComparison: {
                groupsCompared: reference.groups.length,
                pendingCompared: reference.pendingRows.length,
                ignoredCompared: reference.ignoredRows.length,
                detailGroupsCompared, detailPagesCompared,
                recentPages: recentPages.pages, pendingPages: pendingPages.pages, ignoredPages: ignoredPages.pages,
                duplicateIds: 0, mismatches: 0, sameRevision: revision,
              },
              replay: {
                questionFramesReplayed: replayQuestionFrames.length,
                approvalFramesReplayed: replayApprovalFrames.length,
                streamDuplicatesReplayed: sampleRuns.failed.length + sampleRuns.root_completed.length,
                abortReplays: abortReplays.length,
                readReplays: readReplayIds.length, ignoreReplays: recentIgnoreIds.length ? 1 : 0,
                revisionBefore: countsBeforeReplay.revision, revisionAfter: countsAfterReplay.revision,
                eventsBefore: eventCountBeforeReplay, eventsAfter: eventCountAfterReplay,
                newEvents: eventCountAfterReplay - eventCountBeforeReplay,
                newGroups: groupsAfterReplay.length - groupsBeforeReplay.length,
                groupsUnchanged: true,
              },
              seederTimingsMs: { recentSeedMs, pendingSeedMs },
              coldRebuildMs, timings,
              plans: plans.map(({ label, endpoint, sql, paramsCount, summary }) => ({ label, endpoint, sql, paramsCount, summary })),
              singleChange, append: appendMetrics, expiry: expiryMetrics,
              environment: {
                ...environmentBase, ...serverInfo,
                testClockSeam: {
                  schema: 'test_clock', searchPath: seam.searchPath,
                  mechanism: 'isolated test database search_path overrides NOW()/clock_timestamp(); product SQL path unchanged',
                  realAnchorMs, clockAnchorMs: T0Ms, anchorOffsetDays: 8,
                  verifiedAtMs: new Date(seam.seam).getTime(), expectedInitialMs: new Date(initialClockIso).getTime(),
                  seedingOnlySyncCommit: 'off via SET LOCAL during source seeding only',
                  measurementSyncCommit: measurementSetting!.synchronous_commit,
                },
              },
              wallClockMs: round(performance.now() - profileStarted),
            };
            realRecords.push(record);
            console.log(`[S13][REAL-PERF] ${JSON.stringify({
              profile, total, groups: reference.groups.length, coldRebuildMs,
              p50p95: Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, [value.p50Ms, value.p95Ms]])),
              appendEndToEndMs, expiryRefreshMs,
              singleChange: {
                lockHoldMs, concurrentWriteLatencyMs, sourceRowsRead: singleChange.sourceRowsRead,
                oldGroupRowsRead: singleChange.oldGroupRowsRead, rewrittenGroupRows: changedAnchors.length,
              },
            })}`);
          } finally {
            worker?.close();
            await bundle.close();
            await clock.close();
            vi.unstubAllEnvs();
            await rm(home, { recursive: true, force: true });
            if (dropDatabase) await dropDatabase();
          }
        }
      }
      if (evidenceDir) {
        await mkdir(evidenceDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const baseName = `real-entry-${stamp}`;
        const summaryFile = path.join(evidenceDir, `${baseName}.json`);
        const plansFile = path.join(evidenceDir, `${baseName}-plans.txt`);
        const samplesFile = path.join(evidenceDir, `${baseName}-samples.json`);
        const manifestFile = path.join(evidenceDir, `${baseName}-manifest.json`);
        const summaryJson = JSON.stringify({
          suite: 'M2-ENG-08/M2-BIZ-09 real Hub API and runtime state machine scale evidence',
          generatedAt: new Date().toISOString(),
          environment: { ...environmentBase, ...serverInfo },
          profiles: realRecords,
        }, null, 2);
        const samplesJson = JSON.stringify(realRecords.map((record) => {
          const item = record as Record<string, unknown>;
          return {
            profile: item.profile, totalEvents: item.totalEvents, timings: item.timings,
            singleChange: item.singleChange, append: item.append, expiry: item.expiry,
          };
        }), null, 2);
        const plansText = realPlanTexts.join('\n');
        await writeFile(summaryFile, summaryJson, 'utf8');
        await writeFile(plansFile, plansText, 'utf8');
        await writeFile(samplesFile, samplesJson, 'utf8');
        const files = [
          { name: path.basename(summaryFile), bytes: Buffer.byteLength(summaryJson, 'utf8'), sha256: sha256(summaryJson) },
          { name: path.basename(plansFile), bytes: Buffer.byteLength(plansText, 'utf8'), sha256: sha256(plansText) },
          { name: path.basename(samplesFile), bytes: Buffer.byteLength(samplesJson, 'utf8'), sha256: sha256(samplesJson) },
        ];
        await writeFile(manifestFile, JSON.stringify({
          generatedAt: new Date().toISOString(), directory: evidenceDir, files,
        }, null, 2), 'utf8');
        console.log(`[S13][REAL-EVIDENCE] ${JSON.stringify({ directory: evidenceDir, manifest: manifestFile, files })}`);
      }
    },
    1_800_000
  );
});