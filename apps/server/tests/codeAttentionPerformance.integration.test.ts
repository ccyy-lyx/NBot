import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { CodeAttentionGroupDto, CodeAttentionListDto } from '@nbot/shared';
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
            expect(planByLabel.get('list#0')).toContain('idx_attention_groups_recent');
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
              method: 'PATCH', url: '/api/v1/code/attention/events', headers: auth,
              payload: { action: 'read', ids: [readTarget!.id] },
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
});