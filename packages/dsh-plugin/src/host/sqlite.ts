/**
 * 原生宿主的 SQLite 存储外壳（P03b）：打开、关闭、Schema 迁移与事务助手。
 *
 * 只用 Node 24 内置的 node:sqlite，不引入原生扩展。文件必须落在私有 profile 的数据目录里，
 * 以 0600 创建；同一路径在同一进程内只允许一个打开的存储。Schema 版本记在 PRAGMA user_version，
 * 高于本实现已知版本的库拒绝打开。
 *
 * node:sqlite 是同步的，而端口的事务体是异步的：每个存储用一个进程内的 Promise 队列把事务串行化，
 * 事务体在 BEGIN IMMEDIATE … COMMIT 之间执行；AsyncLocalStorage 标出正在进行的事务，
 * 事务里再开事务或调用非事务方法都会被拒绝。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Scope } from '@iui/protocol';
import {
  claimOutboxRows,
  HostStoreError,
  listRecoverableRows,
  RecordTables,
  type AnchorRecord,
  type MutationRecord,
  type OperationRecord,
  type OperationStore,
  type OperationTx,
  type OutboxKey,
  type OutboxTask,
  type PrepareRecord,
  type RecoverableOperation,
  type SourceRecord,
  type SurfaceRecord,
  type ValidationRecord,
} from './operations.js';

export {
  HostStoreError,
  prepareRecordFrom,
  toConfirmationRecord,
  type AnchorRecord,
  type MutationRecord,
  type OperationItem,
  type OperationRecord,
  type OperationStore,
  type OperationTx,
  type OutboxKind,
  type OutboxTask,
  type PrepareRecord,
  type Publication,
  type RecoverableOperation,
  type SourceRecord,
  type SurfaceRecord,
  type ValidationRecord,
} from './operations.js';

/** 本实现已知的 Schema 版本；迁移按版本号顺序执行。 */
export const HOST_STORE_SCHEMA_VERSION = 1;

/** 领取租约的默认时长（毫秒）。 */
export const DEFAULT_LEASE_MS = 60_000;

export interface HostStoreOptions {
  /** 绝对路径；父目录不存在则创建。 */
  file: string;
  /** 领取租约时长（毫秒），默认 60000。 */
  leaseMs?: number;
}

/** 打开后的连接设置，启动自检与诊断用。 */
export interface HostStoreSettings {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly foreignKeys: boolean;
  readonly busyTimeoutMs: number;
}

export interface HostStore extends OperationStore {
  readonly file: string;
  readonly schemaVersion: number;
  /** 打开后实际生效的连接设置。 */
  readonly settings: HostStoreSettings;
  close(): Promise<void>;
}

interface TransactionMark {
  /** 事务结束后置为 false：事务里派生、事后才运行的异步分支不算在事务里。 */
  live: boolean;
}

const transactionScope = new AsyncLocalStorage<TransactionMark>();
/** 本进程内已打开（或正在打开）的存储路径。 */
const openPaths = new Set<string>();

const SCHEMA_V1 = `
CREATE TABLE surfaces (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  surface_id TEXT NOT NULL,
  create_call_id TEXT NOT NULL,
  create_tool_name TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'submitting', 'uncertain', 'submitted', 'partial', 'closed', 'expired')),
  publication TEXT NOT NULL CHECK (publication IN ('pending', 'published', 'failed')),
  snapshot_json TEXT NOT NULL,
  initial_json TEXT NOT NULL,
  protected_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (tenant_id, actor_id, session_id, surface_id)
) STRICT;

CREATE UNIQUE INDEX surfaces_by_create_call
  ON surfaces (tenant_id, actor_id, session_id, create_call_id);

CREATE TABLE anchors (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  create_call_id TEXT NOT NULL,
  surface_id TEXT NOT NULL,
  create_tool_name TEXT NOT NULL,
  publication TEXT NOT NULL CHECK (publication IN ('pending', 'published', 'failed')),
  result_seq INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, session_id, create_call_id)
) STRICT;

CREATE TABLE prepares (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  surface_id TEXT NOT NULL,
  prepare_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  data_revision INTEGER NOT NULL,
  binding_version TEXT NOT NULL,
  source_version TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  frozen_input TEXT NOT NULL,
  params_json TEXT NOT NULL,
  params_digest TEXT NOT NULL,
  issues_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  warning_ids_json TEXT NOT NULL,
  warnings_digest TEXT NOT NULL,
  confirmation_ref TEXT,
  confirmation_expires_at TEXT,
  consumed INTEGER NOT NULL CHECK (consumed IN (0, 1)),
  superseded INTEGER NOT NULL CHECK (superseded IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, session_id, surface_id, prepare_id)
) STRICT;

CREATE INDEX prepares_by_action
  ON prepares (tenant_id, actor_id, session_id, surface_id, action_id);

CREATE TABLE operations (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  surface_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('local', 'agent', 'tool')),
  base_revision INTEGER NOT NULL,
  request_digest TEXT NOT NULL,
  frozen_input TEXT NOT NULL,
  params_json TEXT NOT NULL,
  params_digest TEXT NOT NULL,
  required_warning_ids_json TEXT NOT NULL,
  acknowledged_warning_ids_json TEXT NOT NULL,
  prepare_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'partial', 'failed', 'unknown')),
  status_version INTEGER NOT NULL,
  downstream_request_id TEXT NOT NULL,
  receipt_json TEXT,
  items_json TEXT NOT NULL,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, session_id, surface_id, operation_id)
) STRICT;

CREATE INDEX operations_by_status ON operations (status);

CREATE TABLE mutations (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  surface_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  request_digest TEXT NOT NULL,
  result_revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, session_id, surface_id, mutation_id)
) STRICT;

CREATE TABLE validations (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  surface_id TEXT NOT NULL,
  data_revision INTEGER NOT NULL,
  template_fingerprint TEXT NOT NULL,
  source_version TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  issues_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, session_id, surface_id, data_revision)
) STRICT;

CREATE TABLE sources (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL,
  source_version TEXT NOT NULL,
  data_json TEXT NOT NULL,
  view_json TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  issues_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, session_id, source_ref)
) STRICT;

CREATE TABLE outbox (
  kind TEXT NOT NULL CHECK (kind IN ('execute', 'reconcile')),
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  surface_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  claim_owner TEXT,
  claim_epoch INTEGER NOT NULL DEFAULT 0,
  claim_until INTEGER,
  attempt INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (kind, tenant_id, actor_id, session_id, surface_id, operation_id)
) STRICT;

CREATE INDEX outbox_open ON outbox (completed_at, claim_until);
`;

/** 第 N 项把 Schema 从版本 N-1 升到版本 N。 */
const MIGRATIONS: readonly string[] = [SCHEMA_V1];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get();
  if (!isPlainObject(row) || typeof row.user_version !== 'number') {
    throw new HostStoreError('HOST_UNAVAILABLE', '读不到 Schema 版本', 'unreadable_version');
  }
  return row.user_version;
}

/** 按序执行迁移；每一步在自己的事务里完成，失败时回滚并保留原版本。 */
function migrate(db: DatabaseSync): void {
  const current = readUserVersion(db);
  if (current > HOST_STORE_SCHEMA_VERSION) {
    throw new HostStoreError(
      'HOST_UNAVAILABLE',
      `存储的 Schema 版本 ${current} 高于本实现支持的 ${HOST_STORE_SCHEMA_VERSION}`,
      'store_version_too_new',
    );
  }
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    const script = MIGRATIONS[version];
    if (script === undefined) break;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(script);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 连接本身失效时回滚会失败；不让它盖住原始错误
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new HostStoreError('HOST_UNAVAILABLE', `迁移到 Schema 版本 ${version + 1} 失败：${message}`, 'migration_failed');
    }
  }
}

function configure(db: DatabaseSync): HostStoreSettings {
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  const journal = db.prepare('PRAGMA journal_mode').get();
  const synchronous = db.prepare('PRAGMA synchronous').get();
  const foreignKeys = db.prepare('PRAGMA foreign_keys').get();
  const busyTimeout = db.prepare('PRAGMA busy_timeout').get();
  return {
    journalMode: isPlainObject(journal) && typeof journal.journal_mode === 'string' ? journal.journal_mode : '',
    synchronous: isPlainObject(synchronous) && typeof synchronous.synchronous === 'number' ? synchronous.synchronous : -1,
    foreignKeys: isPlainObject(foreignKeys) && foreignKeys.foreign_keys === 1,
    busyTimeoutMs: isPlainObject(busyTimeout) && typeof busyTimeout.timeout === 'number' ? busyTimeout.timeout : -1,
  };
}

class SqliteHostStore implements HostStore {
  readonly file: string;
  readonly schemaVersion = HOST_STORE_SCHEMA_VERSION;
  readonly settings: HostStoreSettings;
  private readonly tables: RecordTables;
  private readonly leaseMs: number;
  /** 本进程实例的领取者标识。 */
  private readonly owner = randomUUID();
  private queue: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly db: DatabaseSync,
    file: string,
    leaseMs: number,
    settings: HostStoreSettings,
  ) {
    this.file = file;
    this.leaseMs = leaseMs;
    this.settings = settings;
    this.tables = new RecordTables(db);
  }

  /** 事务进行中不能调用非事务方法；关闭后一切方法都拒绝。 */
  private guard(method: string): void {
    const mark = transactionScope.getStore();
    if (mark !== undefined && mark.live) {
      throw new HostStoreError('INVALID_FIELD', `事务进行中不能调用 ${method}`, 'non_transactional_call');
    }
    if (this.closed) throw new HostStoreError('HOST_UNAVAILABLE', '存储已关闭', 'store_closed');
  }

  /** 把任务排到串行队列上；队列本身永不拒绝，失败只回到调用方。 */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async inTransaction<T>(body: () => Promise<T>): Promise<T> {
    if (this.closed) throw new HostStoreError('HOST_UNAVAILABLE', '存储已关闭', 'store_closed');
    const mark: TransactionMark = { live: true };
    return transactionScope.run(mark, async () => {
      this.db.exec('BEGIN IMMEDIATE');
      let outcome: T;
      try {
        outcome = await body();
      } catch (error) {
        this.rollback();
        throw error;
      }
      mark.live = false;
      try {
        this.db.exec('COMMIT');
      } catch (error) {
        this.rollback();
        const message = error instanceof Error ? error.message : String(error);
        throw new HostStoreError('HOST_UNAVAILABLE', `提交事务失败：${message}`, 'commit_failed');
      }
      return outcome;
    });
  }

  private rollback(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      // 连接失效或事务已不存在时回滚会失败；保留原始错误
    }
  }

  async transaction<T>(fn: (tx: OperationTx) => Promise<T>): Promise<T> {
    const mark = transactionScope.getStore();
    if (mark !== undefined && mark.live) {
      throw new HostStoreError('INVALID_FIELD', '事务里不能再开事务', 'nested_transaction');
    }
    this.guard('transaction');
    return this.enqueue(() => this.inTransaction(() => fn(this.tables)));
  }

  async getSurface(scope: Scope, surfaceId: string): Promise<SurfaceRecord | null> {
    this.guard('getSurface');
    return this.tables.getSurface(scope, surfaceId);
  }

  async getSurfaceByCall(scope: Scope, createCallId: string): Promise<SurfaceRecord | null> {
    this.guard('getSurfaceByCall');
    return this.tables.getSurfaceByCall(scope, createCallId);
  }

  async getAnchorByCall(scope: Scope, createCallId: string): Promise<AnchorRecord | null> {
    this.guard('getAnchorByCall');
    return this.tables.getAnchorByCall(scope, createCallId);
  }

  async getPrepare(scope: Scope, surfaceId: string, prepareId: string): Promise<PrepareRecord | null> {
    this.guard('getPrepare');
    return this.tables.getPrepare(scope, surfaceId, prepareId);
  }

  async getOperation(scope: Scope, surfaceId: string, operationId: string): Promise<OperationRecord | null> {
    this.guard('getOperation');
    return this.tables.getOperation(scope, surfaceId, operationId);
  }

  async listOperations(scope: Scope, surfaceId: string): Promise<OperationRecord[]> {
    this.guard('listOperations');
    return this.tables.listOperations(scope, surfaceId);
  }

  async getMutation(scope: Scope, surfaceId: string, mutationId: string): Promise<MutationRecord | null> {
    this.guard('getMutation');
    return this.tables.getMutation(scope, surfaceId, mutationId);
  }

  async latestValidation(scope: Scope, surfaceId: string): Promise<ValidationRecord | null> {
    this.guard('latestValidation');
    return this.tables.latestValidation(scope, surfaceId);
  }

  async getSource(scope: Scope, sourceRef: string): Promise<SourceRecord | null> {
    this.guard('getSource');
    return this.tables.getSource(scope, sourceRef);
  }

  async claimOutbox(limit: number, now: number): Promise<OutboxTask[]> {
    this.guard('claimOutbox');
    const { db, leaseMs, owner } = this;
    return this.enqueue(() =>
      this.inTransaction(async () => claimOutboxRows(db, { limit, now, leaseMs, owner })),
    );
  }

  async completeOutbox(key: OutboxKey, now: number): Promise<void> {
    this.guard('completeOutbox');
    return this.enqueue(() =>
      this.inTransaction(async () => {
        this.tables.completeOutbox(key, now);
      }),
    );
  }

  listRecoverable(now: number): RecoverableOperation[] {
    this.guard('listRecoverable');
    return listRecoverableRows(this.db, now);
  }

  async close(): Promise<void> {
    // 关闭是幂等的：只在事务进行中拒绝
    const mark = transactionScope.getStore();
    if (mark !== undefined && mark.live) {
      throw new HostStoreError('INVALID_FIELD', '事务进行中不能调用 close', 'non_transactional_call');
    }
    if (this.closing === null) {
      this.closed = true;
      const { db, file } = this;
      // 等在途事务结束再关连接；排队中尚未开始的事务以 store_closed 失败
      this.closing = this.queue.then(() => {
        db.close();
        openPaths.delete(file);
      });
    }
    return this.closing;
  }
}

/**
 * 打开（必要时创建）宿主存储。
 *
 * 失败一律拒绝并释放占用：相对路径 INVALID_FIELD；路径不是常规文件或含符号链接 HOST_UNAVAILABLE；
 * 同一进程内重复打开 already_open；Schema 版本过新 store_version_too_new。
 */
export async function openHostStore(options: HostStoreOptions): Promise<HostStore> {
  if (!isAbsolute(options.file)) {
    throw new HostStoreError('INVALID_FIELD', '存储文件必须是绝对路径', 'relative_path');
  }
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new HostStoreError('INVALID_FIELD', '租约时长必须是正整数毫秒', 'bad_lease');
  }
  const file = resolve(options.file);
  // 先占位再做任何等待：并发打开同一路径时只有一个能继续
  if (openPaths.has(file)) {
    throw new HostStoreError('HOST_UNAVAILABLE', '同一进程内该路径已有打开的存储', 'already_open');
  }
  openPaths.add(file);
  let db: DatabaseSync | null = null;
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const existing = await lstat(file).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (existing === null) {
      // 先以 0600 建出空文件，SQLite 把零长文件当作空库
      const handle = await open(file, 'wx', 0o600);
      await handle.close();
    } else if (!existing.isFile()) {
      throw new HostStoreError('HOST_UNAVAILABLE', '存储路径不是常规文件', 'unsafe_store_path');
    }
    try {
      db = new DatabaseSync(file);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HostStoreError('HOST_UNAVAILABLE', `打开存储失败：${message}`, 'open_failed');
    }
    const connection = db;
    // 版本检查先于任何会改动文件的设置
    const version = readUserVersion(connection);
    if (version > HOST_STORE_SCHEMA_VERSION) {
      throw new HostStoreError(
        'HOST_UNAVAILABLE',
        `存储的 Schema 版本 ${version} 高于本实现支持的 ${HOST_STORE_SCHEMA_VERSION}`,
        'store_version_too_new',
      );
    }
    const settings = configure(connection);
    migrate(connection);
    if (((await lstat(file)).mode & 0o777) !== 0o600) await chmod(file, 0o600);
    return new SqliteHostStore(connection, file, leaseMs, settings);
  } catch (error) {
    db?.close();
    openPaths.delete(file);
    throw error;
  }
}
