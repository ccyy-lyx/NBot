import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createDbContext, type DbContext } from '../src/db/index.js';
import { dispatchDatabaseUrl, isolatedDispatchDatabase } from './dispatchDatabase.js';

const migrationRoot = fileURLToPath(new URL('../drizzle/', import.meta.url));
const stateMigration = '0049_code_dispatch_state_machine.sql';

async function seedInFlight(db: DbContext, generation?: string) {
  const nodeId = randomUUID();
  const projectId = randomUUID();
  const sessionId = randomUUID();
  await db.query(`INSERT INTO worker_nodes (id, node_key, hostname, platform)
    VALUES ($1, 'migration-probe', 'probe', 'linux')`, [nodeId]);
  await db.query(`INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
    VALUES ($1, $2, 'probe', '/fixture/state-migration')`, [projectId, nodeId]);
  await db.query(`INSERT INTO code_sessions (id, project_id, agent_id, title, status, active_run_id)
    VALUES ($1, $2, 'codex', '旧会话', 'running', 'run-before-upgrade')`, [sessionId, projectId]);
  await db.query(`INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
    VALUES ($1, 'owner', '历史输入', 'before-upgrade')`, [sessionId]);
  await db.query(`INSERT INTO code_send_queue
    (code_session_id, client_msg_id, content, status, lease_token, lease_version, attempts, last_attempt_at)
    VALUES ($1, 'before-upgrade', '历史输入', 'sending', 'lease-before-upgrade', 2, 2, NOW())`, [sessionId]);
  await db.query(`INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, last_seq)
    VALUES ($1, $2, 'run-before-upgrade', 'before-upgrade', 10)`, [sessionId, nodeId]);
  if (generation) {
    await db.query('UPDATE code_sessions SET dispatch_seq = $2, active_dispatch_seq = $2 WHERE id = $1', [sessionId, generation]);
    await db.query('UPDATE code_messages SET dispatch_seq = $2 WHERE code_session_id = $1', [sessionId, generation]);
    await db.query('UPDATE code_turn_runs SET dispatch_seq = $2 WHERE code_session_id = $1', [sessionId, generation]);
  }
  return sessionId;
}

describe('0049 Code 派发状态机向前兼容迁移', () => {
  it('连接串只接受字面回环主机，拒绝驱动查询参数覆盖', () => {
    expect(isolatedDispatchDatabase('postgresql://fixture@127.0.0.1:55432/postgres').port).toBe('55432');
    for (const suffix of ['?host=example.com', '?port=5432', '?options=-c', '']) {
      const address = suffix ? `postgresql://fixture@127.0.0.1:55432/postgres${suffix}` : 'postgresql://fixture@127.0.0.1/postgres';
      expect(() => isolatedDispatchDatabase(address)).toThrow('本机隔离测试集群');
    }
  });
  it('拒绝被覆盖的最终主机前不构造数据库连接', async () => {
    const original = process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
    process.env.NBOT_DISPATCH_TEST_POSTGRES_URL = 'postgresql://fixture@127.0.0.1:55432/postgres?host=example.com';
    try {
      await expect(dispatchDatabaseUrl()).rejects.toThrow('本机隔离测试集群');
    } finally {
      if (original === undefined) delete process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
      else process.env.NBOT_DISPATCH_TEST_POSTGRES_URL = original;
    }
    expect(vi.isMockFunction((await import('pg')).default.Client)).toBe(false);
  });
  it.each([null, '0047', '0048'] as const)('空库或 %s 快照：重复运行保留已有行与租约', async (snapshot) => {
    const fixtureDir = snapshot ? await mkdtemp(path.join(os.tmpdir(), 'dispatch-migrations-')) : null;
    const db = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
    try {
      let sessionId: string | undefined;
      if (snapshot && fixtureDir) {
        const names = (await readdir(migrationRoot)).filter((file) => file.endsWith('.sql') && file.slice(0, 4) <= snapshot);
        await Promise.all(names.map((file) => copyFile(path.join(migrationRoot, file), path.join(fixtureDir, file))));
        await db.runMigrations(fixtureDir);
        sessionId = await seedInFlight(db, snapshot === '0048' ? '17' : undefined);
      }

      const applied = await db.runMigrations();
      expect(applied).toContain(stateMigration);
      if (snapshot === '0048') expect(applied).toEqual([stateMigration]);
      expect(await db.runMigrations()).toEqual([]);
      await db.exec(await readFile(path.join(migrationRoot, stateMigration), 'utf8'));

      const indexes = await db.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = ANY($1::text[])`, [[
        'uq_code_message_dispatch_generation', 'uq_code_message_dispatch_reservation',
        'idx_code_message_dispatch_reconcile', 'idx_code_queue_lease_expiry',
        'idx_code_sessions_stop_unconfirmed', 'idx_code_runs_pending_terminal',
        'idx_code_events_run_replay', 'idx_code_events_run_applied_terminal',
      ]]);
      expect(indexes).toHaveLength(8);
      if (sessionId) {
        const [row] = await db.query(`SELECT s.dispatch_seq::text, s.active_dispatch_seq::text, s.active_run_id,
          s.active_dispatch_client_msg_id, s.dispatch_stop_epoch, s.legacy_dispatch_fenced_at,
          m.content, m.dispatch_seq::text AS input_seq, m.dispatch_transport_state,
          q.status AS queue_status, q.lease_token, q.lease_version::text, q.attempts, q.lease_mode,
          r.last_seq::text, r.dispatch_seq::text AS run_seq, r.terminal_seq
          FROM code_sessions s JOIN code_messages m ON m.code_session_id = s.id
          JOIN code_send_queue q ON q.code_session_id = s.id JOIN code_turn_runs r ON r.code_session_id = s.id
          WHERE s.id = $1`, [sessionId]);
        const generation = snapshot === '0048' ? '17' : null;
        expect(row).toEqual({
          dispatch_seq: generation ?? '0', active_dispatch_seq: generation, active_run_id: 'run-before-upgrade',
          active_dispatch_client_msg_id: null, dispatch_stop_epoch: null, legacy_dispatch_fenced_at: null,
          content: '历史输入', input_seq: generation, dispatch_transport_state: null,
          queue_status: 'sending', lease_token: 'lease-before-upgrade', lease_version: '2', attempts: 2,
          lease_mode: null, last_seq: '10', run_seq: generation, terminal_seq: null,
        });
      }
    } finally {
      await db.close();
      if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
    }
  });
});
