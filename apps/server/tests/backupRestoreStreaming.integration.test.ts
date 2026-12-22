import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createApp, type ServerBundle } from '../src/app.js';
import { createDbContext, type DbContext } from '../src/db/index.js';
import {
  type PostgresCopyIngestHandle,
  type RestoreFaultHooks,
  type StagedStatementReader,
} from '../src/db/backupRestoreConnection.js';
import { encryptBuffer } from '../src/lib/crypto.js';
import { BackupService } from '../src/services/backupService.js';
import {
  RESTORE_UNCOMMITTED_DETAIL,
  RESTORE_VALIDATION_DETAIL,
} from '../src/services/backupRestoreMaintenance.js';
import {
  createEmptyRestoreMetrics,
  RestoreSqlReplayer,
  type RestoreExecutionMetrics,
  type RestoreSqlExecutor,
} from '../src/services/backupRestoreSql.js';
import {
  cleanupStaleRestoreStaging,
  decodeBackupEnvelopeFromFile,
  readStagedText,
  RestoreStagingArea,
  RestoreValidationError,
  RESTORE_MAX_PG_ARCHIVE_BYTES,
} from '../src/services/backupRestoreArchive.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const testMasterKey = 'nbot-s12-stream-master-key-32bytes!';
const testBackupKey = 'nbot-s12-stream-backup-key-32bytes!!';
const testJwtSecret = 'nbot-s12-stream-jwt-secret-32bytes!';
const migrationsDir = fileURLToPath(new URL('../drizzle/', import.meta.url));
const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);
const stagingRoot = path.join(os.tmpdir(), 'nbot-restore-staging-v1');
const pgToolsReady = spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).status === 0
  && spawnSync('pg_restore', ['--version'], { encoding: 'utf8' }).status === 0
  && spawnSync('pg_ctl', ['--version'], { encoding: 'utf8' }).status === 0;
const opensslPath = (() => {
  if (spawnSync('openssl', ['version'], { encoding: 'utf8' }).status === 0) return 'openssl';
  const gitOpenSsl = 'C:/Program Files/Git/usr/bin/openssl.exe';
  return existsSync(gitOpenSsl) ? gitOpenSsl : null;
})();

interface HttpResult {
  status: number;
  headers: Headers;
  body: any;
  text: string;
}

async function httpJson(
  baseUrl: string,
  method: string,
  pathname: string,
  options: { token?: string; body?: unknown } = {}
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers, body });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

async function startHttp(bundle: ServerBundle): Promise<{ baseUrl: string; wsBase: string }> {
  const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
  return { baseUrl: address, wsBase: address.replace(/^http/, 'ws') };
}

async function startMemoryWebDav() {
  const objects = new Map<string, Buffer>();
  let getCount = 0;
  const server = http.createServer(async (req, res) => {
    const key = (req.url ?? '/').split('?')[0]!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (req.method === 'MKCOL') {
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(201);
      res.end('Created');
      return;
    }
    if (req.method === 'GET') {
      getCount += 1;
      const found = objects.get(key);
      if (!found) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(found.byteLength) });
      res.end(found);
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const endpoint = `http://127.0.0.1:${port}/dav`;
  return {
    endpoint,
    objects,
    getCount: () => getCount,
    async put(objectKey: string, body: Buffer) {
      const res = await fetch(`${endpoint}/${objectKey}`, { method: 'PUT', body });
      if (!res.ok) throw new Error('dav put failed');
    },
    async get(objectKey: string): Promise<Buffer> {
      const res = await fetch(`${endpoint}/${objectKey}`);
      if (!res.ok) throw new Error('dav get failed');
      return Buffer.from(await res.arrayBuffer());
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function setupOwnerHttp(baseUrl: string, label: string) {
  const setup = await httpJson(baseUrl, 'POST', '/api/v1/auth/setup-owner', {
    body: {
      username: `owner_${label}_${randomUUID().slice(0, 6)}`,
      displayName: '主人',
      password: 'Password#2026',
    },
  });
  expect(setup.status).toBe(201);
  return {
    token: setup.body.data.accessToken as string,
    userId: setup.body.data.user.id as string,
  };
}

async function createOwnerAndFamily(baseUrl: string, label: string) {
  const owner = await setupOwnerHttp(baseUrl, label);
  const invite = await httpJson(baseUrl, 'POST', '/api/v1/family/invites', {
    token: owner.token,
    body: { expiresHours: 24, maxUses: 1 },
  });
  expect(invite.status).toBe(201);
  const joined = await httpJson(baseUrl, 'POST', '/api/v1/auth/join-invite', {
    body: {
      inviteCode: invite.body.data.code,
      username: `family_${label}_${randomUUID().slice(0, 6)}`,
      displayName: '家人',
      password: 'Family#2026',
      deviceType: 'web',
    },
  });
  expect(joined.status).toBe(201);
  return {
    owner,
    family: {
      token: joined.body.data.accessToken as string,
      userId: joined.body.data.user.id as string,
    },
  };
}

async function configureWebDavHttp(baseUrl: string, ownerToken: string, endpoint: string, prefix: string) {
  const saved = await httpJson(baseUrl, 'PUT', '/api/v1/settings/backup', {
    token: ownerToken,
    body: {
      targetType: 'webdav',
      endpoint,
      bucket: '',
      region: 'auto',
      prefix,
      accessKey: '',
      secretKey: '',
      username: 'u',
      password: 'p',
      cronExpr: '0 3 * * *',
      retentionDays: 7,
      enabled: false,
    },
  });
  expect(saved.status).toBe(200);
  expect(saved.body.data.configured).toBe(true);
}

async function createManualBackupHttp(baseUrl: string, ownerToken: string) {
  const res = await httpJson(baseUrl, 'POST', '/api/v1/backups/run', { token: ownerToken });
  expect(res.status).toBe(200);
  return res.body.data.run as {
    id: string;
    status: string;
    objectKey: string;
    sizeBytes: number;
    sha256Hex: string;
  };
}

function wrapNativeEnvelope(archive: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from('NBOTBK01', 'ascii'),
    encryptBuffer(
      gzipSync(
        Buffer.from(
          JSON.stringify({
            format: 'pg_custom',
            exportedAt: new Date().toISOString(),
            pgDumpBase64: archive.toString('base64'),
          }),
          'utf8'
        )
      ),
      testBackupKey
    ),
  ]);
}

interface PgRestorePeakRssMonitor {
  readonly backend: 'powershell' | 'procfs' | 'unsupported';
  readonly childPid: number | null;
  readonly supported: boolean;
  readonly missingEvidence: string | null;
  readonly stopped: boolean;
  stop: () => Promise<Map<number, number>>;
}

interface PgRestoreRssMonitorOptions {
  platform?: NodeJS.Platform;
  procRoot?: string;
  parentPid?: number;
  pollIntervalMs?: number;
}

/** Linux 监视子进程：按 1ms 间隔只查看本次测试进程的直接子进程，用 /proc/<pid>/status 的 VmHWM（缺失时回退 VmRSS）记录 pg_restore 峰值 RSS。 */
const LINUX_PROC_MONITOR_SCRIPT = String.raw`
const fs = require('fs');
const path = require('path');
const procRoot = process.argv[1] || '/proc';
const parentPid = process.argv[2] || String(process.ppid);
const pollMs = Math.max(1, Number.parseInt(process.argv[3] || '1', 10) || 1);
const peaks = new Map();
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}
function listChildren() {
  const taskDir = path.join(procRoot, String(parentPid), 'task');
  let tids = null;
  try {
    tids = fs.readdirSync(taskDir);
  } catch {
    tids = null;
  }
  if (tids) {
    const pids = new Set();
    let readable = false;
    for (const tid of tids) {
      const raw = readText(path.join(taskDir, String(tid), 'children'));
      if (raw === null) continue;
      readable = true;
      for (const token of raw.trim().split(/\s+/)) {
        if (/^\d+$/.test(token)) pids.add(Number(token));
      }
    }
    if (readable) return Array.from(pids);
  }
  let entries = [];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  const pids = new Set();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    const comm = readText(path.join(procRoot, entry, 'comm'));
    if (comm && comm.trim() === 'pg_restore') pids.add(pid);
  }
  return Array.from(pids);
}
function readPeakBytes(pid) {
  const status = readText(path.join(procRoot, String(pid), 'status'));
  if (!status) return 0;
  let hwm = 0;
  let rss = 0;
  for (const line of status.split(/\r?\n/)) {
    const match = /^(VmHWM|VmRSS):\s*(\d+)\s*kB/.exec(line);
    if (!match) continue;
    const bytes = Number(match[2]) * 1024;
    if (match[1] === 'VmHWM') hwm = bytes;
    else rss = bytes;
  }
  return hwm || rss;
}
function tick() {
  for (const pid of listChildren()) {
    const comm = readText(path.join(procRoot, String(pid), 'comm'));
    if (!comm || comm.trim() !== 'pg_restore') continue;
    const peak = readPeakBytes(pid);
    if (peak <= 0) continue;
    const previous = peaks.get(pid) || 0;
    if (peak > previous) {
      peaks.set(pid, peak);
      process.stdout.write(String(pid) + ':' + String(peak) + '\n');
    }
  }
}
process.stdout.write('READY\n');
setInterval(tick, pollMs);
`;

function unsupportedRssMonitor(reason: string): PgRestorePeakRssMonitor {
  return {
    backend: 'unsupported',
    childPid: null,
    supported: false,
    missingEvidence: reason,
    stopped: true,
    stop: async () => new Map<number, number>(),
  };
}

/** 启动独立监视进程并统一处理 READY、按 PID 峰值输出及 SIGKILL 回收；异常退出会在 missingEvidence 明确标识。 */
async function startSpawnedPgRestoreRssMonitor(input: {
  backend: 'powershell' | 'procfs';
  command: string;
  args: string[];
  label: string;
}): Promise<PgRestorePeakRssMonitor> {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(input.command, input.args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch (error) {
    return unsupportedRssMonitor(
      `${input.label} spawn failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const peaks = new Map<number, number>();
  let pending = '';
  let readySeen = false;
  let closed = false;
  let stopping = false;
  let missingEvidence: string | null = null;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  child.once('error', (error) => {
    if (!missingEvidence) missingEvidence = `${input.label} error: ${error.message}`;
    if (!child.pid) {
      closed = true;
      resolveClosed();
    }
    resolveReady();
  });
  child.once('close', (code, signal) => {
    closed = true;
    if (!stopping && !missingEvidence) {
      missingEvidence = `${input.label} exited during restore (code=${String(code)}, signal=${String(signal)})`;
    }
    resolveReady();
    resolveClosed();
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line === 'READY') {
        readySeen = true;
        resolveReady();
        continue;
      }
      const match = /^(\d+):(\d+)$/.exec(line);
      if (!match) continue;
      const pid = Number.parseInt(match[1]!, 10);
      const peak = Number.parseInt(match[2]!, 10);
      if (!Number.isFinite(pid) || !Number.isFinite(peak) || peak <= 0) continue;
      peaks.set(pid, Math.max(peaks.get(pid) ?? 0, peak));
    }
  });
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), 5000);
    timer.unref?.();
  });
  const readyOutcome = await Promise.race([ready.then(() => 'ready' as const), timeout]);
  if (timer) clearTimeout(timer);
  if (!readySeen && !missingEvidence) {
    missingEvidence = readyOutcome === 'timeout'
      ? `${input.label} not ready within 5000ms`
      : `${input.label} closed before becoming ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)})`;
  }
  let stopPromise: Promise<Map<number, number>> | null = null;
  const stop = (): Promise<Map<number, number>> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      stopping = true;
      if (!closed) {
        try {
          child.kill('SIGKILL');
        } catch {
          // 终止失败由下方回收超时兜底报错
        }
        let waitTimer: NodeJS.Timeout | null = null;
        try {
          const exited = await Promise.race([
            closedPromise.then(() => true),
            new Promise<boolean>((resolve) => {
              waitTimer = setTimeout(() => resolve(false), 3000);
              waitTimer.unref?.();
            }),
          ]);
          if (!exited) throw new Error(`${input.label} monitor did not exit after SIGKILL`);
        } finally {
          if (waitTimer) clearTimeout(waitTimer);
        }
      }
      child.stdout?.removeAllListeners();
      return new Map(peaks);
    })();
    return stopPromise;
  };
  return {
    backend: input.backend,
    childPid: child.pid ?? null,
    get supported() {
      return missingEvidence === null;
    },
    get missingEvidence() {
      return missingEvidence;
    },
    get stopped() {
      return closed;
    },
    stop,
  };
}

/**
 * 按平台启动 pg_restore 峰值 RSS 监视：Windows 用 PowerShell Get-Process，Linux 用 /proc 直接子进程状态，
 * 其它平台明确返回缺证据，不伪造 0 峰值通过。
 */
async function startPgRestorePeakRssMonitor(
  options: PgRestoreRssMonitorOptions = {}
): Promise<PgRestorePeakRssMonitor> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const script =
      'Write-Output "READY"; $peaks=@{}; for($i=0;$i -lt 12000;$i++){ foreach($p in (Get-Process -Name pg_restore -ErrorAction SilentlyContinue)){ $id=[int]$p.Id; $peak=[int64]$p.PeakWorkingSet64; if((-not $peaks.ContainsKey($id)) -or $peak -gt $peaks[$id]){ $peaks[$id]=$peak; Write-Output ("{0}:{1}" -f $id,$peak) } }; Start-Sleep -Milliseconds 15 }';
    return startSpawnedPgRestoreRssMonitor({
      backend: 'powershell',
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', script],
      label: 'pg_restore PowerShell RSS monitor',
    });
  }
  if (platform === 'linux') {
    const procRoot = options.procRoot ?? '/proc';
    if (!procRoot || !existsSync(procRoot)) {
      return unsupportedRssMonitor('Linux /proc filesystem is unavailable; child RSS evidence missing');
    }
    const parentPid = options.parentPid ?? process.pid;
    const pollIntervalMs = Math.max(1, Math.floor(options.pollIntervalMs ?? 1));
    return startSpawnedPgRestoreRssMonitor({
      backend: 'procfs',
      command: process.execPath,
      args: ['-e', LINUX_PROC_MONITOR_SCRIPT, procRoot, String(parentPid), String(pollIntervalMs)],
      label: 'pg_restore /proc RSS monitor',
    });
  }
  return unsupportedRssMonitor(
    `platform ${platform} does not support pg_restore peak RSS sampling; child RSS evidence missing`
  );
}

interface RestoreHubRssSamples {
  maxInputRss: number;
  inputSampleCount: number;
  maxReplayRss: number;
  replaySampleCount: number;
  replayCopySampleCount: number;
  maxReplayCopyBytes: number;
}

interface RestoreHubRssSampler {
  samples: RestoreHubRssSamples;
  stop: () => Promise<void>;
}

const RESTORE_INPUT_SAMPLE_STAGES = new Set([
  'accepted',
  'download',
  'precheck',
  'maintenance',
  'transaction',
  'lock',
  'credential',
  'begin',
]);

/** 按真实诊断阶段采样 Hub 峰值 RSS，并在 stop 时等待循环退出；循环异常在 stop 中显式抛出。 */
function createHubRssSampler(
  getDiagnostics: () => ReturnType<BackupService['getRestoreDiagnostics']>,
  onObserved?: (diagnostics: ReturnType<BackupService['getRestoreDiagnostics']>) => Promise<void> | void
): RestoreHubRssSampler {
  const samples: RestoreHubRssSamples = {
    maxInputRss: 0,
    inputSampleCount: 0,
    maxReplayRss: 0,
    replaySampleCount: 0,
    replayCopySampleCount: 0,
    maxReplayCopyBytes: 0,
  };
  let stopped = false;
  let loopFailed = false;
  let loopError: unknown;
  const loop = (async () => {
    while (!stopped) {
      try {
        const diagNow = getDiagnostics();
        const rss = process.memoryUsage().rss;
        if (RESTORE_INPUT_SAMPLE_STAGES.has(diagNow.stage)) {
          samples.maxInputRss = Math.max(samples.maxInputRss, rss);
          samples.inputSampleCount += 1;
        }
        if (diagNow.stage === 'replay') {
          samples.maxReplayRss = Math.max(samples.maxReplayRss, rss);
          samples.replaySampleCount += 1;
          if (diagNow.metrics.copyDataBytes > 0) {
            samples.replayCopySampleCount += 1;
            samples.maxReplayCopyBytes = Math.max(samples.maxReplayCopyBytes, diagNow.metrics.copyDataBytes);
          }
        }
        if (onObserved) await onObserved(diagNow);
      } catch (error) {
        loopFailed = true;
        loopError = error;
        break;
      }
      if (stopped) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  })();
  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    stopPromise = loop.then(() => {
      if (loopFailed) throw loopError;
    });
    return stopPromise;
  };
  return { samples, stop };
}

/** 统一托管 Hub 采样循环与子进程监视；无论恢复请求成功或抛错，finally 都会停止循环并回收监视子进程。 */
async function runWithRestoreMonitors<T>(options: {
  startSampler: () => RestoreHubRssSampler;
  startChildMonitor: () => Promise<PgRestorePeakRssMonitor>;
  action: () => Promise<T>;
}): Promise<{
  result: T;
  samples: RestoreHubRssSamples;
  childPeaks: Map<number, number>;
  childMonitor: PgRestorePeakRssMonitor;
}> {
  const childMonitor = await options.startChildMonitor();
  let sampler: RestoreHubRssSampler | null = null;
  let result: T | undefined;
  let failed = false;
  let failure: unknown;
  let childPeaks = new Map<number, number>();
  try {
    sampler = options.startSampler();
    result = await options.action();
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    try {
      if (sampler) await sampler.stop();
    } catch (error) {
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
    try {
      childPeaks = await childMonitor.stop();
    } catch (error) {
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
  }
  if (failed) throw failure;
  if (!sampler) throw new Error('RSS sampler was not started');
  return { result: result as T, samples: sampler.samples, childPeaks, childMonitor };
}

function wrapLogicalEnvelope(tables: Record<string, Array<Record<string, unknown>>>): Buffer {
  return Buffer.concat([
    Buffer.from('NBOTBK01', 'ascii'),
    encryptBuffer(
      gzipSync(
        Buffer.from(
          JSON.stringify({
            format: 'nbot_logical_v1',
            exportedAt: new Date().toISOString(),
            tables,
          }),
          'utf8'
        )
      ),
      testBackupKey
    ),
  ]);
}

async function readPoolIdentityOnClient(client: pg.PoolClient) {
  const result = await client.query<{
    pid: number;
    statement_timeout: string;
    lock_timeout: string;
    row_security: string;
    search_path: string;
  }>(`SELECT pg_backend_pid()::int AS pid,
             current_setting('statement_timeout') AS statement_timeout,
             current_setting('lock_timeout') AS lock_timeout,
             current_setting('row_security') AS row_security,
             current_setting('search_path') AS search_path`);
  return result.rows[0]!;
}

async function snapshotCoreDb(db: DbContext) {
  const tables = [
    'users', 'conversations', 'conversation_members', 'chat_messages', 'chat_pdf_drafts',
    'code_attention_meta', 'code_attention_owner_state', 'code_attention_events',
    'code_session_context_cache', '_nbot_migrations',
  ];
  const rows: Record<string, unknown> = {};
  for (const table of tables) rows[table] = await db.query(`SELECT * FROM ${table} ORDER BY 1`);
  const columns = await db.query(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name, ordinal_position`,
    [tables.filter((table) => table !== '_nbot_migrations')]
  );
  const constraints = await db.query(
    `SELECT conname, contype, conrelid::regclass::text AS table_name
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY conname`
  );
  let sequence: unknown[] = [];
  const seqPresent = await db.query<{ present: string | null }>(
    `SELECT to_regclass('public.s12_restore_seq')::text AS present`
  );
  if (seqPresent[0]?.present) {
    sequence = await db.query(
      `SELECT last_value::text AS last_value, is_called FROM public.s12_restore_seq`
    );
  }
  return { rows, columns, constraints, sequence };
}

async function readBindingRow(db: DbContext, ownerId: string, requestId: string) {
  return db.query<{
    id: string;
    trigger_type: string;
    status: string;
    object_key: string | null;
    error_detail: string | null;
    request_id: string | null;
    request_owner_id: string | null;
    request_owner_token_version: number | null;
  }>(
    `SELECT id, trigger_type, status, object_key, error_detail,
            request_id, request_owner_id, request_owner_token_version
       FROM backup_runs
      WHERE request_owner_id = $1 AND request_id = $2`,
    [ownerId, requestId]
  );
}

async function assertRequestIdentitySchema(db: DbContext) {
  const columns = await db.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'backup_runs'
        AND column_name = ANY($1::text[]) ORDER BY column_name`,
    [['request_id', 'request_owner_id', 'request_owner_token_version']]
  );
  expect(columns.map((row) => row.column_name)).toEqual([
    'request_id', 'request_owner_id', 'request_owner_token_version',
  ]);
  const index = await db.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'backup_runs'
        AND indexname = 'uq_backup_runs_request_owner_request'`
  );
  expect(index).toHaveLength(1);
  expect(index[0]!.indexdef).toMatch(/UNIQUE INDEX/i);
  expect(index[0]!.indexdef).toMatch(/WHERE \(request_id IS NOT NULL\)/i);
}

async function insertMigrationFixtureDir(lastFile: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s12-migrations-'));
  for (const file of await readdir(migrationsDir)) {
    if (file.endsWith('.sql') && file <= lastFile) {
      await copyFile(path.join(migrationsDir, file), path.join(dir, file));
    }
  }
  return dir;
}

function createStubBackupService(dbContext: DbContext, databaseUrl: string) {
  return new BackupService({
    dbContext,
    clientHub: { broadcastToRole: () => undefined } as never,
    logger: { warn: () => undefined, info: () => undefined, error: () => undefined } as never,
    masterKey: testMasterKey,
    backupKey: testBackupKey,
    databaseUrl,
    enableScheduler: false,
  });
}

interface FakeCopyBlock {
  command: string;
  chunks: Buffer[];
  ended: boolean;
  aborted: boolean;
}

class FakeRestoreExecutor implements RestoreSqlExecutor {
  readonly statements: string[] = [];
  readonly copyBlocks: FakeCopyBlock[] = [];
  readonly staged: Array<{ totalBytes: number; plaintext: Buffer; rawFile: Buffer; markerInRaw: boolean }> = [];
  onCopyWrite?: (bytes: number) => Promise<void> | void;

  constructor(private readonly stagingDir: string, private readonly marker?: string) {}

  async executeStatement(sqlText: string): Promise<void> {
    this.statements.push(sqlText);
  }

  async executeStagedStatement(
    reader: StagedStatementReader,
    options: { deadlineAt: number; onBackpressure?: () => void; onChunkSent?: (bytes: number) => void }
  ): Promise<void> {
    const files = await readdir(this.stagingDir);
    const stagedFile = files.find((name) => name.startsWith('stmt-') && name.endsWith('.stg'));
    let rawFile = Buffer.alloc(0);
    if (stagedFile) rawFile = await readFile(path.join(this.stagingDir, stagedFile));
    const chunks: Buffer[] = [];
    await reader.streamPlaintext(async (chunk) => {
      chunks.push(Buffer.from(chunk));
      options.onChunkSent?.(chunk.length);
    });
    await reader.close();
    const plaintext = Buffer.concat(chunks);
    this.staged.push({
      totalBytes: reader.totalBytes,
      plaintext,
      rawFile,
      markerInRaw: this.marker ? rawFile.includes(Buffer.from(this.marker)) : false,
    });
    void options.onBackpressure;
  }

  startCopyStream(
    command: string,
    observer?: { onBackpressure?: () => void; onBuffered?: (bytes: number) => void }
  ): PostgresCopyIngestHandle {
    const block: FakeCopyBlock = { command, chunks: [], ended: false, aborted: false };
    this.copyBlocks.push(block);
    return {
      write: async (chunk: Buffer) => {
        await this.onCopyWrite?.(chunk.length);
        observer?.onBuffered?.(chunk.length);
        block.chunks.push(Buffer.from(chunk));
      },
      end: async () => {
        block.ended = true;
      },
      abort: () => {
        block.aborted = true;
      },
      bufferedBytes: () => 0,
    };
  }
}

async function runFakeReplayer(
  chunks: Buffer[],
  options: {
    stagingDir: string;
    executor: FakeRestoreExecutor;
    faults?: RestoreFaultHooks;
    metrics?: RestoreExecutionMetrics;
  }
): Promise<{ metrics: RestoreExecutionMetrics; replayer: RestoreSqlReplayer }> {
  const metrics = options.metrics ?? createEmptyRestoreMetrics();
  const replayer = new RestoreSqlReplayer({
    executor: options.executor,
    stagingDir: options.stagingDir,
    stagingKey: randomBytes(32),
    metrics,
    remainingPerfMs: () => 60_000,
    faults: options.faults,
  });
  const done = new Promise<void>((resolve, reject) => {
    replayer.once('finish', resolve);
    replayer.once('error', reject);
  });
  done.catch(() => undefined);
  for (const chunk of chunks) {
    if (!replayer.write(chunk)) {
      await Promise.race([
        once(replayer, 'drain'),
        done,
      ]);
    }
  }
  replayer.end();
  await done;
  return { metrics, replayer };
}

async function expectReplayReject(
  chunks: Buffer | Buffer[],
  stagingDir: string,
  expectedCode: string,
  marker?: string
): Promise<void> {
  const executor = new FakeRestoreExecutor(stagingDir, marker);
  let caught: unknown = null;
  try {
    await runFakeReplayer(Buffer.isBuffer(chunks) ? [chunks] : chunks, { stagingDir, executor });
  } catch (error) {
    caught = error;
  }
  expect(caught).not.toBeNull();
  expect(String((caught as { code?: unknown }).code)).toBe(expectedCode);
}

function splitChunksAt(buffer: Buffer, positions: number[]): Buffer[] {
  const sorted = [...new Set(positions.filter((pos) => pos > 0 && pos < buffer.length))].sort((a, b) => a - b);
  const chunks: Buffer[] = [];
  let start = 0;
  for (const pos of sorted) {
    chunks.push(buffer.subarray(start, pos));
    start = pos;
  }
  chunks.push(buffer.subarray(start));
  return chunks;
}

function runPgCtlSilent(args: string[], timeoutMs = 45_000): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn('pg_ctl', args, { stdio: 'ignore', windowsHide: true });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // 忽略
      }
      resolve(null);
    }, timeoutMs);
    child.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function runPgTool(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; allowFailure?: boolean; timeoutMs?: number } = {}
) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(`${command} failed (${result.status}): ${result.stderr ?? ''}`);
  }
  return result;
}

describe('S12 大归档分段恢复：SQL 词法、暂存与 COPY 回放', () => {
  it('增量词法处理假 COPY 字样、dollar quote、注释、跨块 UTF-8、CRLF 结束行与长行并跳过超时设置', async () => {
    const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s12-lex-'));
    try {
      const token = 'abcDEF0123456789';
      const longLine = '长行'.repeat(40_000);
      const copyData =
        `第一行-中文-😀\tvalue\\n\n` +
        `abc\\.不是结束\n` +
        `\\\\.不是结束\n` +
        `${longLine}\n` +
        `最后一行\r\n`;
      const script =
        `\\restrict ${token}\n\n` +
        `-- 头部注释\n` +
        `SET statement_timeout = 0;\n` +
        `SET lock_timeout = 0;\n` +
        `SET idle_in_transaction_session_timeout = 0;\n` +
        `SET client_encoding = 'UTF8';\n` +
        `SET standard_conforming_strings = on;\n` +
        `SELECT pg_catalog.set_config('search_path', '', false);\n` +
        `SET check_function_bodies = false;\n` +
        `SET row_security = off;\n` +
        `CREATE SEQUENCE public.s12_seq;\n` +
        `SELECT pg_catalog.setval('public.s12_seq', 42, true);\n` +
        `CREATE FUNCTION public.fake_copy() RETURNS text LANGUAGE plpgsql AS $fn$\n` +
        `BEGIN\n` +
        `  -- COPY public.fake FROM stdin;\n` +
        `  RETURN '假字符串 COPY public.fake FROM stdin; \\\\. \\' 继续; 还有分号';\n` +
        `END $fn$;\n` +
        `/* 嵌套注释 /* 里面有 ; 和 COPY public.fake FROM stdin; */ 结束 */\n` +
        `CREATE TABLE public.lex_test (a text DEFAULT 'x;''y', b text DEFAULT E'\\n;');\n` +
        `COPY public.chat_messages (content) FROM stdin;\r\n` +
        copyData.replace(/\n/g, '\r\n') +
        `\\.\r\n` +
        `-- 尾部注释\n` +
        `\\unrestrict ${token}\n`;
      const input = Buffer.from(script, 'utf8');
      // 故意在 UTF-8 多字节字符与长行中间切块，验证跨块状态与 COPY 字节保持。
      const emojiIndex = input.indexOf(Buffer.from('😀', 'utf8'));
      const chineseIndex = input.indexOf(Buffer.from('长', 'utf8'));
      const chunks = splitChunksAt(input, [
        emojiIndex + 1,
        emojiIndex + 2,
        chineseIndex + 1,
        Math.floor(input.length / 3),
        Math.floor(input.length / 2),
        Math.floor((input.length * 2) / 3),
      ]);
      const executor = new FakeRestoreExecutor(stagingDir);
      const { metrics } = await runFakeReplayer(chunks, { stagingDir, executor });
      expect(executor.statements).toHaveLength(5);
      expect(executor.statements.some((stmt) => stmt.includes('SET check_function_bodies = false'))).toBe(true);
      expect(executor.statements.some((stmt) => stmt.includes('CREATE SEQUENCE public.s12_seq'))).toBe(true);
      expect(executor.statements.some((stmt) => stmt.includes("setval('public.s12_seq', 42, true)"))).toBe(true);
      expect(executor.statements.some((stmt) => stmt.includes('CREATE FUNCTION public.fake_copy'))).toBe(true);
      expect(executor.statements.some((stmt) => stmt.includes('假字符串 COPY public.fake FROM stdin;'))).toBe(true);
      expect(executor.statements.some((stmt) => stmt.includes('CREATE TABLE public.lex_test'))).toBe(true);
      expect(executor.copyBlocks).toHaveLength(1);
      expect(executor.copyBlocks[0]!.command).toBe('COPY public.chat_messages (content) FROM stdin;');
      expect(Buffer.concat(executor.copyBlocks[0]!.chunks).toString('utf8')).toBe(copyData.replace(/\n/g, '\r\n'));
      expect(executor.copyBlocks[0]!.ended).toBe(true);
      expect(metrics.skippedSqlStatementCount).toBe(7);
      expect(metrics.copyBlockCount).toBe(1);
      expect(metrics.copyDataBytes).toBeGreaterThan(200_000);
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  it('超过 1 MiB 的普通语句写入私有加密暂存，文件不含明文标记且回放字节完整', async () => {
    const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s12-stg-'));
    try {
      const marker = `STAGE_MARKER_${randomUUID()}`;
      const token = 'stageToken';
      const body = `-- ${'x'.repeat(1_150_000)}\n  RETURN '${marker}';\n`;
      const script =
        `\\restrict ${token}\n` +
        `CREATE FUNCTION public.big_fn() RETURNS text LANGUAGE plpgsql AS $big$\n` +
        body +
        `$big$;\n` +
        `\\unrestrict ${token}\n`;
      const input = Buffer.from(script, 'utf8');
      const chunks = splitChunksAt(input, [10, 4096, 70_000, 1_050_000, 1_200_000]);
      const executor = new FakeRestoreExecutor(stagingDir, marker);
      const { metrics } = await runFakeReplayer(chunks, { stagingDir, executor });
      expect(executor.staged).toHaveLength(1);
      const staged = executor.staged[0]!;
      expect(staged.totalBytes).toBeGreaterThan(1024 * 1024);
      expect(staged.plaintext.toString('utf8')).toBe(
        `CREATE FUNCTION public.big_fn() RETURNS text LANGUAGE plpgsql AS $big$\n` + body + `$big$;`
      );
      expect(staged.rawFile.subarray(0, 8).toString('ascii')).toBe('NBOTSTG1');
      expect(staged.markerInRaw).toBe(false);
      expect(metrics.stagedStatementCount).toBe(1);
      expect(metrics.stagedStatementBytes).toBe(staged.totalBytes);
      expect(metrics.maxStagedStatementBytes).toBe(staged.totalBytes);
      expect(metrics.stagedChunkCount).toBeGreaterThan(1);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  it('拒绝自提交、外部程序 COPY、未配对控制行、非重建序列 setval、泛化 CASCADE 与缺失 COPY 终止行', async () => {
    const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s12-reject-'));
    try {
      const wrap = (body: string, token = 'tok') => Buffer.from(`\\restrict ${token}\n${body}\n\\unrestrict ${token}\n`, 'utf8');
      await expectReplayReject(wrap('COMMIT;'), stagingDir, 'RESTORE_ARCHIVE_SELF_COMMIT');
      await expectReplayReject(
        wrap('COPY public.chat_messages (content) FROM PROGRAM \'cat /etc/passwd\';'),
        stagingDir,
        'RESTORE_COPY_INVALID'
      );
      await expectReplayReject(
        wrap('COPY public.chat_messages TO STDOUT;'),
        stagingDir,
        'RESTORE_COPY_INVALID'
      );
      await expectReplayReject(
        Buffer.from('CREATE TABLE public.x (id int);', 'utf8'),
        stagingDir,
        'RESTORE_META_COMMAND_UNPAIRED'
      );
      await expectReplayReject(
        Buffer.from('\\restrict a\n\\copy x from y\n\\unrestrict a\n', 'utf8'),
        stagingDir,
        'RESTORE_UNSUPPORTED_META_COMMAND'
      );
      // 单独未重建序列的 setval。
      await expectReplayReject(
        wrap("SELECT pg_catalog.setval('public.not_created_seq', 1, true);"),
        stagingDir,
        'RESTORE_SEQUENCE_NOT_CREATED'
      );
      await expectReplayReject(
        wrap('DROP TABLE IF EXISTS public.users CASCADE;'),
        stagingDir,
        'RESTORE_UNSUPPORTED_CASCADE'
      );
      await expectReplayReject(
        wrap('COPY public.chat_messages (content) FROM stdin;\nhello\n'),
        stagingDir,
        'RESTORE_COPY_UNTERMINATED'
      );
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  });

  it('启动清理只认领并移除本应用已退出进程的目录，保留活跃、存活进程与陌生未知目录', async () => {
    const active = await RestoreStagingArea.create();
    await writeFile(path.join(active.dir, 'keep.bin'), 'x');
    const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise<void>((resolve, reject) => {
      liveChild.once('spawn', () => resolve());
      liveChild.once('error', reject);
    });
    if (!liveChild.pid) throw new Error('live child pid missing');
    const deadOwnDir = path.join(stagingRoot, 'r-999999-abcdef');
    const liveSamePidDir = path.join(stagingRoot, `r-${process.pid}-fedcba`);
    const liveOtherPidDir = path.join(stagingRoot, `r-${liveChild.pid}-abc123`);
    const foreignDir = path.join(stagingRoot, `foreign-${randomUUID().slice(0, 8)}`);
    try {
      for (const dir of [deadOwnDir, liveSamePidDir, liveOtherPidDir, foreignDir]) {
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'keep.stg'), 'keep');
      }
      const removed = await cleanupStaleRestoreStaging();
      expect(removed).toBeGreaterThanOrEqual(1);
      expect(existsSync(active.dir)).toBe(true);
      expect(existsSync(deadOwnDir)).toBe(false);
      expect(existsSync(liveSamePidDir)).toBe(true);
      expect(existsSync(liveOtherPidDir)).toBe(true);
      expect(existsSync(foreignDir)).toBe(true);
      await cleanupStaleRestoreStaging();
      expect(existsSync(liveOtherPidDir)).toBe(true);
      expect(existsSync(foreignDir)).toBe(true);
    } finally {
      liveChild.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (liveChild.exitCode !== null || liveChild.signalCode !== null) {
          resolve();
          return;
        }
        liveChild.once('exit', () => resolve());
        const timer = setTimeout(resolve, 1000);
        timer.unref?.();
      });
      await active.cleanup();
      await rm(deadOwnDir, { recursive: true, force: true });
      await rm(liveSamePidDir, { recursive: true, force: true });
      await rm(liveOtherPidDir, { recursive: true, force: true });
      await rm(foreignDir, { recursive: true, force: true });
    }
    expect(existsSync(active.dir)).toBe(false);
  });
});

describe('S12 恢复 RSS 子进程采样与异常清理', () => {
  it('Linux /proc 采样按子进程 PID 读取峰值并兼容缺少 task children 的回退扫描', async () => {
    const procRoot = await mkdtemp(path.join(os.tmpdir(), 'nbot-fake-proc-'));
    const parentPid = 424242;
    const restorePid = 515151;
    const otherPid = 626262;
    const writeProc = async (relativePath: string, content: string) => {
      const fullPath = path.join(procRoot, relativePath);
      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
    };
    let primary: PgRestorePeakRssMonitor | null = null;
    let fallback: PgRestorePeakRssMonitor | null = null;
    try {
      await writeProc(`${parentPid}/task/${parentPid}/children`, ` ${restorePid} ${otherPid}\n`);
      await writeProc(`${restorePid}/comm`, 'pg_restore\n');
      await writeProc(`${restorePid}/status`, 'Name:\tpg_restore\nVmRSS:\t  1024 kB\nVmHWM:\t  2048 kB\n');
      await writeProc(`${otherPid}/comm`, 'node\n');
      await writeProc(`${otherPid}/status`, 'Name:\tnode\nVmHWM:\t  9999 kB\n');
      primary = await startPgRestorePeakRssMonitor({
        platform: 'linux',
        procRoot,
        parentPid,
        pollIntervalMs: 5,
      });
      expect(primary.supported, primary.missingEvidence ?? undefined).toBe(true);
      expect(primary.backend).toBe('procfs');
      expect(primary.childPid).not.toBeNull();
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      await writeProc(`${restorePid}/status`, 'Name:\tpg_restore\nVmRSS:\t  2048 kB\nVmHWM:\t  4096 kB\n');
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      await rm(path.join(procRoot, String(restorePid)), { recursive: true, force: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      const peaks = await primary.stop();
      expect(primary.stopped).toBe(true);
      expect(primary.missingEvidence).toBeNull();
      expect(peaks.get(restorePid)).toBe(4096 * 1024);
      expect(peaks.has(otherPid)).toBe(false);
      expect(() => process.kill(primary!.childPid!, 0)).toThrow();

      // 去掉 task/*/children 后回退扫描 procRoot 数字 PID 目录；缺少 VmHWM 时回退 VmRSS，仍只收集 pg_restore。
      await rm(path.join(procRoot, String(parentPid)), { recursive: true, force: true });
      await writeProc(`${restorePid}/comm`, 'pg_restore\n');
      await writeProc(`${restorePid}/status`, 'Name:\tpg_restore\nVmRSS:\t  3072 kB\n');
      fallback = await startPgRestorePeakRssMonitor({
        platform: 'linux',
        procRoot,
        parentPid,
        pollIntervalMs: 5,
      });
      expect(fallback.supported, fallback.missingEvidence ?? undefined).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      await writeProc(`${restorePid}/status`, 'Name:\tpg_restore\nVmRSS:\t  5120 kB\n');
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      const fallbackPeaks = await fallback.stop();
      expect(fallback.missingEvidence).toBeNull();
      expect(fallbackPeaks.get(restorePid)).toBe(5120 * 1024);
      expect(fallbackPeaks.has(otherPid)).toBe(false);
    } finally {
      await primary?.stop().catch(() => undefined);
      await fallback?.stop().catch(() => undefined);
      await rm(procRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('不支持的平台明确标记缺证据而不伪造峰值', async () => {
    const monitor = await startPgRestorePeakRssMonitor({ platform: 'darwin' });
    expect(monitor.supported).toBe(false);
    expect(monitor.backend).toBe('unsupported');
    expect(monitor.childPid).toBeNull();
    expect(monitor.missingEvidence).toContain('darwin');
    expect(monitor.missingEvidence).toContain('evidence missing');
    expect(await monitor.stop()).toEqual(new Map());
    expect(monitor.stopped).toBe(true);
  });

  it('恢复请求抛错时监控循环与 RSS 监视子进程仍在清理路径停止并回收', async () => {
    const procRoot = await mkdtemp(path.join(os.tmpdir(), 'nbot-fake-proc-cleanup-'));
    const parentPid = 424243;
    const fakeDiag = {
      stage: 'precheck',
      metrics: { copyDataBytes: 0 },
    } as unknown as ReturnType<BackupService['getRestoreDiagnostics']>;
    let sampler: RestoreHubRssSampler | null = null;
    let monitor: PgRestorePeakRssMonitor | null = null;
    try {
      await mkdir(path.join(procRoot, String(parentPid), 'task', String(parentPid)), { recursive: true });
      await writeFile(path.join(procRoot, String(parentPid), 'task', String(parentPid), 'children'), '\n');
      await expect(runWithRestoreMonitors({
        startSampler: () => {
          sampler = createHubRssSampler(() => fakeDiag);
          return sampler;
        },
        startChildMonitor: async () => {
          monitor = await startPgRestorePeakRssMonitor({
            platform: 'linux',
            procRoot,
            parentPid,
            pollIntervalMs: 5,
          });
          return monitor;
        },
        action: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 35));
          throw new Error('injected restore request failure');
        },
      })).rejects.toThrow('injected restore request failure');
      expect(sampler).not.toBeNull();
      expect(monitor).not.toBeNull();
      expect(monitor!.missingEvidence).toBeNull();
      expect(monitor!.stopped).toBe(true);
      expect(() => process.kill(monitor!.childPid!, 0)).toThrow();
      const sampledAtFailure = sampler!.samples.inputSampleCount;
      expect(sampledAtFailure).toBeGreaterThan(0);
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      expect(sampler!.samples.inputSampleCount).toBe(sampledAtFailure);
    } finally {
      const finalSampler = sampler as RestoreHubRssSampler | null;
      const finalMonitor = monitor as PgRestorePeakRssMonitor | null;
      await finalSampler?.stop().catch(() => undefined);
      await finalMonitor?.stop().catch(() => undefined);
      await rm(procRoot, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('S12 大归档真实 PostgreSQL 16.13 往返与有界内存', () => {
  it.runIf(hasPostgres && pgToolsReady)(
    'C-B04 真实 Hub 导出的原生大归档（压缩不超 256 MiB、实际 COPY 展开超过 256 MiB）经原入口恢复，保留历史、请求绑定与连接隔离',
    async () => {
      const storage = await startMemoryWebDav();
      const logChunks: string[] = [];
      const loggerStream = new Writable({
        write(chunk, _encoding, callback) {
          logChunks.push(chunk.toString());
          callback();
        },
      });
      const dbUrl = await dispatchDatabaseUrl();
      const bundle = await createApp({
        databaseUrl: dbUrl,
        logger: true,
        loggerStream,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      try {
        const { baseUrl } = await startHttp(bundle);
        const { owner, family } = await createOwnerAndFamily(baseUrl, 's12big');
        await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, 's12big');
        const db = bundle.dbContext;

        const [conv] = await db.query<{ id: string }>(
          `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', 'S12大归档会话', $1) RETURNING id`,
          [owner.userId]
        );
        const conversationId = conv!.id;
        await db.query(
          `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
          [conversationId, owner.userId]
        );
        const card = {
          kind: 'pdf', source: 'local_upload', displayName: '春游通知.pdf', sizeBytes: 240000,
          pageCount: 3, status: 'readable', truncated: false,
        };
        const [answer] = await db.query<{ id: string }>(
          `INSERT INTO chat_messages (conversation_id, sender_type, content, meta_json)
           VALUES ($1, 'bot', '东门集合，08:40。', $2::jsonb) RETURNING id`,
          [conversationId, JSON.stringify({ pdf: card })]
        );
        await db.query(
          `INSERT INTO chat_messages (conversation_id, sender_type, content)
           VALUES ($1, 'user', '在哪集合，几点？')`,
          [conversationId]
        );
        const draftId = randomUUID();
        await db.query(
          `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
           VALUES ($1, $2, $3, '恢复前草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
          [draftId, conversationId, owner.userId]
        );
        await db.query(
          `INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision) VALUES ($1, TRUE, 5)
           ON CONFLICT (owner_user_id) DO UPDATE SET quiet = TRUE, revision = 5`,
          [owner.userId]
        );
        await db.query(`UPDATE code_attention_meta SET forward_from = '2026-02-03T04:05:06.000Z'`);
        const [node] = await db.query<{ id: string }>(
          `INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ($1, 'local', 'win32') RETURNING id`,
          [`node_${randomUUID().slice(0, 8)}`]
        );
        const [project] = await db.query<{ id: string }>(
          `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, 'p', 'C:/s12big') RETURNING id`,
          [node!.id]
        );
        const [session] = await db.query<{ id: string }>(
          `INSERT INTO code_sessions (project_id, agent_id, title, context_session_exclusions, context_prefs_revision)
           VALUES ($1, 'codex', 's12big', $2::jsonb, 4) RETURNING id`,
          [project!.id, JSON.stringify({ paths: ['rule:AGENTS.md'] })]
        );
        await db.query(
          `INSERT INTO code_attention_events
             (owner_user_id, code_session_id, kind, source_key, occurred_at, read_at)
           VALUES ($1, $2, 'failed', 'run:seq:1', NOW(), NOW())`,
          [owner.userId, session!.id]
        );
        await db.query(
          `INSERT INTO code_session_context_cache
             (code_session_id, scope_key, settings_key, worker_node_id, scan_generation, last_scanned_at, snapshot, read_evidence)
           VALUES ($1, $2, $3, $4, 3, '2026-03-04T05:06:07.000Z', '{}'::jsonb, '{"rule:AGENTS.md":{"purpose":"injection"}}'::jsonb)`,
          [session!.id, 'a'.repeat(64), 'b'.repeat(64), node!.id]
        );

        // 序列与超过 1 MiB 的合法普通函数定义：同时验证 setval 仅作用于本次重建序列与加密暂存回放。
        await db.query(`CREATE SEQUENCE public.s12_restore_seq`);
        await db.query(`SELECT setval('public.s12_restore_seq', 42, true)`);
        const longMarkers = {
          big: `S12_BIG_LONG_${randomUUID()}`,
        };
        const longFiller = '长'.repeat(400_000);
        await db.query(
          `CREATE FUNCTION public.s12_big_stmt() RETURNS text LANGUAGE plpgsql AS $s12fn$\n` +
          `BEGIN\n-- ${longFiller}\nRETURN '${longMarkers.big}';\nEND\n$s12fn$`
        );
        const [fnLength] = await db.query<{ len: number }>(
          `SELECT octet_length(pg_get_functiondef('public.s12_big_stmt()'::regprocedure))::int AS len`
        );
        expect(fnLength!.len).toBeGreaterThan(1024 * 1024);

        // 285 MB 可压缩大文本：压缩原生归档仍在 256 MiB 内，pg_restore 展开后的 COPY 超过 256 MiB。
        const bigRowCount = 72_000;
        await db.query(
          `INSERT INTO chat_messages (conversation_id, sender_type, content)
           SELECT $1, 'user', repeat('春游通知-东门08:40-' || lpad(g::text, 8, '0'), 120)
             FROM generate_series(1, $2::int) g`,
          [conversationId, bigRowCount]
        );
        const summarySql = `SELECT count(*)::int AS count,
                                   sum(octet_length(content))::bigint::text AS total_bytes,
                                   md5(string_agg(md5(content), '' ORDER BY id)) AS digest
                              FROM chat_messages`;
        const [summaryBefore] = await db.query<{ count: number; total_bytes: string; digest: string }>(summarySql);
        expect(Number(summaryBefore!.total_bytes)).toBeGreaterThan(256 * 1024 * 1024);

        const backup = await createManualBackupHttp(baseUrl, owner.token);
        expect(backup.status).toBe('success');

        // 备份后修改现库：历史回答、额外消息、草稿、序列、函数、收件箱与扫描缓存均偏离备份。
        await db.query(`UPDATE chat_messages SET content = '备份后修改' WHERE id = $1`, [answer!.id]);
        await db.query(
          `INSERT INTO chat_messages (conversation_id, sender_type, content)
           VALUES ($1, 'user', '备份后新增消息')`,
          [conversationId]
        );
        await db.query(
          `UPDATE chat_messages SET content = content || '-changed'
            WHERE id = (SELECT id FROM chat_messages WHERE sender_type = 'user' AND octet_length(content) > 3000 LIMIT 1)`
        );
        await db.query(
          `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
           VALUES ($1, $2, $3, '备份后草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
          [randomUUID(), conversationId, owner.userId]
        );
        await db.query(`SELECT setval('public.s12_restore_seq', 999, true)`);
        await db.query(`DROP FUNCTION public.s12_big_stmt()`);
        await db.query(`DELETE FROM code_session_context_cache`);
        await db.query(
          `UPDATE code_attention_owner_state SET quiet = FALSE, revision = 10 WHERE owner_user_id = $1`,
          [owner.userId]
        );
        await db.query(`UPDATE code_attention_meta SET forward_from = '2000-01-01T00:00:00Z'`);
        const [targetDraft] = await db.query<{ id: string }>(
          `SELECT id FROM chat_pdf_drafts WHERE display_name = '备份后草稿.pdf' LIMIT 1`
        );

        const pool = (db as unknown as { db: { $client: pg.Pool } }).db.$client;
        const heldClient = await pool.connect();
        const heldBefore = await readPoolIdentityOnClient(heldClient);
        const baselineRss = process.memoryUsage().rss;
        const requestId = randomUUID();
        const monitored = await runWithRestoreMonitors({
          startSampler: () => createHubRssSampler(() => bundle.backupService.getRestoreDiagnostics()),
          startChildMonitor: () => startPgRestorePeakRssMonitor(),
          action: async () => {
            try {
              const restoreRes = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
                token: owner.token,
                body: { objectKey: backup.objectKey, confirmed: true, requestId },
              });
              const heldAfter = await readPoolIdentityOnClient(heldClient);
              return { restoreRes, heldAfter };
            } finally {
              heldClient.release();
            }
          },
        });
        const { restoreRes, heldAfter } = monitored.result;
        const { samples, childPeaks, childMonitor } = monitored;

        expect(restoreRes.status, restoreRes.text).toBe(200);
        expect(restoreRes.body.data.requestId).toBe(requestId);
        expect(restoreRes.body.data.run.status).toBe('success');
        const diag = bundle.backupService.getRestoreDiagnostics();
        const metrics = diag.metrics;
        const replayChildPeak = diag.restoreChildPid ? childPeaks.get(diag.restoreChildPid) ?? 0 : 0;
        const inputChildPeaks = diag.restorePreflightChildPids.map((pid) => childPeaks.get(pid) ?? 0);
        const inputChildPeak = Math.max(0, ...inputChildPeaks);
        expect(diag.active).toBe(false);
        expect(diag.errorCode).toBeNull();
        expect(diag.dedicatedConnectionOpen).toBe(false);
        expect(diag.lockReleased).toBe(true);
        expect(diag.restoreBackendPid).not.toBeNull();
        expect(diag.restoreChildPid).not.toBeNull();
        expect(diag.restorePreflightChildPids.length).toBeGreaterThan(0);
        expect(metrics.archiveFormat).toBe('pg_custom');
        expect(metrics.archiveBytes).toBeGreaterThan(0);
        expect(metrics.archiveBytes).toBeLessThanOrEqual(RESTORE_MAX_PG_ARCHIVE_BYTES);
        expect(metrics.copyDataBytes).toBeGreaterThan(256 * 1024 * 1024);
        expect(metrics.stagedStatementCount).toBeGreaterThanOrEqual(1);
        expect(metrics.maxStagedStatementBytes).toBeGreaterThan(1024 * 1024);
        expect(metrics.copyBackpressureWaits).toBeGreaterThan(0);
        expect(metrics.maxCopyBufferedBytes).toBeLessThan(8 * 1024 * 1024);
        expect(samples.inputSampleCount).toBeGreaterThan(0);
        expect(samples.maxInputRss).toBeGreaterThan(0);
        expect(samples.replaySampleCount).toBeGreaterThan(0);
        expect(samples.maxReplayRss).toBeGreaterThan(0);
        expect(samples.replayCopySampleCount).toBeGreaterThan(0);
        expect(samples.maxReplayCopyBytes).toBeGreaterThan(64 * 1024 * 1024);
        expect(samples.maxReplayRss - baselineRss).toBeLessThan(200 * 1024 * 1024);
        const [summaryAfter] = await db.query<{ count: number; total_bytes: string; digest: string }>(summarySql);
        expect(summaryAfter).toEqual(summaryBefore);
        expect(await db.query(`SELECT public.s12_big_stmt() AS value`)).toEqual([{ value: longMarkers.big }]);
        expect(await db.query(`SELECT last_value::text AS last_value, is_called FROM public.s12_restore_seq`))
          .toEqual([{ last_value: '42', is_called: true }]);

        const messages = await httpJson(baseUrl, 'GET', `/api/v1/conversations/${conversationId}/messages`, {
          token: owner.token,
        });
        expect(messages.status).toBe(200);
        expect(messages.text).toContain('东门集合，08:40。');
        expect(messages.text).toContain('春游通知.pdf');
        expect(messages.text).not.toContain('备份后修改');
        expect(messages.text).not.toContain('备份后新增消息');
        const familyMessages = await httpJson(baseUrl, 'GET', `/api/v1/conversations/${conversationId}/messages`, {
          token: family.token,
        });
        expect([403, 404]).toContain(familyMessages.status);
        expect(await db.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);
        const staleDraft = await httpJson(
          baseUrl,
          'GET',
          `/api/v1/conversations/${conversationId}/pdf-drafts/${draftId}`,
          { token: owner.token }
        );
        expect(staleDraft.status).toBe(403);
        expect(staleDraft.body.error.code).toBe('PDF_ATTACHMENT_FORBIDDEN');
        expect(targetDraft).toBeDefined();

        expect(await db.query(
          `SELECT quiet, revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1`,
          [owner.userId]
        )).toEqual([{ quiet: true, revision: '11' }]);
        expect(await db.query(`SELECT scope_key FROM code_session_context_cache WHERE code_session_id = $1`, [session!.id]))
          .toEqual([{ scope_key: 'a'.repeat(64) }]);
        const [metaRow] = await db.query<{ forward_from: Date | string }>(
          'SELECT forward_from FROM code_attention_meta'
        );
        expect(new Date(metaRow!.forward_from).toISOString()).toBe('2026-02-03T04:05:06.000Z');
        const expectedMigrations = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort();
        expect((await db.query<{ filename: string }>('SELECT filename FROM _nbot_migrations ORDER BY filename'))
          .map((row) => row.filename)).toEqual(expectedMigrations);
        expect(await db.runMigrations()).toEqual([]);

        const binding = await readBindingRow(db, owner.userId, requestId);
        expect(binding).toHaveLength(1);
        expect(binding[0]).toMatchObject({
          id: restoreRes.body.data.run.id,
          trigger_type: 'restore',
          status: 'success',
          request_id: requestId,
          request_owner_id: owner.userId,
          request_owner_token_version: 1,
          error_detail: null,
        });
        await assertRequestIdentitySchema(db);

        expect(heldAfter).toEqual(heldBefore);
        expect(heldBefore.pid).not.toBe(diag.restoreBackendPid);
        const stagingEntries = await readdir(stagingRoot).catch(() => [] as string[]);
        expect(stagingEntries.filter((name) => name.startsWith(`r-${process.pid}-`))).toEqual([]);
        const logs = logChunks.join('');
        expect(logs).not.toContain(requestId);

        const evidence = {
          archiveBytes: metrics.archiveBytes,
          expandedCopyBytes: metrics.copyDataBytes,
          rowCount: summaryAfter!.count,
          contentBytes: Number(summaryAfter!.total_bytes),
          digest: summaryAfter!.digest,
          durationMs: diag.lastDurationMs,
          peakRssBytes: {
            baseline: baselineRss,
            inputStagingHub: samples.maxInputRss,
            replayHub: samples.maxReplayRss,
            inputStagingChild: inputChildPeak,
            replayChild: replayChildPeak,
          },
          stageSamples: {
            input: samples.inputSampleCount,
            replay: samples.replaySampleCount,
            replayCopyActive: samples.replayCopySampleCount,
            maxCopyBytesObserved: samples.maxReplayCopyBytes,
          },
          childPids: {
            preflight: diag.restorePreflightChildPids,
            replay: diag.restoreChildPid,
          },
          childSampling: {
            backend: childMonitor.backend,
            supported: childMonitor.supported,
            missingEvidence: childMonitor.missingEvidence,
          },
          backpressureWaits: metrics.copyBackpressureWaits,
          maxCopyBufferedBytes: metrics.maxCopyBufferedBytes,
          stagedStatements: metrics.stagedStatementCount,
          maxStagedStatementBytes: metrics.maxStagedStatementBytes,
          restoreBackendPid: diag.restoreBackendPid,
          poolPid: heldBefore.pid,
        };
        console.log(`[S12-BIG-EVIDENCE] ${JSON.stringify(evidence)}`);
        expect(childMonitor.missingEvidence, `child RSS sampling evidence unavailable: ${childMonitor.missingEvidence ?? 'none'}`).toBeNull();
        expect(inputChildPeak).toBeGreaterThan(0);
        expect(replayChildPeak).toBeGreaterThan(0);
      } finally {
        await bundle.close();
        await storage.close();
      }
    },
    720_000
  );
});

async function exportNativeArchiveFixture(options: {
  ownerId: string;
  label: string;
  cutoffFile?: string;
  futureMigration?: boolean;
  largeCopyRows?: number;
  withSequence?: boolean;
  withLongFunction?: boolean;
}): Promise<Buffer> {
  const cleanupRef: { run: (() => Promise<void>) | null } = { run: null };
  const sourceUrl = await dispatchDatabaseUrl((cleanup) => {
    cleanupRef.run = cleanup;
  });
  const sourceDb = await createDbContext({ databaseUrl: sourceUrl });
  const previousDir = options.cutoffFile ? await insertMigrationFixtureDir(options.cutoffFile) : null;
  try {
    if (previousDir) await sourceDb.runMigrations(previousDir);
    else await sourceDb.runMigrations();
    const [user] = await sourceDb.query<{ id: string }>(
      `INSERT INTO users (id, username, display_name, role, status)
       VALUES ($1, $2, '主人', 'owner', 'active') RETURNING id`,
      [options.ownerId, `fixture_${options.label}`]
    );
    const [conv] = await sourceDb.query<{ id: string }>(
      `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', $1, $2) RETURNING id`,
      [`fixture-${options.label}`, user!.id]
    );
    await sourceDb.query(
      `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
      [conv!.id, user!.id]
    );
    await sourceDb.query(
      `INSERT INTO chat_messages (conversation_id, sender_type, content)
       VALUES ($1, 'user', $2)`,
      [conv!.id, `native-${options.label}`]
    );
    if (options.largeCopyRows) {
      await sourceDb.query(
        `INSERT INTO chat_messages (conversation_id, sender_type, content)
         SELECT $1, 'user', repeat('故障回放数据-东门-', 90) || g::text
           FROM generate_series(1, $2::int) g`,
        [conv!.id, options.largeCopyRows]
      );
    }
    if (options.withSequence) {
      await sourceDb.query(`CREATE SEQUENCE public.s12_restore_seq`);
      await sourceDb.query(`SELECT setval('public.s12_restore_seq', 42, true)`);
    }
    if (options.withLongFunction) {
      await sourceDb.query(
        `CREATE FUNCTION public.s12_fixture_fn() RETURNS text LANGUAGE plpgsql AS $fixture$\n` +
        `BEGIN\n-- ${'y'.repeat(1_050_000)}\nRETURN 'fixture';\nEND\n$fixture$`
      );
    }
    if (options.futureMigration) {
      await sourceDb.query(`INSERT INTO _nbot_migrations (filename) VALUES ('0099_future.sql')`);
    }
    if (options.cutoffFile && options.cutoffFile >= '0050_chat_pdf_drafts.sql') {
      await sourceDb.query(
        `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
         VALUES ($1, $2, $3, '源草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [randomUUID(), conv!.id, user!.id]
      );
    }
    const service = createStubBackupService(sourceDb, sourceUrl);
    const envelope = await (service as unknown as {
      exportDatabaseEnvelope: () => Promise<{ format: string; pgDumpBase64?: string }>;
    }).exportDatabaseEnvelope();
    expect(envelope.format).toBe('pg_custom');
    if (!envelope.pgDumpBase64) throw new Error('source export did not produce pg_custom payload');
    return Buffer.from(envelope.pgDumpBase64, 'base64');
  } finally {
    await sourceDb.close().catch(() => undefined);
    if (cleanupRef.run) await cleanupRef.run().catch(() => undefined);
    if (previousDir) await rm(previousDir, { recursive: true, force: true });
  }
}

describe('S12 原生归档兼容回归与损坏拒绝', () => {
  it.runIf(hasPostgres && pgToolsReady)(
    '原生 0049～0054 各版本与同版归档恢复后补齐到当前完整迁移清单，未来版本与损坏归档在写入前拒绝',
    async () => {
      const storage = await startMemoryWebDav();
      const dbUrl = await dispatchDatabaseUrl();
      const bundle = await createApp({
        databaseUrl: dbUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      try {
        const { baseUrl } = await startHttp(bundle);
        const owner = await setupOwnerHttp(baseUrl, 'compat');
        await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, 'compat');
        const db = bundle.dbContext;
        const currentMigrations = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort();
        const cutoffs = [
          '0049_code_dispatch_state_machine.sql',
          '0050_chat_pdf_drafts.sql',
          '0051_code_attention.sql',
          '0052_code_context_cache.sql',
          '0053_backup_restore_request_identity.sql',
          '0054_code_attention_groups.sql',
        ];
        let conversationId: string | null = null;
        for (const cutoff of cutoffs) {
          const label = cutoff.slice(0, 4);
          const archive = await exportNativeArchiveFixture({
            ownerId: owner.userId,
            label,
            cutoffFile: cutoff,
          });
          const objectKey = `compat/${label}.nbotbk.enc`;
          await storage.put(objectKey, wrapNativeEnvelope(archive));
          if (conversationId) {
            await db.query(
              `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
               VALUES ($1, $2, $3, '恢复前目标草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
              [randomUUID(), conversationId, owner.userId]
            );
          }
          const requestId = randomUUID();
          const restoreRes = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
            token: owner.token,
            body: { objectKey, confirmed: true, requestId },
          });
          expect(restoreRes.status).toBe(200);
          expect(restoreRes.body.data.requestId).toBe(requestId);
          expect(restoreRes.body.data.run.status).toBe('success');
          const messages = await db.query<{ content: string }>('SELECT content FROM chat_messages ORDER BY content');
          expect(messages).toEqual([{ content: `native-${label}` }]);
          expect(await db.query<{ filename: string }>('SELECT filename FROM _nbot_migrations ORDER BY filename'))
            .toEqual(currentMigrations.map((filename) => ({ filename })));
          expect(await db.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);
          const convRows = await db.query<{ id: string }>('SELECT id FROM conversations ORDER BY created_at LIMIT 1');
          conversationId = convRows[0]?.id ?? null;
          const binding = await readBindingRow(db, owner.userId, requestId);
          expect(binding[0]).toMatchObject({
            id: restoreRes.body.data.run.id,
            status: 'success',
            request_id: requestId,
            request_owner_id: owner.userId,
            request_owner_token_version: 1,
          });
        }
        const identitySchema = await db.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'backup_runs'
              AND column_name = ANY($1::text[])`,
          [['request_id', 'request_owner_id', 'request_owner_token_version']]
        );
        expect(identitySchema).toHaveLength(3);

        // 未来迁移版本归档：在写入前 422 拒绝，数据与迁移登记保持不变。
        const futureArchive = await exportNativeArchiveFixture({
          ownerId: owner.userId,
          label: 'future',
          futureMigration: true,
          withSequence: true,
        });
        await storage.put('compat/future.nbotbk.enc', wrapNativeEnvelope(futureArchive));
        const beforeFuture = await snapshotCoreDb(db);
        const futureRequestId = randomUUID();
        const futureRes = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
          token: owner.token,
          body: { objectKey: 'compat/future.nbotbk.enc', confirmed: true, requestId: futureRequestId },
        });
        expect(futureRes.status).toBe(422);
        expect(futureRes.body.error.code).toBe('VALIDATION_ERROR');
        expect(await snapshotCoreDb(db)).toEqual(beforeFuture);
        const futureBinding = await readBindingRow(db, owner.userId, futureRequestId);
        expect(futureBinding[0]).toMatchObject({
          status: 'failed',
          request_id: futureRequestId,
          request_owner_id: owner.userId,
          request_owner_token_version: 1,
          error_detail: RESTORE_VALIDATION_DETAIL,
        });
        expect(bundle.backupService.getMaintenanceState().phase).toBe('open');

        // 损坏归档（外层认证通过但原生压缩归档字节损坏）：预检 422，数据不变。
        const goodArchive = await exportNativeArchiveFixture({
          ownerId: owner.userId,
          label: 'corrupt',
          cutoffFile: '0054_code_attention_groups.sql',
        });
        const corrupted = Buffer.from(goodArchive);
        for (let idx = 64; idx < Math.min(corrupted.length, 160); idx += 1) {
          corrupted[idx] = corrupted[idx]! ^ 0xa5;
        }
        await storage.put('compat/corrupt.nbotbk.enc', wrapNativeEnvelope(corrupted));
        const beforeCorrupt = await snapshotCoreDb(db);
        const corruptRequestId = randomUUID();
        const corruptRes = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
          token: owner.token,
          body: { objectKey: 'compat/corrupt.nbotbk.enc', confirmed: true, requestId: corruptRequestId },
        });
        expect(corruptRes.status).toBe(422);
        expect(corruptRes.body.error.code).toBe('VALIDATION_ERROR');
        expect(await snapshotCoreDb(db)).toEqual(beforeCorrupt);
        const corruptBinding = await readBindingRow(db, owner.userId, corruptRequestId);
        expect(corruptBinding[0]).toMatchObject({
          status: 'failed',
          error_detail: RESTORE_VALIDATION_DETAIL,
        });
        expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
      } finally {
        await bundle.close();
        await storage.close();
      }
    },
    240_000
  );
});

async function createTlsPostgresCluster() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'nbot-s12-tls-'));
  const dataDir = path.join(base, 'data');
  const certDir = path.join(base, 'certs');
  await mkdir(certDir, { recursive: true });
  const port = await getFreePort();
  const certPath = path.join(certDir, 'server.crt');
  const keyPath = path.join(certDir, 'server.key');
  await runPgTool(opensslPath!, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ]);
  await runPgTool('initdb', ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale']);
  const fwd = (value: string) => value.replace(/\\/g, '/');
  await writeFile(
    path.join(dataDir, 'pg_hba.conf'),
    'local all all trust\nhostssl all all 127.0.0.1/32 trust\nhostssl all all ::1/128 trust\n',
    'utf8'
  );
  await writeFile(
    path.join(dataDir, 'postgresql.conf'),
    `listen_addresses = '127.0.0.1'\nport = ${port}\nssl = on\nssl_cert_file = '${fwd(certPath)}'\nssl_key_file = '${fwd(keyPath)}'\n`,
    'utf8'
  );
  const logPath = path.join(base, 'server.log');
  const startCode = await runPgCtlSilent(['-D', dataDir, '-l', logPath, '-w', '-t', '30', 'start']);
  if (startCode !== 0) throw new Error(`pg_ctl start failed (${startCode})`);
  const rootCert = fwd(certPath);
  const adminUrl = `postgresql://postgres@127.0.0.1:${port}/postgres?sslmode=verify-full&sslrootcert=${encodeURIComponent(rootCert)}`;
  return {
    port,
    adminUrl,
    async createDb(label: string) {
      const name = `s12tls_${label}_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
      const admin = new pg.Client({ connectionString: adminUrl });
      await admin.connect();
      try {
        await admin.query(`CREATE DATABASE ${name}`);
      } finally {
        await admin.end().catch(() => undefined);
      }
      const url = new URL(adminUrl);
      url.pathname = `/${name}`;
      return {
        url: url.toString(),
        async drop() {
          const cleanup = new pg.Client({ connectionString: adminUrl });
          await cleanup.connect();
          try {
            await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
          } finally {
            await cleanup.end().catch(() => undefined);
          }
        },
      };
    },
    async stop() {
      await runPgCtlSilent(['-D', dataDir, '-m', 'immediate', '-w', '-t', '30', 'stop']);
      await rm(base, { recursive: true, force: true });
    },
  };
}

describe('S12 TLS 隔离集群与长 SQL/UTF-8 真实回放', () => {
  it.runIf(hasPostgres && pgToolsReady && Boolean(opensslPath))(
    '真实执行超过 1 MiB 的合法普通语句并在 TLS 专用连接上完成 COPY 与暂存分块回放',
    async () => {
      const cluster = await createTlsPostgresCluster();
      const database = await cluster.createDb('stream');
      const storage = await startMemoryWebDav();
      const bundle = await createApp({
        databaseUrl: database.url,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      try {
        const { baseUrl } = await startHttp(bundle);
        const { owner, family } = await createOwnerAndFamily(baseUrl, 's12tls');
        await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, 's12tls');
        const db = bundle.dbContext;
        const [conv] = await db.query<{ id: string }>(
          `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', 'TLS会话', $1) RETURNING id`,
          [owner.userId]
        );
        const conversationId = conv!.id;
        await db.query(
          `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
          [conversationId, owner.userId]
        );
        const [answer] = await db.query<{ id: string }>(
          `INSERT INTO chat_messages (conversation_id, sender_type, content)
           VALUES ($1, 'bot', 'TLS东门集合，08:40。') RETURNING id`,
          [conversationId]
        );
        // 2 MiB 以上的 COPY 数据：含超长单行、多字节 UTF-8 与跨 64 KiB 块边界内容。
        await db.query(
          `INSERT INTO chat_messages (conversation_id, sender_type, content) VALUES
             ($1, 'user', 'TLS_LONG_LINE_' || repeat('Z', 1500000) || '中文字符结尾'),
             ($1, 'user', repeat('多字节😀数据-', 120000)),
             ($1, 'user', repeat('UTF8边界-中文-', 50000))`,
          [conversationId]
        );
        const digestSql = `SELECT count(*)::int AS count,
                                  sum(octet_length(content))::bigint::text AS total_bytes,
                                  md5(string_agg(md5(content), '' ORDER BY id)) AS digest
                             FROM chat_messages`;
        const [digestBefore] = await db.query<{ count: number; total_bytes: string; digest: string }>(digestSql);
        expect(Number(digestBefore!.total_bytes)).toBeGreaterThan(2_000_000);
        const longMarker = `S12_TLS_LONG_${randomUUID()}`;
        await db.query(
          `CREATE FUNCTION public.s12_tls_big_stmt() RETURNS text LANGUAGE plpgsql AS $s12tls$\n` +
          `BEGIN\n-- ${'长'.repeat(400_000)}\nRETURN '${longMarker}';\nEND\n$s12tls$`
        );
        const [fnLen] = await db.query<{ len: number }>(
          `SELECT octet_length(pg_get_functiondef('public.s12_tls_big_stmt()'::regprocedure))::int AS len`
        );
        expect(fnLen!.len).toBeGreaterThan(1024 * 1024);
        const draftId = randomUUID();
        await db.query(
          `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
           VALUES ($1, $2, $3, 'TLS草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
          [draftId, conversationId, owner.userId]
        );
        const backup = await createManualBackupHttp(baseUrl, owner.token);
        expect(backup.status).toBe('success');
        await db.query(`UPDATE chat_messages SET content = 'TLS备份后修改' WHERE id = $1`, [answer!.id]);
        await db.query(`DROP FUNCTION public.s12_tls_big_stmt()`);
        const poolTls = await db.withTransaction(async (tx) => {
          const [row] = await tx.query<{ ssl: boolean; pid: number }>(
            `SELECT COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS ssl,
                    pg_backend_pid()::int AS pid`
          );
          return row!;
        });
        expect(poolTls.ssl).toBe(true);

        let seenRestoreTls: boolean | null = null;
        const requestId = randomUUID();
        const monitored = await runWithRestoreMonitors({
          startSampler: () => createHubRssSampler(
            () => bundle.backupService.getRestoreDiagnostics(),
            async (diagNow) => {
              if (!diagNow.restoreBackendPid) return;
              try {
                const rows = await db.query<{ ssl: boolean }>(
                  `SELECT ssl FROM pg_stat_ssl WHERE pid = $1`,
                  [diagNow.restoreBackendPid]
                );
                if (rows[0]) seenRestoreTls = Boolean(rows[0].ssl);
              } catch {
                // 连接关闭后行消失，保留已观察值
              }
            }
          ),
          startChildMonitor: () => startPgRestorePeakRssMonitor(),
          action: () => httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
            token: owner.token,
            body: { objectKey: backup.objectKey, confirmed: true, requestId },
          }),
        });
        const restoreRes = monitored.result;
        const { samples: tlsSamples, childPeaks, childMonitor } = monitored;
        expect(restoreRes.status, restoreRes.text).toBe(200);
        expect(restoreRes.body.data.run.status).toBe('success');
        const diag = bundle.backupService.getRestoreDiagnostics();
        const metrics = diag.metrics;
        const replayChildPeak = diag.restoreChildPid ? childPeaks.get(diag.restoreChildPid) ?? 0 : 0;
        const inputChildPeak = Math.max(0, ...diag.restorePreflightChildPids.map((pid) => childPeaks.get(pid) ?? 0));
        expect(diag.restoreConnectionTls).toBe(true);
        expect(seenRestoreTls).toBe(true);
        expect(diag.restorePreflightChildPids.length).toBeGreaterThan(0);
        expect(metrics.archiveFormat).toBe('pg_custom');
        expect(metrics.copyDataBytes).toBeGreaterThan(2_000_000);
        expect(metrics.stagedStatementCount).toBeGreaterThanOrEqual(1);
        expect(metrics.maxStagedStatementBytes).toBeGreaterThan(1024 * 1024);
        expect(metrics.stagedSendChunkCount).toBeGreaterThan(1);
        expect(metrics.maxCopyBufferedBytes).toBeLessThan(8 * 1024 * 1024);
        expect(diag.restoreBackendPid).not.toBe(poolTls.pid);
        expect(tlsSamples.inputSampleCount).toBeGreaterThan(0);
        expect(tlsSamples.replaySampleCount).toBeGreaterThan(0);
        expect(tlsSamples.replayCopySampleCount).toBeGreaterThan(0);
        expect(tlsSamples.maxReplayCopyBytes).toBeGreaterThan(1024 * 1024);
        const [digestAfter] = await db.query<{ count: number; total_bytes: string; digest: string }>(digestSql);
        expect(digestAfter).toEqual(digestBefore);
        expect(await db.query(`SELECT public.s12_tls_big_stmt() AS value`)).toEqual([{ value: longMarker }]);
        expect(await db.query(`SELECT count(*)::int AS count FROM chat_pdf_drafts`)).toEqual([{ count: 0 }]);
        const messages = await httpJson(baseUrl, 'GET', `/api/v1/conversations/${conversationId}/messages`, {
          token: owner.token,
        });
        expect(messages.status).toBe(200);
        expect(messages.text).toContain('TLS东门集合，08:40。');
        expect(messages.text).not.toContain('TLS备份后修改');
        const familyMessages = await httpJson(baseUrl, 'GET', `/api/v1/conversations/${conversationId}/messages`, {
          token: family.token,
        });
        expect([403, 404]).toContain(familyMessages.status);
        const binding = await readBindingRow(db, owner.userId, requestId);
        expect(binding[0]).toMatchObject({
          id: restoreRes.body.data.run.id,
          status: 'success',
          request_id: requestId,
          request_owner_id: owner.userId,
          request_owner_token_version: 1,
          error_detail: null,
        });
        await assertRequestIdentitySchema(db);
        expect(await db.query(
          `SELECT pg_stat_ssl.ssl FROM pg_stat_ssl WHERE pid = $1`,
          [diag.restoreBackendPid]
        )).toEqual([]);
        const evidence = {
          tls: {
            poolConnectionPid: poolTls.pid,
            poolSsl: poolTls.ssl,
            restoreBackendPid: diag.restoreBackendPid,
            restoreObservedSsl: seenRestoreTls,
            restoreConnectionTls: diag.restoreConnectionTls,
          },
          archiveBytes: metrics.archiveBytes,
          copyDataBytes: metrics.copyDataBytes,
          stagedStatementCount: metrics.stagedStatementCount,
          maxStagedStatementBytes: metrics.maxStagedStatementBytes,
          stagedSendChunkCount: metrics.stagedSendChunkCount,
          stagedSendBackpressureWaits: metrics.stagedSendBackpressureWaits,
          copyBackpressureWaits: metrics.copyBackpressureWaits,
          maxCopyBufferedBytes: metrics.maxCopyBufferedBytes,
          peakRssBytes: {
            inputStagingHub: tlsSamples.maxInputRss,
            replayHub: tlsSamples.maxReplayRss,
            inputStagingChild: inputChildPeak,
            replayChild: replayChildPeak,
          },
          stageSamples: {
            input: tlsSamples.inputSampleCount,
            replay: tlsSamples.replaySampleCount,
            replayCopyActive: tlsSamples.replayCopySampleCount,
            maxCopyBytesObserved: tlsSamples.maxReplayCopyBytes,
          },
          childPids: {
            preflight: diag.restorePreflightChildPids,
            replay: diag.restoreChildPid,
          },
          childSampling: {
            backend: childMonitor.backend,
            supported: childMonitor.supported,
            missingEvidence: childMonitor.missingEvidence,
          },
          durationMs: diag.lastDurationMs,
          digest: digestAfter!.digest,
        };
        console.log(`[S12-TLS-EVIDENCE] ${JSON.stringify(evidence)}`);
        expect(childMonitor.missingEvidence, `child RSS sampling evidence unavailable: ${childMonitor.missingEvidence ?? 'none'}`).toBeNull();
        expect(inputChildPeak).toBeGreaterThan(0);
        expect(replayChildPeak).toBeGreaterThan(0);
      } finally {
        await bundle.close();
        await storage.close();
        await database.drop().catch(() => undefined);
        await cluster.stop();
      }
    },
    300_000
  );
});

describe('S12 故障回退、连接隔离与清理', () => {
  it.runIf(hasPostgres && pgToolsReady)(
    '持锁、COPY 断流、子进程非零退出、取消、回滚回执丢失与连接断开均保全原库快照、绑定列与连接池设置并释放资源',
    async () => {
      const storage = await startMemoryWebDav();
      const fixtureArchive = await exportNativeArchiveFixture({
        ownerId: randomUUID(),
        label: 'failure',
        cutoffFile: '0053_backup_restore_request_identity.sql',
        largeCopyRows: 420,
        withSequence: true,
      });
      const objectKey = 'fail/fixture.nbotbk.enc';
      await storage.put(objectKey, wrapNativeEnvelope(fixtureArchive));
      const scenarios: Array<{
        label: string;
        faults?: RestoreFaultHooks;
        holdLock?: boolean;
        expectedErrorCode?: string;
        expectedRollbackConfirmed?: boolean;
        minCopyBytes?: number;
        minElapsedMs?: number;
      }> = [
        { label: 'lock', holdLock: true, expectedErrorCode: 'RESTORE_LOCK_TIMEOUT', minElapsedMs: 4000 },
        { label: 'copydrop', faults: { destroyCopyStreamAfterDataBytes: 64 * 1024 }, expectedErrorCode: 'RESTORE_COPY_FAILED', minCopyBytes: 64 * 1024 },
        { label: 'childkill', faults: { killPgRestoreAfterArchiveBytes: 16 * 1024 }, expectedErrorCode: 'RESTORE_PG_RESTORE_FAILED' },
        { label: 'cancel', faults: { cancelRestoreAfterCopyBytes: 64 * 1024 }, expectedErrorCode: 'RESTORE_CANCELLED' },
        {
          label: 'rollbacklost',
          faults: { destroyCopyStreamAfterDataBytes: 64 * 1024, loseRollbackReceipt: true },
          expectedRollbackConfirmed: true,
        },
        { label: 'conndrop', faults: { dropRestoreConnectionAfterCopyBytes: 64 * 1024 }, expectedErrorCode: 'RESTORE_CONNECTION_LOST' },
      ];
      try {
        for (const scenario of scenarios) {
          const dbUrl = await dispatchDatabaseUrl();
          const bundle = await createApp({
            databaseUrl: dbUrl,
            logger: false,
            masterKey: testMasterKey,
            jwtSecret: testJwtSecret,
            backupKey: testBackupKey,
            enableBackupScheduler: false,
            restoreFaults: scenario.faults,
          });
          try {
            const { baseUrl } = await startHttp(bundle);
            const owner = await setupOwnerHttp(baseUrl, scenario.label);
            await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, 'fail');
            const db = bundle.dbContext;
            const [conv] = await db.query<{ id: string }>(
              `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', $1, $2) RETURNING id`,
              [`target-${scenario.label}`, owner.userId]
            );
            await db.query(
              `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
              [conv!.id, owner.userId]
            );
            await db.query(
              `INSERT INTO chat_messages (conversation_id, sender_type, content) VALUES ($1, 'user', $2)`,
              [conv!.id, 'target-before']
            );
            await db.query(
              `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
               VALUES ($1, $2, $3, '目标保留草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
              [randomUUID(), conv!.id, owner.userId]
            );
            await db.query(`CREATE SEQUENCE public.s12_restore_seq`);
            await db.query(`SELECT setval('public.s12_restore_seq', 77, true)`);
            await db.query(
              `INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision) VALUES ($1, TRUE, 3)`,
              [owner.userId]
            );
            const snapshotBefore = await snapshotCoreDb(db);
            const pool = (db as unknown as { db: { $client: pg.Pool } }).db.$client;
            const heldClient = await pool.connect();
            const heldBefore = await readPoolIdentityOnClient(heldClient);
            const requestId = randomUUID();
            let lockClient: pg.Client | null = null;
            if (scenario.holdLock) {
              lockClient = new pg.Client({ connectionString: dbUrl });
              await lockClient.connect();
              await lockClient.query('BEGIN');
              await lockClient.query('LOCK TABLE public.chat_messages IN ACCESS EXCLUSIVE MODE');
            }
            const startedAt = Date.now();
            let restoreRes: HttpResult;
            let heldAfter: Awaited<ReturnType<typeof readPoolIdentityOnClient>>;
            try {
              restoreRes = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
                token: owner.token,
                body: { objectKey, confirmed: true, requestId },
              });
              heldAfter = await readPoolIdentityOnClient(heldClient);
            } finally {
              heldClient.release();
              if (lockClient) {
                try {
                  await lockClient.query('ROLLBACK');
                } catch {
                  // 忽略
                }
                await lockClient.end().catch(() => undefined);
              }
            }
            const elapsedMs = Date.now() - startedAt;
            expect(restoreRes.status, `${scenario.label}: ${restoreRes.text}`).toBe(500);
            expect(restoreRes.body.error.code).toBe('INTERNAL_ERROR');
            expect(restoreRes.body.error.userMessage).toBe(RESTORE_UNCOMMITTED_DETAIL);
            const snapshotAfter = await snapshotCoreDb(db);
            expect(snapshotAfter).toEqual(snapshotBefore);
            const binding = await readBindingRow(db, owner.userId, requestId);
            expect(binding).toHaveLength(1);
            expect(binding[0]).toMatchObject({
              status: 'failed',
              request_id: requestId,
              request_owner_id: owner.userId,
              request_owner_token_version: 1,
              error_detail: RESTORE_UNCOMMITTED_DETAIL,
            });
            const diag = bundle.backupService.getRestoreDiagnostics();
            expect(diag.active).toBe(false);
            expect(diag.dedicatedConnectionOpen).toBe(false);
            expect(diag.lockReleased).toBe(true);
            expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
            expect((await httpJson(baseUrl, 'GET', '/api/v1/health')).status).toBe(200);
            if (scenario.expectedErrorCode) {
              expect(diag.errorCode, scenario.label).toBe(scenario.expectedErrorCode);
            }
            if (scenario.expectedRollbackConfirmed !== undefined) {
              expect(diag.rollbackConfirmed, scenario.label).toBe(scenario.expectedRollbackConfirmed);
            }
            if (scenario.minCopyBytes) {
              expect(diag.metrics.copyDataBytes).toBeGreaterThanOrEqual(scenario.minCopyBytes);
            }
            if (scenario.minElapsedMs) {
              expect(elapsedMs).toBeGreaterThanOrEqual(scenario.minElapsedMs);
            }
            expect(heldAfter, scenario.label).toEqual(heldBefore);
            if (diag.restoreBackendPid) {
              expect(heldBefore.pid).not.toBe(diag.restoreBackendPid);
            }
            const stagingEntries = await readdir(stagingRoot).catch(() => [] as string[]);
            expect(stagingEntries.filter((name) => name.startsWith(`r-${process.pid}-`))).toEqual([]);
            if (diag.restoreChildPid) {
              let childAlive = true;
              try {
                process.kill(diag.restoreChildPid, 0);
              } catch {
                childAlive = false;
              }
              expect(childAlive, `${scenario.label} pg_restore child should exit`).toBe(false);
            }
            await assertRequestIdentitySchema(db);
          } finally {
            await bundle.close();
          }
        }
      } finally {
        await storage.close();
      }
    },
    300_000
  );
});

describe('S12 两格式在途加密暂存、认证异常与暂存故障', () => {
  it.runIf(hasPostgres && pgToolsReady)(
    '原生与逻辑两种格式恢复在途仅在私有目录保存认证加密帧暂存，不出现明文归档或 JSON',
    async () => {
      const storage = await startMemoryWebDav();
      const dbUrl = await dispatchDatabaseUrl();
      const bundle = await createApp({
        databaseUrl: dbUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      try {
        const { baseUrl } = await startHttp(bundle);
        const owner = await setupOwnerHttp(baseUrl, 'inflight');
        await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, 'inflight');
        const db = bundle.dbContext;
        const [conv] = await db.query<{ id: string }>(
          `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', '在途暂存验证', $1) RETURNING id`,
          [owner.userId]
        );
        await db.query(
          `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
          [conv!.id, owner.userId]
        );
        await db.query(
          `INSERT INTO chat_messages (conversation_id, sender_type, content)
           VALUES ($1, 'user', '在途暂存原消息')`,
          [conv!.id]
        );
        await db.query(
          `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
           VALUES ($1, $2, $3, '在途原草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
          [randomUUID(), conv!.id, owner.userId]
        );
        const nativeMarker = `INFLIGHT_NATIVE_${randomUUID().slice(0, 8)}`;
        const nativeArchive = await exportNativeArchiveFixture({
          ownerId: owner.userId,
          label: nativeMarker,
          cutoffFile: '0053_backup_restore_request_identity.sql',
        });
        await storage.put('inflight/native.enc', wrapNativeEnvelope(nativeArchive));
        const logicalMarker = `INFLIGHT_LOGICAL_MARKER_${randomUUID()}`;
        await storage.put(
          'inflight/logical.enc',
          wrapLogicalEnvelope({
            code_attention_meta: [{
              singleton: true,
              forward_from: '2026-01-01T00:00:00.000Z',
              marker_note: logicalMarker,
            }],
          })
        );
        const snapshotBefore = await snapshotCoreDb(db);

        const probeRestore = async (
          objectKey: string,
          expectedPrefix: 'archive-' | 'tables-',
          marker: string
        ) => {
          const requestId = randomUUID();
          let active = true;
          let sawOwnEncrypted = false;
          let sawExpectedPrefix = false;
          const seenFiles = new Set<string>();
          const plaintextLeaks: string[] = [];
          const probe = (async () => {
            while (active) {
              const dirs = await readdir(stagingRoot, { withFileTypes: true }).catch(() => []);
              for (const entry of dirs) {
                if (!entry.isDirectory() || !entry.name.startsWith(`r-${process.pid}-`)) continue;
                const dirPath = path.join(stagingRoot, entry.name);
                const files = await readdir(dirPath).catch(() => [] as string[]);
                for (const file of files) {
                  if (file === 'outer.bin') continue;
                  const raw = await readFile(path.join(dirPath, file)).catch(() => null);
                  if (!raw) continue;
                  // 除已加密外层下载件外，暂存目录只允许出现带 NBOTSTG1 头的加密帧文件。
                  if (raw.length < 8 || raw.subarray(0, 8).toString('ascii') !== 'NBOTSTG1') {
                    plaintextLeaks.push(`${file}:header`);
                    continue;
                  }
                  if (!file.endsWith('.enc') && !file.endsWith('.stg')) {
                    plaintextLeaks.push(`${file}:name`);
                    continue;
                  }
                  sawOwnEncrypted = true;
                  seenFiles.add(file);
                  if (file.startsWith(expectedPrefix) && file.endsWith('.enc')) sawExpectedPrefix = true;
                  if (raw.includes(Buffer.from('PGDMP')) || raw.includes(Buffer.from(marker))) {
                    plaintextLeaks.push(file);
                  }
                }
              }
              await new Promise((resolve) => setTimeout(resolve, 15));
            }
          })();
          const lockClient = new pg.Client({ connectionString: dbUrl });
          await lockClient.connect();
          await lockClient.query('BEGIN');
          await lockClient.query('LOCK TABLE public.chat_messages IN ACCESS EXCLUSIVE MODE');
          try {
            const res = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
              token: owner.token,
              body: { objectKey, confirmed: true, requestId },
            });
            return { res, requestId, sawOwnEncrypted, sawExpectedPrefix, seenFiles: [...seenFiles], plaintextLeaks };
          } finally {
            await lockClient.query('ROLLBACK').catch(() => undefined);
            await lockClient.end().catch(() => undefined);
            active = false;
            await probe;
          }
        };

        const nativeResult = await probeRestore('inflight/native.enc', 'archive-', nativeMarker);
        expect(nativeResult.res.status, nativeResult.res.text).toBe(500);
        expect(nativeResult.sawOwnEncrypted).toBe(true);
        expect(nativeResult.sawExpectedPrefix).toBe(true);
        expect(nativeResult.plaintextLeaks).toEqual([]);
        expect(await snapshotCoreDb(db)).toEqual(snapshotBefore);
        const nativeBinding = await readBindingRow(db, owner.userId, nativeResult.requestId);
        expect(nativeBinding[0]).toMatchObject({
          status: 'failed',
          error_detail: RESTORE_UNCOMMITTED_DETAIL,
          request_id: nativeResult.requestId,
        });

        const logicalResult = await probeRestore('inflight/logical.enc', 'tables-', logicalMarker);
        expect(logicalResult.res.status, logicalResult.res.text).toBe(500);
        expect(logicalResult.sawOwnEncrypted).toBe(true);
        expect(logicalResult.sawExpectedPrefix).toBe(true);
        expect(logicalResult.plaintextLeaks).toEqual([]);
        expect(await snapshotCoreDb(db)).toEqual(snapshotBefore);
        const logicalBinding = await readBindingRow(db, owner.userId, logicalResult.requestId);
        expect(logicalBinding[0]).toMatchObject({
          status: 'failed',
          error_detail: RESTORE_UNCOMMITTED_DETAIL,
          request_id: logicalResult.requestId,
        });
        expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
        const stagingEntries = await readdir(stagingRoot).catch(() => [] as string[]);
        expect(stagingEntries.filter((name) => name.startsWith(`r-${process.pid}-`))).toEqual([]);
      } finally {
        await bundle.close();
        await storage.close();
      }
    },
    120_000
  );

  it.runIf(hasPostgres && pgToolsReady)(
    '认证异常在调用归档工具前 422 拒绝，两种格式暂存写入故障按可重试 500 失败且原数据不变',
    async () => {
      const storage = await startMemoryWebDav();
      const dbUrl = await dispatchDatabaseUrl();
      const bundle = await createApp({
        databaseUrl: dbUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
        restoreFaults: { stagingWriteFailure: true },
      });
      try {
        const { baseUrl } = await startHttp(bundle);
        const owner = await setupOwnerHttp(baseUrl, 'stagingfail');
        await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, 'stagingfail');
        const db = bundle.dbContext;
        const [conv] = await db.query<{ id: string }>(
          `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', '认证与暂存故障', $1) RETURNING id`,
          [owner.userId]
        );
        await db.query(
          `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
          [conv!.id, owner.userId]
        );
        await db.query(
          `INSERT INTO chat_messages (conversation_id, sender_type, content) VALUES ($1, 'user', '故障前保留消息')`,
          [conv!.id]
        );
        await db.query(
          `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
           VALUES ($1, $2, $3, '故障前保留草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
          [randomUUID(), conv!.id, owner.userId]
        );
        await db.query(`CREATE SEQUENCE public.s12_restore_seq`);
        await db.query(`SELECT setval('public.s12_restore_seq', 77, true)`);
        const archive = await exportNativeArchiveFixture({
          ownerId: owner.userId,
          label: 'staging-failure',
          cutoffFile: '0053_backup_restore_request_identity.sql',
        });
        const validNative = wrapNativeEnvelope(archive);
        const tampered = Buffer.from(validNative);
        tampered[24] = tampered[24]! ^ 0x5a; // 篡改 GCM 认证标签，认证必须先于解包/归档工具失败
        await storage.put('guards/tampered.enc', tampered);
        await storage.put('guards/native.enc', validNative);
        const logicalMarker = `STAGING_FAILURE_LOGICAL_${randomUUID()}`;
        await storage.put(
          'guards/logical.enc',
          wrapLogicalEnvelope({
            code_attention_meta: [{
              singleton: true,
              forward_from: '2026-01-01T00:00:00.000Z',
              marker_note: logicalMarker,
            }],
          })
        );
        const snapshotBefore = await snapshotCoreDb(db);

        const tamperedRequestId = randomUUID();
        const tamperedRes = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
          token: owner.token,
          body: { objectKey: 'guards/tampered.enc', confirmed: true, requestId: tamperedRequestId },
        });
        expect(tamperedRes.status, tamperedRes.text).toBe(422);
        expect(tamperedRes.body.error.code).toBe('VALIDATION_ERROR');
        expect(await snapshotCoreDb(db)).toEqual(snapshotBefore);
        const tamperedBinding = await readBindingRow(db, owner.userId, tamperedRequestId);
        expect(tamperedBinding[0]).toMatchObject({
          status: 'failed',
          error_detail: RESTORE_VALIDATION_DETAIL,
          request_id: tamperedRequestId,
        });
        const diagAfterAuth = bundle.backupService.getRestoreDiagnostics();
        expect(diagAfterAuth.restorePreflightChildPids).toEqual([]);
        expect(diagAfterAuth.restoreChildPid).toBeNull();
        expect(diagAfterAuth.errorCode).not.toBe('RESTORE_STAGING_FAILED');

        for (const [label, objectKey] of [
          ['native', 'guards/native.enc'],
          ['logical', 'guards/logical.enc'],
        ] as const) {
          const requestId = randomUUID();
          const res = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
            token: owner.token,
            body: { objectKey, confirmed: true, requestId },
          });
          expect(res.status, `${label}: ${res.text}`).toBe(500);
          expect(res.body.error.code).toBe('INTERNAL_ERROR');
          expect(res.text).not.toContain('校验未通过');
          expect(await snapshotCoreDb(db)).toEqual(snapshotBefore);
          const binding = await readBindingRow(db, owner.userId, requestId);
          expect(binding[0]).toMatchObject({
            status: 'failed',
            error_detail: '从备份恢复失败，当前数据未改动',
            request_id: requestId,
          });
          expect(binding[0]!.error_detail).not.toBe(RESTORE_VALIDATION_DETAIL);
          const diag = bundle.backupService.getRestoreDiagnostics();
          expect(diag.errorCode, label).toBe('RESTORE_STAGING_FAILED');
          expect(diag.restorePreflightChildPids, label).toEqual([]);
          expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
          const stagingEntries = await readdir(stagingRoot).catch(() => [] as string[]);
          expect(stagingEntries.filter((name) => name.startsWith(`r-${process.pid}-`))).toEqual([]);
        }
      } finally {
        await bundle.close();
        await storage.close();
      }
    },
    120_000
  );
});

describe('S16 逻辑备份信封 archiveVersion 与旧版兼容', () => {
  const FIXED_LOGICAL_MESSAGE = '备份内容格式损坏，已拒绝恢复，当前数据完好未动';
  const FIXED_PAYLOAD_MESSAGE = '无法识别的备份内容格式，已拒绝恢复，当前数据完好未动';

  async function decodeLogicalPayload(payload: Record<string, unknown>) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s16-envelope-'));
    const staging = await RestoreStagingArea.create();
    try {
      const blob = Buffer.concat([
        Buffer.from('NBOTBK01', 'ascii'),
        encryptBuffer(gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')), testBackupKey),
      ]);
      const outerPath = path.join(dir, 'outer.bin');
      await writeFile(outerPath, blob);
      const decoded = await decodeBackupEnvelopeFromFile({
        outerPath,
        backupKey: testBackupKey,
        staging,
      });
      let tablesText: string | null = null;
      if (decoded.tablesFile) tablesText = await readStagedText(decoded.tablesFile);
      return { decoded, tablesText };
    } finally {
      await staging.cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function expectDecodeReject(payload: Record<string, unknown>, expectedMessage: string) {
    let caught: unknown = null;
    try {
      await decodeLogicalPayload(payload);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RestoreValidationError);
    expect((caught as RestoreValidationError).userMessage).toBe(expectedMessage);
  }

  it('S16 逻辑信封缺省旧版 1，接受当前 2，拒绝未知/非法版本与缺表载荷', async () => {
    const tables = { code_attention_meta: [{ singleton: true, forward_from: '2026-01-01T00:00:00.000Z' }] };
    const legacy = await decodeLogicalPayload({
      format: 'nbot_logical_v1', exportedAt: new Date().toISOString(), tables,
    });
    expect(legacy.decoded.format).toBe('nbot_logical_v1');
    expect(legacy.decoded.archiveVersion).toBe(1);
    expect(legacy.tablesText).toContain('singleton');

    const explicitLegacy = await decodeLogicalPayload({
      format: 'nbot_logical_v1', archiveVersion: 1, exportedAt: new Date().toISOString(), tables,
    });
    expect(explicitLegacy.decoded.archiveVersion).toBe(1);

    const current = await decodeLogicalPayload({
      format: 'nbot_logical_v1', archiveVersion: 2, exportedAt: new Date().toISOString(), tables,
    });
    expect(current.decoded.archiveVersion).toBe(2);
    expect(current.tablesText).toContain('2026-01-01T00:00:00.000Z');

    await expectDecodeReject({
      format: 'nbot_logical_v1', archiveVersion: 99, exportedAt: new Date().toISOString(), tables,
    }, FIXED_LOGICAL_MESSAGE);
    await expectDecodeReject({
      format: 'nbot_logical_v1', archiveVersion: 0, exportedAt: new Date().toISOString(), tables,
    }, FIXED_PAYLOAD_MESSAGE);
    await expectDecodeReject({
      format: 'nbot_logical_v1', archiveVersion: '2', exportedAt: new Date().toISOString(), tables,
    }, FIXED_PAYLOAD_MESSAGE);
    await expectDecodeReject({
      format: 'nbot_logical_v1', archiveVersion: 2, exportedAt: new Date().toISOString(),
    }, FIXED_LOGICAL_MESSAGE);
  });
});
