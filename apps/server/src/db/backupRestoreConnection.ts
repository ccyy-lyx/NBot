/**
 * 备份恢复的独立 PostgreSQL 连接、数据库级会话独占锁与控制连接。
 * 恢复事务、提交结果核验和锁等待全部走独立会话，绝不复用业务连接池。
 */
import { PassThrough, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';
import pg from 'pg';
import type { DbTx } from './index.js';

const require = createRequire(import.meta.url);
type PgCopyFromFactory = (
  sqlText: string,
  options?: { highWaterMark?: number }
) => Writable & {
  rowCount: number;
  destroy(error?: Error): void;
};
const copyStreams = require('pg-copy-streams') as { from: PgCopyFromFactory };

/** 流式 COPY 或分块语句发送的流控缓冲量级（64 KiB）。 */
export const RESTORE_STREAM_HIGH_WATER_MARK = 64 * 1024;

/** 数据库级会话独占锁的固定双键（同一数据库内的恢复与控制核验共用）。 */
export const RESTORE_DB_LOCK_KEY_1 = 0x4e424f54;
export const RESTORE_DB_LOCK_KEY_2 = 0x52535431;

/** 受控恢复阶段错误：对外仅输出阶段与错误码，不携带原始 SQL/凭据/归档内容。 */
export class RestoreStageError extends Error {
  constructor(
    public readonly stage: string,
    public readonly code: string,
    message?: string
  ) {
    super(message ?? `${stage}:${code}`);
    this.name = 'RestoreStageError';
  }
}

/** 仅测试注入的受控故障开关；生产路径全部为假值。 */
export interface RestoreFaultHooks {
  /** 发送 COMMIT 前失败，用于验证回滚确认与审计状态。 */
  failBeforeCommit?: boolean;
  /** 服务端已完成 COMMIT 后模拟客户端未收到回执。 */
  loseCommitReceipt?: boolean;
  /** 服务端已完成 ROLLBACK 后模拟客户端未收到回执。 */
  loseRollbackReceipt?: boolean;
  /** 控制连接不可用（可传函数在运行时切换）。 */
  controlUnavailable?: boolean | (() => boolean);
  /** 归档输出累计达到该字节数时终止 pg_restore 子进程（验证非零退出收口）。 */
  killPgRestoreAfterArchiveBytes?: number;
  /** COPY 已送入数据达到该字节数时销毁 COPY 流（验证断流回滚）。 */
  destroyCopyStreamAfterDataBytes?: number;
  /** COPY 已送入数据达到该字节数时模拟恢复取消/期限触发的统一收口。 */
  cancelRestoreAfterCopyBytes?: number;
  /** COPY 已送入数据达到该字节数时销毁专用连接（验证连接故障后核验未提交）。 */
  dropRestoreConnectionAfterCopyBytes?: number;
  /** 预检暂存写入故障（验证临时空间/IO 失败按可重试恢复失败处理，不伪装成 422 损坏）。 */
  stagingWriteFailure?: boolean;
  /** 恢复事务内分组投影重建故障（验证派生投影、审计行与 0053 绑定整体回滚保全）。 */
  failAttentionRebuild?: boolean;
  /** 重建已向当前恢复事务写入至少一批真实派生分组后再失败（验证部分写回滚与触发点证据）。 */
  failAttentionRebuildAfterBatch?: boolean;
  /** 每批分组写入后在同一恢复事务内回查实际行数，供隔离测试留存“确实写过”的触发证据。 */
  onAttentionRebuildBatch?: (evidence: AttentionRebuildBatchEvidence) => void | Promise<void>;
}

/** 恢复重建单批派生分组写入后的同事务证据（兼容后续按批读写改造）。 */
export interface AttentionRebuildBatchEvidence {
  ownerId: string;
  batchIndex: number;
  batchGroups: number;
  totalGroups: number;
  persistedRows: number;
}

/** 私有加密暂存语句的流式解密读取接口（由 restore SQL 暂存文件实现）。 */
export interface StagedStatementReader {
  readonly totalBytes: number;
  streamPlaintext(onChunk: (chunk: Buffer) => Promise<void>): Promise<void>;
  close(): Promise<void>;
}

/** 正在进行 COPY FROM STDIN 的流式写入句柄；写入背压与数据库响应均在内部收口。 */
export interface PostgresCopyIngestHandle {
  write(chunk: Buffer): Promise<void>;
  end(): Promise<void>;
  abort(error?: Error): void;
  bufferedBytes(): number;
}

export interface RestoreFaultOptions {
  faults?: RestoreFaultHooks;
}

function isControlUnavailable(faults?: RestoreFaultHooks): boolean {
  if (!faults) return false;
  const value = faults.controlUnavailable;
  return typeof value === 'function' ? Boolean(value()) : Boolean(value);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RestoreStageError('timeout', 'RESTORE_QUERY_TIMEOUT')), Math.max(1, timeoutMs));
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

function sqlState(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code ?? '');
}

/** 在 pg.Client 上发送 COPY FROM STDIN 数据块，保持单条物理连接与会话事务。 */
async function copyFromStdinOnPgClient(
  client: pg.Client | pg.PoolClient,
  sqlText: string,
  data: string
): Promise<void> {
  const payload = Buffer.from(data, 'utf8');
  await new Promise<void>((resolve, reject) => {
    const query = new pg.Query(sqlText, (error: Error | undefined) => {
      if (error) reject(error);
      else resolve();
    });
    const copyQuery = query as unknown as {
      handleCopyInResponse: (connection: {
        sendCopyFromChunk(chunk: Buffer): void;
        endCopyFrom(): void;
        sendCopyFail(message: string): void;
      }) => void;
    };
    copyQuery.handleCopyInResponse = (connection) => {
      try {
        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < payload.length; offset += chunkSize) {
          connection.sendCopyFromChunk(payload.subarray(offset, offset + chunkSize));
        }
        connection.endCopyFrom();
      } catch {
        try {
          connection.sendCopyFail('copy data failed');
        } catch {
          // 连接已关闭时由查询错误回调收口
        }
      }
    };
    (client.query as unknown as (queryObject: unknown) => void).call(client, query);
  });
}

/** 结构化查询结果；保持与业务 DbTx 一致的行对象数组形状。 */
function rowsOf<T extends Record<string, unknown>>(result: pg.QueryResult): T[] {
  return result.rows as T[];
}

/**
 * PostgreSQL 专用恢复会话：持有会话级数据库独占锁与同一物理连接上的恢复事务。
 * 事务内设置 statement_timeout / lock_timeout / row_security / search_path / synchronous_commit，
 * 销毁连接或结束会话后锁释放；普通连接池完全不受影响。
 */
export class PostgresRestoreSession implements DbTx {
  private readonly client: pg.Client;
  public pid: number | null = null;
  /** 专用恢复连接是否使用 TLS 加密（用于验证与诊断，不记录连接凭据）。 */
  public tls: boolean | null = null;
  public connected = false;
  public lockHeld = false;
  public inTransaction = false;
  public closed = false;
  private destroyed = false;
  private activeCopy: PostgresCopyIngest | null = null;

  private get databaseUrlForCancel(): string {
    return this.databaseUrl;
  }

  constructor(
    private readonly databaseUrl: string,
    private readonly options: {
      connectTimeoutMs: number;
      faults?: RestoreFaultHooks;
    }
  ) {
    const clientOptions: pg.ClientConfig = {
      connectionString: databaseUrl,
      connectionTimeoutMillis: Math.max(100, Math.floor(options.connectTimeoutMs)),
      application_name: 'nbot-restore',
    };
    this.client = new pg.Client(clientOptions);
    // 断线/销毁传输时的底层错误由查询回调与提交核验流程收口，避免无人监听的 error 事件逃逸。
    this.client.on('error', () => undefined);
  }

  public get isDestroyed(): boolean {
    return this.destroyed;
  }

  async connect(): Promise<void> {
    try {
      await this.client.connect();
    } catch {
      throw new RestoreStageError('connect', 'RESTORE_CONNECT_FAILED');
    }
    this.connected = true;
    try {
      const result = await this.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      this.pid = result.rows[0]?.pid ?? null;
      try {
        const tlsResult = await this.client.query<{ tls: boolean | null }>(
          `SELECT ssl AS tls FROM pg_stat_ssl WHERE pid = pg_backend_pid()`
        );
        this.tls = tlsResult.rows[0]?.tls ?? null;
      } catch {
        // 受限环境不允许读取 pg_stat_ssl 时回退到连接配置本身，不阻断恢复。
        this.tls = Boolean((this.client as unknown as { ssl?: unknown }).ssl);
      }
      await this.client.query("SET client_encoding = 'UTF8'");
      await this.client.query('SET synchronous_commit = on');
      await this.client.query('SET row_security = off');
      await this.client.query('SET search_path = public');
    } catch {
      this.destroy();
      throw new RestoreStageError('connect', 'RESTORE_SESSION_SETUP_FAILED');
    }
  }

  /** 取得数据库级会话独占锁；单次等待受调用方传入的余量约束（最多 5 秒）。 */
  async acquireExclusiveLock(waitMs: number): Promise<void> {
    const bounded = Math.max(1, Math.floor(waitMs));
    try {
      await this.client.query(`SET lock_timeout = '${bounded}ms'`);
      await this.client.query('SELECT pg_advisory_lock($1, $2)', [
        RESTORE_DB_LOCK_KEY_1,
        RESTORE_DB_LOCK_KEY_2,
      ]);
      this.lockHeld = true;
      await this.client.query('RESET lock_timeout');
    } catch (error) {
      if (sqlState(error) === '55P03' || sqlState(error) === '57014') {
        throw new RestoreStageError('lock', 'RESTORE_DB_LOCK_TIMEOUT');
      }
      this.destroy();
      throw new RestoreStageError('lock', 'RESTORE_DB_LOCK_FAILED');
    }
  }

  /** 事务内明确控制超时、搜索路径、行级安全与同步提交。 */
  async setLocalTransactionSettings(remainingMs: number): Promise<void> {
    const statementMs = Math.max(1, Math.floor(remainingMs));
    const lockMs = Math.max(1, Math.min(5000, statementMs));
    await this.client.query(`SET LOCAL statement_timeout = '${statementMs}ms'`);
    await this.client.query(`SET LOCAL lock_timeout = '${lockMs}ms'`);
    await this.client.query('SET LOCAL synchronous_commit = on');
    await this.client.query('SET LOCAL row_security = off');
    await this.client.query('SET LOCAL search_path = public');
  }

  async begin(remainingMs: number): Promise<void> {
    try {
      await this.client.query('BEGIN');
      this.inTransaction = true;
      await this.setLocalTransactionSettings(remainingMs);
    } catch {
      this.destroy();
      throw new RestoreStageError('begin', 'RESTORE_BEGIN_FAILED');
    }
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    params: unknown[] = []
  ): Promise<T[]> {
    const result = await this.client.query(sqlText, params as never[]);
    return rowsOf<T>(result);
  }

  async exec(sqlText: string): Promise<void> {
    await this.client.query(sqlText);
  }

  async copyFromStdin(sqlText: string, data: string): Promise<void> {
    await copyFromStdinOnPgClient(this.client, sqlText, data);
  }

  /** 在专用连接上执行单条普通 SQL，并等待实际结果与 ReadyForQuery 后返回。 */
  async executeStatement(sqlText: string): Promise<void> {
    try {
      await this.client.query(sqlText);
    } catch (error) {
      const state = sqlState(error);
      if (state === '55P03') throw new RestoreStageError('replay', 'RESTORE_LOCK_TIMEOUT');
      if (state === '57014') throw new RestoreStageError('replay', 'RESTORE_STATEMENT_TIMEOUT');
      throw new RestoreStageError('replay', 'RESTORE_STATEMENT_FAILED');
    }
  }

  /** 创建一个带 pipeline 回压的 COPY FROM STDIN 写入句柄（同一专用连接串行使用）。 */
  startCopyStream(
    command: string,
    observer?: { onBackpressure?: () => void; onBuffered?: (bytes: number) => void }
  ): PostgresCopyIngestHandle {
    if (this.destroyed || !this.connected) {
      throw new RestoreStageError('replay', 'RESTORE_CONNECTION_LOST');
    }
    const ingest = new PostgresCopyIngest(this.client, command, observer);
    this.activeCopy = ingest;
    return ingest;
  }

  /**
   * 在同一专用 Client 上以流式方式回放私有加密暂存的大语句：
   * 先声明完整的 PostgreSQL simple-query 帧长度，再分块回压发送语句字节与零结束符，
   * 等待实际执行结果和 ReadyForQuery 后才返回，期间不把整条语句拼进内存。
   */
  async executeStagedStatement(
    reader: StagedStatementReader,
    options: {
      deadlineAt: number;
      onBackpressure?: () => void;
      onChunkSent?: (bytes: number) => void;
    }
  ): Promise<void> {
    if (this.destroyed || !this.connected) {
      throw new RestoreStageError('replay', 'RESTORE_CONNECTION_LOST');
    }
    const totalBytes = reader.totalBytes;
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes + 5 > 0x7fffffff) {
      throw new RestoreStageError('replay', 'RESTORE_STATEMENT_TOO_LARGE');
    }
    const connection = (this.client as unknown as {
      connection?: { stream?: NodeJS.WritableStream & { write(chunk: Buffer): boolean; destroy(error?: Error): void } };
    }).connection;
    const stream = connection?.stream;
    if (!stream) throw new RestoreStageError('replay', 'RESTORE_CONNECTION_LOST');

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      const query = new (pg as unknown as {
        Query: new (
          config: { text: string },
          callback: (err: Error | null) => void
        ) => pg.Query & { submit?: (conn: unknown) => Error | null };
      }).Query({ text: '' }, (err) => {
        if (err) finish(new RestoreStageError('replay', 'RESTORE_STATEMENT_FAILED'));
        else finish();
      });
      query.submit = () => {
        void (async () => {
          try {
            const header = Buffer.alloc(5);
            header[0] = 0x51; // PostgreSQL simple-query 'Q' 消息
            header.writeInt32BE(totalBytes + 5, 1); // 4 字节长度字段 + 语句字节 + 1 字节零结束符
            await writeStreamChunk(stream, header, options, true);
            await reader.streamPlaintext(async (chunk) => {
              await writeStreamChunk(stream, chunk, options, true);
            });
            await writeStreamChunk(stream, Buffer.from([0]), options, true);
          } catch (error) {
            // 发送阶段失败时销毁底层传输，让客户端查询以连接错误收口并进入核验。
            try {
              stream.destroy(error instanceof Error ? error : new Error('staged query send failed'));
            } catch {
              // 连接已断开时由查询错误回调收口
            }
          }
        })();
        return null;
      };
      try {
        (this.client.query as unknown as (queryObject: unknown) => void).call(this.client, query);
      } catch {
        finish(new RestoreStageError('replay', 'RESTORE_STATEMENT_FAILED'));
      }
    }).catch(async (error) => {
      try {
        await reader.close();
      } catch {
        // 读取句柄已关闭
      }
      if (error instanceof RestoreStageError) throw error;
      throw new RestoreStageError('replay', 'RESTORE_STATEMENT_FAILED');
    });
    await reader.close();
  }

  /** 取消当前专用连接后端上仍在执行的语句/COPY（由独立短连接发送，不影响业务连接池）。 */
  async cancelActiveBackend(timeoutMs: number): Promise<boolean> {
    if (!this.databaseUrlForCancel || !this.pid) return false;
    return cancelPostgresBackend(this.databaseUrlForCancel, this.pid, timeoutMs);
  }

  /** 正常提交：明确收到 COMMIT 回执才算成功；回执丢失/超时抛出未知结果错误。 */
  async commit(remainingMs: number): Promise<void> {
    if (!this.inTransaction) {
      throw new RestoreStageError('commit', 'RESTORE_NOT_IN_TRANSACTION');
    }
    const faults = this.options.faults;
    await this.setLocalTransactionSettings(remainingMs);
    if (faults?.failBeforeCommit) {
      throw new RestoreStageError('commit', 'RESTORE_FAILED_BEFORE_COMMIT');
    }
    try {
      const result = await withTimeout(
        this.client.query('COMMIT'),
        Math.max(1, Math.floor(remainingMs))
      );
      this.inTransaction = false;
      if (String(result.command ?? '').toUpperCase() !== 'COMMIT') {
        throw new RestoreStageError('commit', 'RESTORE_COMMIT_ROLLED_BACK');
      }
    } catch (error) {
      this.destroy();
      if (error instanceof RestoreStageError && error.code === 'RESTORE_COMMIT_ROLLED_BACK') {
        // 服务器明确返回回滚，会话已结束；交由控制连接按原凭证核验未提交。
        throw error;
      }
      throw new RestoreStageError('commit', 'RESTORE_COMMIT_RESULT_UNKNOWN');
    }
    if (faults?.loseCommitReceipt) {
      // 真实数据库已经提交，但客户端连接被破坏拿不到回执，转入原凭证核验。
      this.destroy();
      throw new RestoreStageError('commit', 'RESTORE_COMMIT_RESULT_UNKNOWN');
    }
  }

  /** 回滚确认：超时/断线视为回滚结果不明，由控制连接确认旧事务是否退出。 */
  async rollback(cleanupMs: number): Promise<void> {
    if (!this.inTransaction) return;
    const faults = this.options.faults;
    try {
      await withTimeout(this.client.query('ROLLBACK'), Math.max(1, Math.floor(cleanupMs)));
      this.inTransaction = false;
    } catch {
      this.destroy();
      throw new RestoreStageError('rollback', 'RESTORE_ROLLBACK_UNCONFIRMED');
    }
    if (faults?.loseRollbackReceipt) {
      this.destroy();
      throw new RestoreStageError('rollback', 'RESTORE_ROLLBACK_UNCONFIRMED');
    }
  }

  /** 正常释放锁并关闭连接（带短超时，失败时销毁传输）。 */
  async releaseAndClose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.connected) {
      try {
        if (this.lockHeld) {
          await withTimeout(this.client.query('SELECT pg_advisory_unlock($1, $2)', [
            RESTORE_DB_LOCK_KEY_1,
            RESTORE_DB_LOCK_KEY_2,
          ]), 1000);
        }
      } catch {
        // 解锁失败由连接结束兜底释放
      }
      this.lockHeld = false;
      try {
        await withTimeout(this.client.end(), 1500);
      } catch {
        this.destroy();
      }
    }
    this.connected = false;
    this.lockHeld = false;
    this.inTransaction = false;
  }

  /** 立即销毁专用传输（不等待回执），用于超时/断线后等待数据库确认旧事务退出。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try {
      this.activeCopy?.abort(new Error('restore connection destroyed'));
    } catch {
      // 忽略流已销毁
    }
    this.activeCopy = null;
    try {
      const connection = (this.client as unknown as {
        connection?: { stream?: { destroy?: () => void } };
      }).connection;
      connection?.stream?.destroy?.();
    } catch {
      // 忽略底层已关闭
    }
    try {
      void this.client.end().catch(() => undefined);
    } catch {
      // 忽略
    }
    this.connected = false;
    this.lockHeld = false;
    this.inTransaction = false;
    this.closed = true;
  }
}

/** 带 64 KiB 量级回压的 COPY FROM STDIN 写入实现：上游写入经 pipeline 驱动 pg-copy-streams。 */
class PostgresCopyIngest implements PostgresCopyIngestHandle {
  private readonly input: PassThrough;
  private readonly copyStream: Writable & { rowCount: number; destroy(error?: Error): void };
  private readonly done: Promise<void>;
  private finished = false;
  private aborted = false;

  constructor(
    client: pg.Client,
    command: string,
    private readonly observer?: { onBackpressure?: () => void; onBuffered?: (bytes: number) => void }
  ) {
    this.input = new PassThrough({ highWaterMark: RESTORE_STREAM_HIGH_WATER_MARK });
    this.copyStream = client.query(
      copyStreams.from(command, { highWaterMark: RESTORE_STREAM_HIGH_WATER_MARK }) as never
    ) as unknown as Writable & { rowCount: number; destroy(error?: Error): void };
    this.done = pipeline(this.input, this.copyStream);
    // 预先挂接拒绝处理，错误在 end()/abort() 或回放 catch 中读取，避免未处理拒绝。
    this.done.catch(() => undefined);
  }

  async write(chunk: Buffer): Promise<void> {
    if (chunk.length === 0) return;
    if (this.aborted) throw new RestoreStageError('replay', 'RESTORE_COPY_FAILED');
    const accepted = this.input.write(chunk);
    this.observer?.onBuffered?.(this.bufferedBytes());
    if (!accepted) {
      this.observer?.onBackpressure?.();
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const cleanup = () => {
          this.input.off('drain', onDrain);
          this.input.off('error', onError);
          this.copyStream.off('error', onError);
        };
        this.input.once('drain', onDrain);
        this.input.once('error', onError);
        this.copyStream.once('error', onError);
      });
    }
  }

  async end(): Promise<void> {
    if (this.aborted) throw new RestoreStageError('replay', 'RESTORE_COPY_FAILED');
    this.finished = true;
    this.input.end();
    try {
      await this.done;
    } catch {
      throw new RestoreStageError('replay', 'RESTORE_COPY_FAILED');
    }
  }

  abort(error?: Error): void {
    if (this.aborted) return;
    this.aborted = true;
    try {
      this.input.destroy(error);
    } catch {
      // 忽略
    }
    try {
      this.copyStream.destroy(error);
    } catch {
      // 忽略
    }
  }

  bufferedBytes(): number {
    return this.input.writableLength + this.input.readableLength + this.copyStream.writableLength;
  }

  get wasFinished(): boolean {
    return this.finished;
  }
}

async function writeStreamChunk(
  stream: NodeJS.WritableStream & { write(chunk: Buffer): boolean },
  chunk: Buffer,
  options: {
    deadlineAt: number;
    onBackpressure?: () => void;
    onChunkSent?: (bytes: number) => void;
  },
  countBackpressure: boolean
): Promise<void> {
  const remaining = options.deadlineAt - Date.now();
  if (remaining <= 0) throw new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE');
  if (!stream.write(chunk)) {
    if (countBackpressure) options.onBackpressure?.();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE'));
      }, Math.max(1, options.deadlineAt - Date.now()));
      timer.unref?.();
      const onDrain = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (error?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error ?? new RestoreStageError('replay', 'RESTORE_CONNECTION_LOST'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        stream.off('drain', onDrain);
        stream.off('error', onError);
        stream.off('close', onError);
      };
      stream.once('drain', onDrain);
      stream.once('error', onError);
      stream.once('close', onError);
    });
  }
  options.onChunkSent?.(chunk.length);
}

/** 使用独立短连接对指定后端执行 pg_cancel_backend，用于失败/取消时停止仍在执行的语句或 COPY。 */
export async function cancelPostgresBackend(
  databaseUrl: string,
  backendPid: number,
  timeoutMs: number
): Promise<boolean> {
  const bounded = Math.max(100, Math.min(2000, Math.floor(timeoutMs)));
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: bounded,
    statement_timeout: bounded,
    application_name: 'nbot-restore-cancel',
  });
  try {
    await withTimeout(client.connect(), bounded);
    const result = await withTimeout(
      client.query<{ cancelled: boolean }>('SELECT pg_cancel_backend($1) AS cancelled', [backendPid]),
      bounded
    );
    return Boolean(result.rows[0]?.cancelled);
  } catch {
    return false;
  } finally {
    try {
      await withTimeout(client.end(), Math.max(200, Math.min(1000, bounded)));
    } catch {
      try {
        const connection = (client as unknown as {
          connection?: { stream?: { destroy?: () => void } };
        }).connection;
        connection?.stream?.destroy?.();
      } catch {
        // 忽略
      }
    }
  }
}

/** 控制连接：独立限时会话，等同一数据库独占锁释放后按原 UUID 核对提交凭证。 */
export class PostgresControlSession {
  private readonly client: pg.Client;
  public lockHeld = false;
  public pid: number | null = null;

  constructor(
    databaseUrl: string,
    private readonly options: { connectTimeoutMs: number; statementTimeoutMs: number }
  ) {
    this.client = new pg.Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: Math.max(100, Math.floor(options.connectTimeoutMs)),
      application_name: 'nbot-restore-verify',
      statement_timeout: Math.max(100, Math.floor(options.statementTimeoutMs)),
    });
    this.client.on('error', () => undefined);
  }

  async connect(): Promise<void> {
    await this.client.connect();
    const result = await this.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    this.pid = result.rows[0]?.pid ?? null;
  }

  /** 尝试取得同一数据库独占锁；等待受限时抛出 RESTORE_DB_LOCK_TIMEOUT。 */
  async acquireExclusiveLock(waitMs: number): Promise<void> {
    const bounded = Math.max(1, Math.floor(waitMs));
    try {
      await this.client.query(`SET lock_timeout = '${bounded}ms'`);
      await this.client.query('SELECT pg_advisory_lock($1, $2)', [
        RESTORE_DB_LOCK_KEY_1,
        RESTORE_DB_LOCK_KEY_2,
      ]);
      this.lockHeld = true;
      await this.client.query('RESET lock_timeout');
    } catch (error) {
      if (sqlState(error) === '55P03' || sqlState(error) === '57014') {
        throw new RestoreStageError('verify_lock', 'RESTORE_DB_LOCK_TIMEOUT');
      }
      throw new RestoreStageError('verify_lock', 'RESTORE_DB_LOCK_FAILED');
    }
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    params: unknown[] = []
  ): Promise<T[]> {
    const result = await this.client.query(sqlText, params as never[]);
    return rowsOf<T>(result);
  }

  async releaseAndClose(): Promise<void> {
    try {
      if (this.lockHeld) {
        await this.client.query('SELECT pg_advisory_unlock($1, $2)', [
          RESTORE_DB_LOCK_KEY_1,
          RESTORE_DB_LOCK_KEY_2,
        ]);
      }
    } catch {
      // 忽略解锁异常，连接关闭兜底
    }
    this.lockHeld = false;
    try {
      await this.client.end();
    } catch {
      // 忽略
    }
  }

  forceClose(): void {
    try {
      const connection = (this.client as unknown as {
        connection?: { stream?: { destroy?: () => void } };
      }).connection;
      connection?.stream?.destroy?.();
    } catch {
      // 忽略
    }
    try {
      void this.client.end().catch(() => undefined);
    } catch {
      // 忽略
    }
  }
}

/** 创建控制连接；受控故障可模拟控制连接不可用。 */
export function createPostgresControlSession(
  databaseUrl: string,
  options: {
    connectTimeoutMs?: number;
    statementTimeoutMs?: number;
    faults?: RestoreFaultHooks;
  } = {}
): PostgresControlSession {
  if (isControlUnavailable(options.faults)) {
    throw new RestoreStageError('verify', 'RESTORE_CONTROL_UNAVAILABLE');
  }
  return new PostgresControlSession(databaseUrl, {
    connectTimeoutMs: options.connectTimeoutMs ?? 3000,
    statementTimeoutMs: options.statementTimeoutMs ?? 8000,
  });
}
