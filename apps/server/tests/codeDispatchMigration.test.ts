import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createDbContext, type DbContext } from '../src/db/index.js';
import {
  LEGACY_UNBOUND_TERMINAL_SEAL_REASON,
  LEGACY_UNBOUND_UNCONFIRMED_REASON,
  LEGACY_UNBOUND_UNSENT_REASON,
  runWorkerDeviceLegacyMigration,
} from '../src/services/workerDeviceMigration.js';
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
      // 后续迁移可以同批应用。下面继续核验派发索引、历史世代和在途租约。
      expect(applied).toContain(stateMigration);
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
          s.active_dispatch_client_msg_id, s.dispatch_stop_epoch::text AS dispatch_stop_epoch,
          (s.legacy_dispatch_fenced_at IS NOT NULL) AS legacy_dispatch_fenced_at,
          m.content, m.dispatch_seq::text AS input_seq, m.dispatch_transport_state,
          q.status AS queue_status, q.lease_token, q.lease_version::text, q.attempts, q.lease_mode,
          r.last_seq::text, r.dispatch_seq::text AS run_seq, r.terminal_seq
          FROM code_sessions s JOIN code_messages m ON m.code_session_id = s.id
          JOIN code_send_queue q ON q.code_session_id = s.id JOIN code_turn_runs r ON r.code_session_id = s.id
          WHERE s.id = $1`, [sessionId]);
        const generation = snapshot === '0048' ? '17' : null;
        // S13：0058 迁移会把无原归属的历史队列行封为 0057 可识别的 canceled 并建立防重跑门，
        // 同时保留租约/尝试等执行证据供补证核对。
        expect(row).toEqual({
          dispatch_seq: generation ?? '0', active_dispatch_seq: generation, active_run_id: 'run-before-upgrade',
          active_dispatch_client_msg_id: null, dispatch_stop_epoch: '1', legacy_dispatch_fenced_at: true,
          content: '历史输入', input_seq: generation, dispatch_transport_state: null,
          queue_status: 'canceled', lease_token: 'lease-before-upgrade', lease_version: '2', attempts: 2,
          lease_mode: null, last_seq: '10', run_seq: generation, terminal_seq: null,
        });
      }
    } finally {
      await db.close();
      if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
    }
  });
});

describe('S13 0057→0058 遗留输入迁移与回退再升级', () => {
  it('遗留直发/队列按证据分流为已停·确认未发·未确认，旧键不可领取且幂等可重跑', async () => {
    const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'dispatch-s13-migrations-'));
    const db = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
    try {
      const names = (await readdir(migrationRoot)).filter(
        (file) => file.endsWith('.sql') && file.slice(0, 4) <= '0057'
      );
      await Promise.all(names.map((file) => copyFile(path.join(migrationRoot, file), path.join(fixtureDir, file))));
      await db.runMigrations(fixtureDir);

      const nodeId = randomUUID();
      const projectId = randomUUID();
      const sessionId = randomUUID();
      await db.query(`INSERT INTO worker_nodes (id, node_key, hostname, platform)
        VALUES ($1, 's13-node', 's13-host', 'win32')`, [nodeId]);
      await db.query(`INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
        VALUES ($1, $2, 's13-project', 'C:/s13')`, [projectId, nodeId]);
      await db.query(`INSERT INTO code_sessions (id, project_id, agent_id, title, status)
        VALUES ($1, $2, 'codex', 'S13 旧会话', 'idle')`, [sessionId, projectId]);

      const addQueue = (key: string, extra: { status?: string; attempts?: number; leaseVersion?: number;
        lastAttemptAt?: boolean; leaseToken?: string; error?: string; content?: string } = {}) =>
        db.query(
          `INSERT INTO code_send_queue
             (code_session_id, client_msg_id, content, workflow_skill, position, status, attempts,
              lease_version, last_attempt_at, lease_token, error)
           VALUES ($1, $2, $3, 'auto', 1, $4, $5, $6, $7, $8, $9)`,
          [sessionId, key, extra.content ?? `正文-${key}`, extra.status ?? 'queued',
            extra.attempts ?? 0, extra.leaseVersion ?? 0, extra.lastAttemptAt ? new Date() : null,
            extra.leaseToken ?? null, extra.error ?? null]
        );
      const addMessage = (key: string, extra: { senderType?: string; state?: string | null; seq?: number | null;
        reservation?: string | null; runId?: string | null; closeReason?: string | null; content?: string } = {}) =>
        db.query(
          `INSERT INTO code_messages
             (code_session_id, sender_type, content, client_msg_id, dispatch_seq, dispatch_transport_state,
              dispatch_reservation_id, dispatch_run_id, dispatch_close_reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [sessionId, extra.senderType ?? 'owner', extra.content ?? `正文-${key}`, key,
            extra.seq ?? null, extra.state ?? null, extra.reservation ?? null, extra.runId ?? null,
            extra.closeReason ?? null]
        );

      // 可信原生行：queued、零尝试零租约零时间且同键无预占/发送/运行/回执痕迹。
      await addQueue('k-trusted');
      await addMessage('k-trusted');
      await addQueue('k-trusted-queue-only');

      // 未确认：存在尝试/租约、消息已预占/派发、运行痕迹、回执字段或旧错误导致无法证明未发。
      await addQueue('k-u1', { attempts: 1, leaseVersion: 1, lastAttemptAt: true, leaseToken: 'lease-u1' });
      await addMessage('k-u1');
      await addQueue('k-u2');
      await addMessage('k-u2', { seq: 5, state: 'call_pending' });
      await addQueue('k-u3');
      await addMessage('k-u3');
      await db.query(`INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, status)
        VALUES ($1, $2, 'run-u3', 'k-u3', 'running')`, [sessionId, nodeId]);
      await addQueue('k-u4');
      await addMessage('k-u4', { reservation: randomUUID(), state: 'reserved' });
      await addQueue('k-u5', { error: '旧错误' });
      await addMessage('k-u5');

      // 已停：已有取消/发送/终态事实，保留终态、去重键与正文。
      await addQueue('k-a1', { status: 'canceled', error: '用户已取消' });
      await addMessage('k-a1', { closeReason: 'canceled' });
      await addQueue('k-a2', { status: 'sent' });
      await addMessage('k-a2', { seq: 7, state: 'acknowledged', runId: 'run-a2', closeReason: 'done' });
      await addQueue('k-a3');
      await addMessage('k-a3', { closeReason: 'done' });

      // 直发遗留：无队列预占且无交接证据按未确认封口；已有终态保留原状。
      await addMessage('k-d1', { state: 'unstarted', content: '直发未确认正文' });
      await addMessage('k-d2', { seq: 2, state: 'invoked', runId: 'run-d2', closeReason: 'done' });
      await addMessage('k-agent-only', { senderType: 'agent' });

      // 0057 → 0058：迁移同时完成遗留归属分流与封口。
      const applied = await db.runMigrations();
      expect(applied).toContain('0058_worker_device_bindings.sql');

      const ledgerRows = await db.query<{
        client_msg_id: string; ownership_kind: string; classification: string; disposition: string;
        reason: string | null; previous_queue_status: string | null; queue_status_after: string | null;
        previous_close_reason: string | null; message_closed: boolean; evidence: Record<string, any>;
      }>(`SELECT client_msg_id, ownership_kind, classification, disposition, reason,
                 previous_queue_status, queue_status_after, previous_close_reason, message_closed, evidence
            FROM worker_device_input_migration_ledger ORDER BY client_msg_id`);
      const byKey = new Map(ledgerRows.map((row) => [row.client_msg_id, row]));
      expect(byKey.has('k-agent-only')).toBe(false);
      expect(ledgerRows).toHaveLength(12);
      expect(byKey.get('k-trusted')).toMatchObject({
        ownership_kind: 'legacy_unbound', classification: 'confirmed_unsent', disposition: 'sealed_canceled',
        reason: LEGACY_UNBOUND_UNSENT_REASON, previous_queue_status: 'queued', queue_status_after: 'canceled',
        message_closed: true,
      });
      expect(byKey.get('k-trusted-queue-only')).toMatchObject({
        classification: 'confirmed_unsent', disposition: 'sealed_canceled', message_closed: false,
      });
      for (const key of ['k-u1', 'k-u2', 'k-u3', 'k-u4', 'k-u5', 'k-d1']) {
        expect(byKey.get(key), key).toMatchObject({
          ownership_kind: 'legacy_unbound', classification: 'unconfirmed', disposition: 'sealed_unconfirmed',
          reason: LEGACY_UNBOUND_UNCONFIRMED_REASON, queue_status_after: key === 'k-d1' ? null : 'canceled',
        });
      }
      expect(byKey.get('k-a1')).toMatchObject({
        classification: 'already_stopped', disposition: 'kept_terminal', previous_queue_status: 'canceled',
        queue_status_after: 'canceled',
      });
      expect(byKey.get('k-a2')).toMatchObject({
        classification: 'already_stopped', disposition: 'kept_terminal', previous_queue_status: 'sent',
        queue_status_after: 'sent',
      });
      expect(byKey.get('k-a3')).toMatchObject({
        classification: 'already_stopped', disposition: 'sealed_canceled', previous_queue_status: 'queued',
        queue_status_after: 'canceled', reason: LEGACY_UNBOUND_TERMINAL_SEAL_REASON,
      });
      expect(byKey.get('k-d2')).toMatchObject({
        classification: 'already_stopped', disposition: 'kept_terminal', queue_status_after: null,
      });

      // 证据字段完整但绝不含租约秘密原文；正文与原去重键不变；原归属字段保持全空。
      const u1Evidence = byKey.get('k-u1')!.evidence;
      expect(u1Evidence.queue).toMatchObject({
        status: 'queued', attempts: 1, leaseVersion: 1, hasLeaseToken: true,
        leaseTransportState: null, runId: null,
      });
      expect(JSON.stringify(u1Evidence)).not.toContain('lease-u1');
      expect(byKey.get('k-trusted')!.evidence.queue).toMatchObject({
        attempts: 0, leaseVersion: 0, lastAttemptAt: null, hasLeaseToken: false,
      });
      const queues = await db.query<{
        client_msg_id: string; status: string; error: string | null; content: string;
        lease_token: string | null; legacy_unbound: boolean; attempts: number;
      }>(`SELECT client_msg_id, status, error, content, lease_token, legacy_unbound, attempts
            FROM code_send_queue ORDER BY client_msg_id`);
      const queueByKey = new Map(queues.map((row) => [row.client_msg_id, row]));
      expect(queueByKey.get('k-trusted')).toMatchObject({
        status: 'canceled', error: LEGACY_UNBOUND_UNSENT_REASON, content: '正文-k-trusted', legacy_unbound: true,
      });
      expect(queueByKey.get('k-u1')).toMatchObject({
        status: 'canceled', error: LEGACY_UNBOUND_UNCONFIRMED_REASON, content: '正文-k-u1',
        lease_token: 'lease-u1', attempts: 1, legacy_unbound: true,
      });
      expect(queueByKey.get('k-a1')).toMatchObject({ status: 'canceled', content: '正文-k-a1', legacy_unbound: true });
      expect(queueByKey.get('k-a2')).toMatchObject({ status: 'sent', content: '正文-k-a2', legacy_unbound: true });
      expect(queueByKey.get('k-a3')).toMatchObject({
        status: 'canceled', error: LEGACY_UNBOUND_TERMINAL_SEAL_REASON, content: '正文-k-a3', legacy_unbound: true,
      });
      const messages = await db.query<{
        client_msg_id: string; sender_type: string; content: string; dispatch_close_reason: string | null;
        dispatch_seq: string | null; dispatch_transport_state: string | null; legacy_unbound: boolean;
      }>(`SELECT client_msg_id, sender_type, content, dispatch_close_reason, dispatch_seq::text AS dispatch_seq,
                 dispatch_transport_state, legacy_unbound
            FROM code_messages ORDER BY client_msg_id`);
      const msgByKey = new Map(messages.map((row) => [row.client_msg_id, row]));
      expect(msgByKey.get('k-trusted')).toMatchObject({
        content: '正文-k-trusted', dispatch_close_reason: 'canceled', legacy_unbound: true,
      });
      expect(msgByKey.get('k-u1')).toMatchObject({ content: '正文-k-u1', dispatch_close_reason: 'canceled', legacy_unbound: true });
      expect(msgByKey.get('k-u2')).toMatchObject({
        dispatch_seq: '5', dispatch_transport_state: 'call_pending', dispatch_close_reason: 'canceled',
      });
      expect(msgByKey.get('k-a2')).toMatchObject({
        dispatch_seq: '7', dispatch_close_reason: 'done', legacy_unbound: true,
      });
      expect(msgByKey.get('k-d1')).toMatchObject({
        content: '直发未确认正文', dispatch_close_reason: 'canceled', legacy_unbound: true,
      });
      expect(msgByKey.get('k-d2')).toMatchObject({ dispatch_close_reason: 'done', legacy_unbound: true });
      expect(queueByKey.has('k-agent-only')).toBe(false);
      expect(msgByKey.get('k-agent-only')).toMatchObject({ sender_type: 'agent', legacy_unbound: false });
      const [ownership] = await db.query<{ bad: number }>(
        `SELECT count(*)::int AS bad FROM code_messages
          WHERE legacy_unbound AND (origin_data_epoch IS NOT NULL OR origin_owner_id IS NOT NULL
            OR origin_sid IS NOT NULL OR origin_permission_generation IS NOT NULL OR target_project_id IS NOT NULL
            OR target_node_id IS NOT NULL OR target_channel IS NOT NULL OR target_install_id IS NOT NULL
            OR target_revision IS NOT NULL OR target_desktop_sid IS NOT NULL OR target_login_generation IS NOT NULL)`
      );
      expect(ownership.bad).toBe(0);
      const [queueOwnership] = await db.query<{ bad: number }>(
        `SELECT count(*)::int AS bad FROM code_send_queue
          WHERE legacy_unbound AND (origin_data_epoch IS NOT NULL OR origin_owner_id IS NOT NULL
            OR origin_sid IS NOT NULL OR origin_permission_generation IS NOT NULL OR target_project_id IS NOT NULL
            OR target_node_id IS NOT NULL OR target_channel IS NOT NULL OR target_install_id IS NOT NULL
            OR target_revision IS NOT NULL OR target_desktop_sid IS NOT NULL OR target_login_generation IS NOT NULL)`
      );
      expect(queueOwnership.bad).toBe(0);
      const [sessionState] = await db.query<{ dispatch_stop_epoch: string; fenced: boolean }>(
        `SELECT dispatch_stop_epoch::text AS dispatch_stop_epoch,
                (legacy_dispatch_fenced_at IS NOT NULL) AS fenced FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(sessionState).toEqual({ dispatch_stop_epoch: '1', fenced: true });
      // 0057 可识别的旧领取/直发扫描看不到任何遗留键。
      expect(await db.query(`SELECT client_msg_id FROM code_send_queue WHERE code_session_id = $1 AND status = 'queued'`, [sessionId]))
        .toEqual([]);
      expect(await db.query(`SELECT client_msg_id FROM code_messages WHERE code_session_id = $1 AND sender_type = 'owner' AND dispatch_close_reason IS NULL`, [sessionId]))
        .toEqual([]);

      // 幂等：再次运行迁移与重复执行 0058 SQL 均不改变台账、正文或终态。
      expect(await runWorkerDeviceLegacyMigration(db)).toMatchObject({ skipped: false, scanned: 0 });
      await db.exec(await readFile(path.join(migrationRoot, '0058_worker_device_bindings.sql'), 'utf8'));
      expect(await runWorkerDeviceLegacyMigration(db)).toMatchObject({ skipped: false, scanned: 0 });
      const [ledgerCount] = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM worker_device_input_migration_ledger'
      );
      expect(ledgerCount.count).toBe(12);

      // 回退期间旧 0057 应用写回的新旧格式行：再次升级时旧格式补分类，合规新格式保持可领取。
      const ownerId = randomUUID();
      const nowEpoch = randomUUID();
      const permissionGeneration = '7';
      const sid = randomUUID();
      const desktopSid = randomUUID();
      await addQueue('k-rollback-old');
      await addMessage('k-rollback-old', { content: '回退期间旧格式正文' });
      await db.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position, status, attempts, lease_version,
            origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation,
            target_project_id, target_node_id, target_channel)
         VALUES ($1, 'k-owned-new', '合规新格式正文', 'auto', 1, 'queued', 0, 0,
                 $2, $3, $4, $5, $6, $7, 'cli')`,
        [sessionId, nowEpoch, ownerId, sid, permissionGeneration, projectId, nodeId]
      );
      await db.query(
        `INSERT INTO code_messages
           (code_session_id, sender_type, content, client_msg_id,
            origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation,
            target_project_id, target_node_id, target_channel)
         VALUES ($1, 'owner', '合规新格式正文', 'k-owned-new', $2, $3, $4, $5, $6, $7, 'cli')`,
        [sessionId, nowEpoch, ownerId, sid, permissionGeneration, projectId, nodeId]
      );
      // 额外桌面合规行用于验证 desktop 约束完整性不被迁移误伤（仅队列行即可）。
      await db.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position, status, attempts, lease_version,
            origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation,
            target_project_id, target_node_id, target_channel, target_install_id, target_revision,
            target_desktop_sid, target_login_generation)
         VALUES ($1, 'k-owned-desktop', '桌面合规正文', 'auto', 1, 'queued', 0, 0,
                 $2, $3, $4, $5, $6, $7, 'desktop', $8, 2, $9, 1)`,
        [sessionId, nowEpoch, ownerId, sid, permissionGeneration, projectId, nodeId,
          randomUUID(), desktopSid]
      );
      const second = await runWorkerDeviceLegacyMigration(db);
      expect(second).toMatchObject({
        skipped: false, scanned: 1, confirmedUnsent: 1, alreadyStopped: 0, unconfirmed: 0, sealedQueues: 1,
      });
      expect(await db.query(`SELECT status, content FROM code_send_queue WHERE client_msg_id = 'k-rollback-old'`))
        .toEqual([{ status: 'canceled', content: '正文-k-rollback-old' }]);
      expect(await db.query(
        `SELECT client_msg_id, status FROM code_send_queue WHERE client_msg_id IN ('k-owned-new','k-owned-desktop') ORDER BY client_msg_id`
      )).toEqual([
        { client_msg_id: 'k-owned-desktop', status: 'queued' },
        { client_msg_id: 'k-owned-new', status: 'queued' },
      ]);
      expect(await db.query(
        `SELECT client_msg_id FROM worker_device_input_migration_ledger
          WHERE client_msg_id IN ('k-owned-new','k-owned-desktop','k-rollback-old') ORDER BY client_msg_id`
      )).toEqual([{ client_msg_id: 'k-rollback-old' }]);
      expect(await db.query(
        `SELECT client_msg_id FROM code_send_queue WHERE code_session_id = $1 AND status = 'queued' ORDER BY client_msg_id`,
        [sessionId]
      )).toEqual([{ client_msg_id: 'k-owned-desktop' }, { client_msg_id: 'k-owned-new' }]);
    } finally {
      await db.close();
      await rm(fixtureDir, { recursive: true, force: true });
    }
  }, 120_000);
});
