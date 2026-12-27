/**
 * 原生宿主 SQLite 操作存储的行为用例（P03b）。
 *
 * 测试数据库建在系统临时目录的子目录里，每个用例结束后删除，不写入仓库。
 * 覆盖：打开与关闭、Schema 版本、权限、符号链接、往返、版本 CAS、确认消费、主键冲突、
 * outbox 领取与完成、可恢复操作、事务回滚与嵌套、关闭后拒绝，以及配 @iui/core 的最小链路。
 */
import { readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { CanonicalizationError, canonicalize, sha256Hex } from '@iui/protocol';
import type {
  ActionDescriptor,
  Confirmation,
  DispatchIntent,
  HostEvent,
  Issue,
  Limits,
  Mutation,
  OperationStatus,
  Result,
  Scope,
  SurfaceSnapshot,
  SurfaceStatus,
  ValidationState,
  View,
} from '@iui/protocol';
import {
  buildDispatchIntent,
  createProviderRegistry,
  nextOperationStatus,
  nextSurfaceStatus,
  prepareOperation,
  requestDigest,
  validateExecute,
  warningId,
  type ActionBinding,
} from '@iui/core';
import {
  HOST_STORE_SCHEMA_VERSION,
  HostStoreError,
  openHostStore,
  type HostStore,
  type HostStoreOptions,
  type MutationRecord,
  type OperationRecord,
  type OutboxTask,
  type PrepareRecord,
  type RecoverableOperation,
  type SurfaceRecord,
  type ValidationRecord,
} from '../src/host/sqlite.js';
import {
  prepareRecordFrom,
  toConfirmationRecord,
  type OperationStore,
  type OperationTx,
} from '../src/host/operations.js';
import { HostError } from '../src/host/error.js';
import { createProviderHost, type ProviderHost } from '../src/host/provider.js';
import {
  isVersionedAgentDigest,
  scopeOf,
  SurfaceService,
  type ActionCommand,
  type DeliveryMessage,
} from '../src/host/service.js';

const SCOPE: Scope = { tenantId: 'profile-私有', actorId: 'owner', sessionId: 'session-1' };
const OTHER_SCOPE: Scope = { tenantId: 'profile-私有', actorId: 'owner', sessionId: 'session-2' };
const NOW = Date.parse('2026-12-20T08:00:00.000Z');
const LEASE = 60_000;
/** 带版本摘要：`jcs-v1:` 加 43 个 Base64URL 字符；agent 投递的领取前提（版本门控）。 */
const VERSIONED_DIGEST = `jcs-v1:${Buffer.alloc(32, 0).toString('base64url')}`;

let dir = '';
let counter = 0;
const opened: HostStore[] = [];

function storeFile(name = `store-${(counter += 1)}.sqlite`): string {
  return join(dir, name);
}

async function open(options: Partial<HostStoreOptions> & { file: string }): Promise<HostStore> {
  const store = await openHostStore({ leaseMs: LEASE, ...options });
  opened.push(store);
  return store;
}

async function closeAll(): Promise<void> {
  for (const store of opened.splice(0)) {
    await store.close().catch(() => undefined);
  }
}

function surface(overrides: Partial<SurfaceRecord> = {}): SurfaceRecord {
  return {
    scope: SCOPE,
    surfaceId: 'sf_1',
    createCallId: 'call-1',
    createToolName: 'ui_present',
    templateRef: null,
    revision: 1,
    status: 'open',
    publication: 'published',
    snapshot: snapshotFor('sf_1', 1),
    initialData: { period: '7d' },
    protectedPaths: [],
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: NOW + 30 * 24 * 3600_000,
    ...overrides,
  };
}

function snapshotFor(surfaceId: string, revision: number, status: SurfaceStatus = 'open'): SurfaceSnapshot {
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId,
    revision,
    status,
    title: '选择对比范围',
    summary: '选择时间范围后继续分析。',
    view: {
      modes: ['inline', 'fullscreen'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['period', 'go'] },
        {
          id: 'period',
          type: 'Choice',
          label: '时间范围',
          bind: '/period',
          options: [
            { value: '7d', label: '近七天' },
            { value: '30d', label: '近三十天' },
          ],
        },
        { id: 'go', type: 'Button', label: '继续分析', actionId: 'analyze' },
      ],
      actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
    },
    data: { period: '7d' },
    actions: [{ id: 'analyze', kind: 'agent', read: ['/period'], prepare: 'none', executable: true, terminal: false }],
    origin: { templateFingerprint: 'tfp-1', sourceVersion: 'src-1' },
  };
}

function prepare(overrides: Partial<PrepareRecord> = {}): PrepareRecord {
  return {
    prepareId: 'prep_1',
    scope: SCOPE,
    surfaceId: 'sf_1',
    actionId: 'analyze',
    revision: 1,
    params: { fields: { '/period': '7d' }, input: {}, bindingVersion: 'analyze-b1', sourceVersion: 'src-1' },
    paramsDigest: 'digest-params',
    requiredWarningIds: [],
    warningsDigest: sha256Hex(canonicalize([])),
    frozenInput: {},
    issues: [],
    warnings: [],
    ruleVersion: 'rule-1',
    bindingVersion: 'analyze-b1',
    sourceVersion: 'src-1',
    confirmationRef: null,
    confirmationExpiresAt: null,
    consumed: false,
    superseded: false,
    createdAt: NOW,
    ...overrides,
  };
}

function operation(overrides: Partial<OperationRecord> = {}): OperationRecord {
  return {
    scope: SCOPE,
    surfaceId: 'sf_1',
    operationId: 'op_1',
    actionId: 'analyze',
    kind: 'agent',
    baseRevision: 1,
    requestDigest: 'digest-request',
    frozenInput: {},
    params: { fields: { '/period': '7d' }, input: {}, bindingVersion: 'analyze-b1', sourceVersion: 'src-1' },
    paramsDigest: 'digest-params',
    requiredWarningIds: [],
    acknowledgedWarningIds: [],
    delivery: null,
    prepareId: 'prep_1',
    status: 'pending',
    statusVersion: 1,
    downstreamRequestId: 'op_1',
    receipt: null,
    items: [],
    errorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function mutation(overrides: Partial<MutationRecord> = {}): MutationRecord {
  return {
    scope: SCOPE,
    surfaceId: 'sf_1',
    mutationId: 'mut_1',
    baseRevision: 1,
    requestDigest: 'digest-mutation',
    resultRevision: 2,
    result: snapshotFor('sf_1', 2),
    createdAt: NOW,
    ...overrides,
  };
}

function validation(overrides: Partial<ValidationRecord> = {}): ValidationRecord {
  return {
    scope: SCOPE,
    surfaceId: 'sf_1',
    dataRevision: 1,
    templateFingerprint: 'tfp-1',
    sourceVersion: 'src-1',
    ruleVersion: 'rule-1',
    issues: [],
    expiresAt: new Date(NOW + 60_000).toISOString(),
    ...overrides,
  };
}

function issue(severity: Issue['severity'], message: string, path?: string): Issue {
  return { severity, message, ...(path === undefined ? {} : { path }), ruleVersion: 'rule-1', source: 'schema' };
}

function task(overrides: Partial<OutboxTask> = {}): OutboxTask {
  return {
    kind: 'execute',
    scope: SCOPE,
    surfaceId: 'sf_1',
    operationId: 'op_1',
    payload: { frozen: true },
    claimEpoch: 0,
    attempt: 0,
    claimUntil: null,
    createdAt: NOW,
    completedAt: null,
    ...overrides,
  };
}

async function write(store: OperationStore, fn: (tx: OperationTx) => Promise<void>): Promise<void> {
  await store.transaction(fn);
}

async function read<T>(store: OperationStore, fn: (tx: OperationTx) => T): Promise<T> {
  return store.transaction((tx) => Promise.resolve(fn(tx)));
}

async function expectCode(promise: Promise<unknown>, code: string, detail?: string): Promise<void> {
  await expect(promise).rejects.toSatisfy((error: unknown) => {
    if (!(error instanceof HostStoreError)) return false;
    return error.code === code && (detail === undefined || error.detail === detail);
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'iui-host-store-'));
});

afterEach(async () => {
  await closeAll();
  await rm(dir, { recursive: true, force: true });
});

describe('打开与关闭', () => {
  it('相对路径被拒绝', async () => {
    await expectCode(openHostStore({ file: 'relative/store.sqlite' }), 'INVALID_FIELD', 'relative_path');
  });

  it('父目录不存在则创建且权限为 0700，文件权限为 0600', async () => {
    const file = join(dir, 'nested', 'deeper', 'store.sqlite');
    const store = await open({ file });
    expect(store.file).toBe(file);
    expect(store.schemaVersion).toBe(HOST_STORE_SCHEMA_VERSION);
    const dirStat = await lstat(join(dir, 'nested', 'deeper'));
    expect(dirStat.mode & 0o777).toBe(0o700);
    const fileStat = await lstat(file);
    expect(fileStat.mode & 0o777).toBe(0o600);
  });

  it('打开后设置 WAL、FULL、外键与忙碌超时，Schema 版本为 1', async () => {
    const file = storeFile();
    const store = await open({ file });
    // synchronous、foreign_keys、busy_timeout 是连接级的，读当前连接的实际取值
    expect(store.settings).toEqual({
      journalMode: 'wal',
      synchronous: 2,
      foreignKeys: true,
      busyTimeoutMs: 5000,
    });
    await store.close();
    const db = new DatabaseSync(file);
    try {
      expect(db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 1 });
    } finally {
      db.close();
    }
  });

  it('已存在的路径是符号链接时拒绝打开', async () => {
    const target = storeFile('target.sqlite');
    await (await open({ file: target })).close();
    const link = join(dir, 'link.sqlite');
    await symlink(target, link);
    await expectCode(openHostStore({ file: link }), 'HOST_UNAVAILABLE', 'unsafe_store_path');
  });

  it('路径是目录时拒绝打开', async () => {
    const folder = join(dir, 'folder.sqlite');
    await mkdir(folder);
    await expectCode(openHostStore({ file: folder }), 'HOST_UNAVAILABLE', 'unsafe_store_path');
  });

  it('已存在且权限过宽的常规文件在打开时收紧为 0600', async () => {
    const file = storeFile();
    await writeFile(file, '');
    await chmod(file, 0o666);
    await (await open({ file })).close();
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
  });

  it('同一进程内同一路径第二次打开被拒绝，关闭后可以重新打开且数据仍在', async () => {
    const file = storeFile();
    const first = await open({ file });
    await expectCode(openHostStore({ file }), 'HOST_UNAVAILABLE', 'already_open');
    await write(first, async (tx) => {
      tx.putSurface(surface());
    });
    await first.close();
    const second = await open({ file });
    expect(await read(second, (tx) => tx.getSurface(SCOPE, 'sf_1'))).toEqual(surface());
    // 关闭是幂等的
    await first.close();
  });

  it('同一路径的不同写法视为同一路径', async () => {
    const file = storeFile('same.sqlite');
    await open({ file });
    await expectCode(openHostStore({ file: `${dir}/./same.sqlite` }), 'HOST_UNAVAILABLE', 'already_open');
  });

  it('并发打开同一路径只成功一个', async () => {
    const file = storeFile('race.sqlite');
    const results = await Promise.allSettled([openHostStore({ file }), openHostStore({ file }), openHostStore({ file })]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({ status: 'rejected', reason: { code: 'HOST_UNAVAILABLE', detail: 'already_open' } });
  });

  it('打开失败后不再占用该路径', async () => {
    const file = storeFile();
    const db = new DatabaseSync(file);
    db.exec('PRAGMA user_version = 99');
    db.close();
    await expectCode(openHostStore({ file }), 'HOST_UNAVAILABLE', 'store_version_too_new');
    const reopened = new DatabaseSync(file);
    reopened.exec('PRAGMA user_version = 0');
    reopened.close();
    await (await open({ file })).close();
  });

  it('user_version 大于已知版本时拒绝打开', async () => {
    const file = storeFile();
    await (await open({ file })).close();
    const db = new DatabaseSync(file);
    db.exec('PRAGMA user_version = 99');
    db.close();
    await expectCode(openHostStore({ file }), 'HOST_UNAVAILABLE', 'store_version_too_new');
  });

  it('user_version 为 0 的既有空库按迁移建表', async () => {
    const file = storeFile();
    const db = new DatabaseSync(file);
    db.close();
    const store = await open({ file });
    expect(store.schemaVersion).toBe(1);
    await write(store, async (tx) => {
      tx.putSurface(surface());
    });
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_1'))).not.toBeNull();
  });

  it('关闭后所有方法都拒绝 store_closed', async () => {
    const store = await open({ file: storeFile() });
    await store.close();
    await expectCode(store.transaction(async () => undefined), 'HOST_UNAVAILABLE', 'store_closed');
    await expectCode(store.getSurface(SCOPE, 'sf_1'), 'HOST_UNAVAILABLE', 'store_closed');
    await expectCode(store.claimOutbox(1, NOW), 'HOST_UNAVAILABLE', 'store_closed');
    await expectCode(store.completeOutbox(task(), NOW), 'HOST_UNAVAILABLE', 'store_closed');
    expect(() => store.listRecoverable(NOW)).toThrowError(HostStoreError);
  });
});

describe('记录往返', () => {
  it('卡片记录写入后读取，字段逐项相等（含中文、null、空数组、嵌套对象）', async () => {
    const store = await open({ file: storeFile() });
    const record = surface({ surfaceId: 'sf_中文', protectedPaths: ['/period'], expiresAt: null });
    record.snapshot = snapshotFor('sf_中文', 3);
    record.snapshot.data = {
      period: null,
      tags: [],
      nested: { 深: { 值: [1, { x: null }] } },
      文本: '中文"引号"\\反斜杠\n换行',
    };
    await write(store, async (tx) => {
      tx.putSurface(record);
    });
    const back = await read(store, (tx) => tx.getSurface(SCOPE, 'sf_中文'));
    expect(back).toEqual(record);
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'missing'))).toBeNull();
    expect(await read(store, (tx) => tx.getSurface(OTHER_SCOPE, 'sf_中文'))).toBeNull();
    // 事务外的只读入口读到同一份记录
    expect(await store.getSurface(SCOPE, 'sf_中文')).toEqual(record);
  });

  it('读取返回全新对象，修改它不影响存储', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
      tx.putPrepare(prepare());
      tx.putOperation(operation());
    });
    const first = await read(store, (tx) => tx.getSurface(SCOPE, 'sf_1'));
    const firstPrepare = await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1'));
    const firstOperation = await read(store, (tx) => tx.getOperation(SCOPE, 'sf_1', 'op_1'));
    if (first === null || firstPrepare === null || firstOperation === null) throw new Error('记录应当存在');
    first.revision = 99;
    first.snapshot.data.period = '30d';
    firstPrepare.consumed = true;
    firstOperation.status = 'succeeded';
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_1'))).toEqual(surface());
    expect(await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1'))).toEqual(prepare());
    expect(await read(store, (tx) => tx.getOperation(SCOPE, 'sf_1', 'op_1'))).toEqual(operation());
  });

  it('写入不保留调用方对象的引用', async () => {
    const store = await open({ file: storeFile() });
    const record = surface();
    await write(store, async (tx) => {
      tx.putSurface(record);
    });
    record.revision = 42;
    record.snapshot.data.period = '30d';
    record.protectedPaths.push('/period');
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_1'))).toEqual(surface());
  });

  it('准备记录、操作记录、变更记录与预检记录各自往返', async () => {
    const store = await open({ file: storeFile() });
    const prepareRecord = prepare({
      confirmationRef: 'confirm_1',
      confirmationExpiresAt: new Date(NOW + 300_000).toISOString(),
      requiredWarningIds: ['warn_b', 'warn_a'],
      issues: [issue('error', '错误')],
      warnings: [issue('warning', '警告', '/period')],
      frozenInput: { selection: ['r1', 'r2'], note: null, extra: { a: [] } },
    });
    const operationRecord = operation({
      items: [
        { id: 'r1', sourceVersion: 'v1', status: 'succeeded', receipt: { code: 'OK' } },
        { id: 'r2', status: 'unknown' },
        { id: 'r3', status: 'failed' },
      ],
      receipt: { 批次: 'B-1', 明细: [{ 序号: 1 }] },
      acknowledgedWarningIds: ['warn_a', 'warn_b'],
    });
    const mutationRecord = mutation();
    const validationRecord = validation({ issues: [issue('warning', '备注为空', '/note')] });
    await write(store, async (tx) => {
      tx.putPrepare(prepareRecord);
      tx.putOperation(operationRecord);
      tx.putMutation(mutationRecord);
      tx.putValidation(validationRecord);
    });
    expect(await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1'))).toEqual(prepareRecord);
    expect(await read(store, (tx) => tx.getOperation(SCOPE, 'sf_1', 'op_1'))).toEqual(operationRecord);
    expect(await read(store, (tx) => tx.getMutation(SCOPE, 'sf_1', 'mut_1'))).toEqual(mutationRecord);
    expect(await read(store, (tx) => tx.getValidation(SCOPE, 'sf_1', 1))).toEqual(validationRecord);
    expect(await read(store, (tx) => tx.latestValidation(SCOPE, 'sf_1'))).toEqual(validationRecord);
    expect(await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'missing'))).toBeNull();
    expect(await read(store, (tx) => tx.getOperation(OTHER_SCOPE, 'sf_1', 'op_1'))).toBeNull();
    expect(await read(store, (tx) => tx.getMutation(SCOPE, 'sf_1', 'missing'))).toBeNull();
    expect(await read(store, (tx) => tx.getValidation(SCOPE, 'sf_1', 9))).toBeNull();
  });

  it('预检按数据版本保留历史，最新一条取版本最高的', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putValidation(validation({ dataRevision: 2 }));
      tx.putValidation(validation({ dataRevision: 1 }));
      tx.putValidation(validation({ dataRevision: 5 }));
    });
    expect((await read(store, (tx) => tx.latestValidation(SCOPE, 'sf_1')))?.dataRevision).toBe(5);
    expect(await read(store, (tx) => tx.getValidation(SCOPE, 'sf_1', 2))).toEqual(validation({ dataRevision: 2 }));
  });

  it('锚点按创建调用键唯一，并可按调用键反查卡片', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putAnchor({
        scope: SCOPE,
        createCallId: 'call-1',
        surfaceId: 'sf_1',
        createToolName: 'ui_present',
        publication: 'pending',
        requestDigest: 'digest-a',
        resultSeq: null,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    const anchor = await read(store, (tx) => tx.getAnchorByCall(SCOPE, 'call-1'));
    expect(anchor).toMatchObject({ surfaceId: 'sf_1', publication: 'pending', resultSeq: null });
    expect(await read(store, (tx) => tx.getAnchorByCall(OTHER_SCOPE, 'call-1'))).toBeNull();
    await expectCode(
      write(store, async (tx) => {
        tx.putAnchor({
          scope: SCOPE,
          createCallId: 'call-1',
          surfaceId: 'sf_2',
          createToolName: 'ui_present',
          publication: 'pending',
          requestDigest: 'digest-a',
          resultSeq: null,
          createdAt: NOW,
          updatedAt: NOW,
        });
      }),
      'DUPLICATE_CONFLICT',
    );
  });

  it('锚点按发布状态条件更新', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putAnchor({
        scope: SCOPE,
        createCallId: 'call-1',
        surfaceId: 'sf_1',
        createToolName: 'ui_present',
        publication: 'pending',
        requestDigest: 'digest-a',
        resultSeq: null,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    const published = {
      scope: SCOPE,
      createCallId: 'call-1',
      surfaceId: 'sf_1',
      createToolName: 'ui_present',
      publication: 'published' as const,
      requestDigest: 'digest-a',
      resultSeq: 42,
      createdAt: NOW,
      updatedAt: NOW + 1,
    };
    await write(store, async (tx) => {
      expect(tx.updateAnchor(SCOPE, 'call-1', 'failed', published)).toBe(false);
      expect(tx.updateAnchor(SCOPE, 'call-1', 'pending', published)).toBe(true);
    });
    expect(await read(store, (tx) => tx.getAnchorByCall(SCOPE, 'call-1'))).toEqual(published);
  });

  it('卡片记录还必须满足创建调用键唯一', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
    });
    await expectCode(
      write(store, async (tx) => {
        tx.putSurface(surface({ surfaceId: 'sf_2' }));
      }),
      'DUPLICATE_CONFLICT',
    );
  });

  it('可枚举全部卡片与指定发布状态的锚点', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface({ surfaceId: 'sf_a', createCallId: 'call-a', createdAt: NOW + 5 }));
      tx.putSurface(surface({ surfaceId: 'sf_b', createCallId: 'call-b', publication: 'pending' }));
      tx.putAnchor({
        scope: SCOPE,
        createCallId: 'call-b',
        surfaceId: 'sf_b',
        createToolName: 'ui_present',
        publication: 'pending',
        requestDigest: 'digest-b',
        resultSeq: null,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    expect((await read(store, (tx) => tx.listSurfaces())).map((item) => item.surfaceId)).toEqual(['sf_b', 'sf_a']);
    expect(await read(store, (tx) => tx.listAnchors('pending'))).toHaveLength(1);
    expect(await read(store, (tx) => tx.listAnchors('published'))).toEqual([]);
  });

  it('agent 投递消息与变更结果快照随记录往返', async () => {
    const store = await open({ file: storeFile() });
    const message = { id: 'm-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] };
    await write(store, async (tx) => {
      tx.putOperation(operation({ delivery: message }));
      tx.putMutation(mutation());
    });
    expect((await read(store, (tx) => tx.getOperation(SCOPE, 'sf_1', 'op_1')))?.delivery).toEqual(message);
    expect(await read(store, (tx) => tx.getMutation(SCOPE, 'sf_1', 'mut_1'))).toEqual(mutation());
  });

  it('卡片可按创建调用键反查，删除后读不到', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
    });
    expect(await read(store, (tx) => tx.getSurfaceByCall(SCOPE, 'call-1'))).toEqual(surface());
    expect(await read(store, (tx) => tx.getSurfaceByCall(SCOPE, 'missing'))).toBeNull();
    await write(store, async (tx) => {
      expect(tx.deleteSurface(SCOPE, 'sf_1')).toBe(true);
      expect(tx.deleteSurface(SCOPE, 'sf_1')).toBe(false);
    });
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_1'))).toBeNull();
  });

  it('操作可按卡片列出，按更新时间升序', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putOperation(operation({ operationId: 'op_b', updatedAt: NOW + 5 }));
      tx.putOperation(operation({ operationId: 'op_a', updatedAt: NOW + 1 }));
      tx.putOperation(operation({ scope: OTHER_SCOPE, operationId: 'op_c' }));
    });
    expect(await read(store, (tx) => tx.listOperations(SCOPE, 'sf_1').map((item) => item.operationId))).toEqual([
      'op_a',
      'op_b',
    ]);
  });

  it('不可规范化的值在写入前被拒绝', async () => {
    const store = await open({ file: storeFile() });
    const record = surface();
    (record.snapshot.data as Record<string, unknown>).bad = () => 1;
    await expectCode(
      write(store, async (tx) => {
        tx.putSurface(record);
      }),
      'INVALID_FIELD',
      'not_jsonable',
    );
  });
});

describe('版本 CAS 与确认消费', () => {
  it('updateSurface 期望版本命中返回 true 并落库', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
    });
    const next = surface({ revision: 2, snapshot: snapshotFor('sf_1', 2), updatedAt: NOW + 1 });
    await write(store, async (tx) => {
      expect(tx.updateSurface(SCOPE, 'sf_1', 1, next)).toBe(true);
    });
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_1'))).toEqual(next);
  });

  it('updateSurface 期望版本不命中返回 false 且数据不变', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
    });
    const next = surface({ revision: 3, snapshot: snapshotFor('sf_1', 3) });
    await write(store, async (tx) => {
      expect(tx.updateSurface(SCOPE, 'sf_1', 2, next)).toBe(false);
      // 其他范围没有这张卡：版本条件命中不到任何行
      expect(tx.updateSurface(OTHER_SCOPE, 'sf_1', 1, surface({ scope: OTHER_SCOPE, revision: 3 }))).toBe(false);
    });
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_1'))).toEqual(surface());
  });

  it('updateSurface 的新记录主键必须与定位一致', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
    });
    await expectCode(
      write(store, async (tx) => {
        tx.updateSurface(SCOPE, 'sf_1', 1, surface({ surfaceId: 'sf_9', revision: 2 }));
      }),
      'INVALID_FIELD',
      'key_mismatch',
    );
  });

  it('updateOperation 按 status_version 条件更新', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putOperation(operation());
    });
    const succeeded = operation({ status: 'succeeded', statusVersion: 2, updatedAt: NOW + 1 });
    await write(store, async (tx) => {
      expect(tx.updateOperation(SCOPE, 'sf_1', 'op_1', 1, succeeded)).toBe(true);
      expect(tx.updateOperation(SCOPE, 'sf_1', 'op_1', 1, operation({ status: 'failed', statusVersion: 3 }))).toBe(false);
    });
    expect(await read(store, (tx) => tx.getOperation(SCOPE, 'sf_1', 'op_1'))).toEqual(succeeded);
  });

  it('updateOperation 的新记录主键必须与定位一致', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putOperation(operation());
    });
    await expectCode(
      write(store, async (tx) => {
        tx.updateOperation(SCOPE, 'sf_1', 'op_1', 1, operation({ operationId: 'op_x', statusVersion: 2 }));
      }),
      'INVALID_FIELD',
      'key_mismatch',
    );
  });

  it('consumePrepare 第一次 true、第二次 false', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putPrepare(prepare({ confirmationRef: 'confirm_1' }));
    });
    await write(store, async (tx) => {
      expect(tx.consumePrepare(SCOPE, 'sf_1', 'prep_1')).toBe(true);
      expect(tx.consumePrepare(SCOPE, 'sf_1', 'prep_1')).toBe(false);
      expect(tx.consumePrepare(SCOPE, 'sf_1', 'missing')).toBe(false);
    });
    expect((await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1')))?.consumed).toBe(true);
  });

  it('supersedePrepares 让同卡片同动作的其他准备失效', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putPrepare(prepare({ prepareId: 'prep_1' }));
      tx.putPrepare(prepare({ prepareId: 'prep_2', actionId: 'other' }));
    });
    await write(store, async (tx) => {
      expect(tx.supersedePrepares(SCOPE, 'sf_1', 'analyze', 'prep_9')).toBe(1);
      expect(tx.supersedePrepares(SCOPE, 'sf_1', 'analyze', 'prep_9')).toBe(0);
    });
    expect((await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1')))?.superseded).toBe(true);
    expect((await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_2')))?.superseded).toBe(false);
  });

  it('被新准备取代的旧确认不能再入账：新确认仍可用且重放不变', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putPrepare(prepare({ prepareId: 'prep_1', confirmationRef: 'confirm_1' }));
    });
    // 第一次准备已返回并通过门禁
    const first = await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1'));
    expect(first).toMatchObject({ prepareId: 'prep_1', consumed: false, superseded: false });
    // 第二次准备使旧确认失效
    await write(store, async (tx) => {
      tx.putPrepare(prepare({ prepareId: 'prep_2', confirmationRef: 'confirm_2' }));
      expect(tx.supersedePrepares(SCOPE, 'sf_1', 'analyze', 'prep_2')).toBe(1);
    });
    // 拿第一次已通过门禁的快照提交：受理事务按实际写入处的失效语义整笔回滚
    await expectCode(
      write(store, async (tx) => {
        if (!tx.consumePrepare(SCOPE, 'sf_1', first?.prepareId ?? 'prep_1')) {
          throw new HostStoreError('CONFIRMATION_STALE', '确认已被取代，请重新确认', 'confirmation_stale');
        }
        tx.putOperation(operation());
        tx.enqueueOutbox(task());
      }),
      'CONFIRMATION_STALE',
      'confirmation_stale',
    );
    expect(await read(store, (tx) => tx.getOperation(SCOPE, 'sf_1', 'op_1'))).toBeNull();
    expect(await read(store, (tx) => tx.getOutboxTask(task()))).toBeNull();
    // 旧记录既未消费也未入账
    expect(await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1'))).toMatchObject({
      consumed: false,
      superseded: true,
    });
    // 新确认可用；重放不变：已消费的确认不能再消费
    await write(store, async (tx) => {
      expect(tx.consumePrepare(SCOPE, 'sf_1', 'prep_2')).toBe(true);
      expect(tx.consumePrepare(SCOPE, 'sf_1', 'prep_2')).toBe(false);
      expect(tx.consumePrepare(SCOPE, 'sf_1', 'prep_1')).toBe(false);
    });
  });
});

describe('主键冲突', () => {
  it('putSurface、putPrepare、putOperation、putMutation、putValidation 重复写入被拒', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
      tx.putPrepare(prepare());
      tx.putOperation(operation());
      tx.putMutation(mutation());
      tx.putValidation(validation());
    });
    await expectCode(write(store, async (tx) => { tx.putSurface(surface()); }), 'DUPLICATE_CONFLICT');
    await expectCode(write(store, async (tx) => { tx.putPrepare(prepare()); }), 'DUPLICATE_CONFLICT');
    await expectCode(write(store, async (tx) => { tx.putOperation(operation()); }), 'DUPLICATE_CONFLICT');
    await expectCode(write(store, async (tx) => { tx.putMutation(mutation()); }), 'DUPLICATE_CONFLICT');
    await expectCode(write(store, async (tx) => { tx.putValidation(validation()); }), 'DUPLICATE_CONFLICT');
  });

  it('同一事务里冲突时整笔事务回滚', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
    });
    await expectCode(
      write(store, async (tx) => {
        tx.putSurface(surface({ surfaceId: 'sf_new' }));
        tx.putSurface(surface());
      }),
      'DUPLICATE_CONFLICT',
    );
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_new'))).toBeNull();
  });
});

describe('outbox', () => {
  it('重复入队幂等，不报错也不覆盖已有领取信息', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.enqueueOutbox(task());
    });
    const claimed = await store.claimOutbox(10, NOW);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ attempt: 1, claimEpoch: 1, claimUntil: NOW + LEASE });
    await write(store, async (tx) => {
      tx.enqueueOutbox(task({ payload: { frozen: false }, createdAt: NOW + 5 }));
    });
    // 租约内不会再被领取，已入队任务的领取信息与载荷保持原样
    expect(await store.claimOutbox(10, NOW)).toHaveLength(0);
    expect(await read(store, (tx) => tx.getOutboxTask(task()))).toMatchObject({
      attempt: 1,
      claimEpoch: 1,
      claimUntil: NOW + LEASE,
      payload: { frozen: true },
      createdAt: NOW,
      completedAt: null,
    });
    expect(await read(store, (tx) => tx.getOutboxTask(task({ kind: 'reconcile' })))).toBeNull();
  });

  it('不同 kind 的任务互不影响', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.enqueueOutbox(task());
      tx.enqueueOutbox(task({ kind: 'reconcile' }));
    });
    const claimed = await store.claimOutbox(10, NOW);
    expect(claimed.map((item) => item.kind).sort()).toEqual(['execute', 'reconcile']);
  });

  it('claimOutbox 排他：租约内不会再次领取，过期后可再领且 attempt 与 claim_epoch 递增', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.enqueueOutbox(task());
    });
    const first = await store.claimOutbox(10, NOW);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ attempt: 1, claimEpoch: 1, claimUntil: NOW + LEASE, payload: { frozen: true } });
    expect(await store.claimOutbox(10, NOW + 1)).toHaveLength(0);
    expect(await store.claimOutbox(10, NOW + LEASE - 1)).toHaveLength(0);
    const second = await store.claimOutbox(10, NOW + LEASE);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ attempt: 2, claimEpoch: 2, claimUntil: NOW + 2 * LEASE });
  });

  it('claimOutbox 按创建时间升序并受 limit 限制', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.enqueueOutbox(task({ operationId: 'op_c', createdAt: NOW + 20 }));
      tx.enqueueOutbox(task({ operationId: 'op_a', createdAt: NOW }));
      tx.enqueueOutbox(task({ operationId: 'op_b', createdAt: NOW + 10 }));
    });
    const claimed = await store.claimOutbox(2, NOW);
    expect(claimed.map((item) => item.operationId)).toEqual(['op_a', 'op_b']);
    expect((await store.claimOutbox(2, NOW)).map((item) => item.operationId)).toEqual(['op_c']);
    expect(await store.claimOutbox(2, NOW)).toEqual([]);
  });

  it('completeOutbox 幂等，完成后不再领取；不存在的任务静默成功', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.enqueueOutbox(task());
    });
    await store.claimOutbox(10, NOW);
    await store.completeOutbox(task(), NOW + 1);
    await store.completeOutbox(task(), NOW + 2);
    await store.completeOutbox(task({ operationId: 'missing' }), NOW + 2);
    expect(await store.claimOutbox(10, NOW + 10 * LEASE)).toEqual([]);
    expect((await read(store, (tx) => tx.getOutboxTask(task())))?.completedAt).toBe(NOW + 1);
    // 事务内也能完成任务：与写操作终态同事务
    await write(store, async (tx) => {
      tx.completeOutbox(task({ operationId: 'inner' }), NOW + 3);
    });
    expect(await read(store, (tx) => tx.getOutboxTask(task({ operationId: 'inner' })))).toBeNull();
  });
});

describe('listRecoverable', () => {
  async function seed(store: OperationStore): Promise<void> {
    await write(store, async (tx) => {
      // 命中 1：状态 unknown
      tx.putOperation(operation({ operationId: 'op_unknown', status: 'unknown' }));
      tx.enqueueOutbox(task({ operationId: 'op_unknown', completedAt: NOW - 100 }));
      // 命中 2：pending 且从未领取
      tx.putOperation(operation({ operationId: 'op_unclaimed', status: 'pending' }));
      tx.enqueueOutbox(task({ operationId: 'op_unclaimed' }));
      // 命中 3：pending 且领取已过期
      tx.putOperation(operation({ operationId: 'op_expired', status: 'pending' }));
      tx.enqueueOutbox(task({ operationId: 'op_expired', claimEpoch: 1, attempt: 1, claimUntil: NOW - 10 }));
      // 命中 4：pending 且没有 outbox 行
      tx.putOperation(operation({ operationId: 'op_nooutbox', status: 'pending' }));
      // 不命中 1：pending 且租约内
      tx.putOperation(operation({ operationId: 'op_leased', status: 'pending' }));
      tx.enqueueOutbox(task({ operationId: 'op_leased', claimEpoch: 2, attempt: 2, claimUntil: NOW + 10 * LEASE }));
      // 不命中 2：已终态
      tx.putOperation(operation({ operationId: 'op_succeeded', status: 'succeeded' }));
      tx.putOperation(operation({ operationId: 'op_failed', status: 'failed' }));
      tx.putOperation(operation({ operationId: 'op_partial', status: 'partial' }));
    });
  }

  it('返回四类命中的操作，不含租约内与终态的操作', async () => {
    const store = await open({ file: storeFile() });
    await seed(store);
    const recoverable: RecoverableOperation[] = store.listRecoverable(NOW);
    expect(recoverable.map((item) => item.operationId).sort()).toEqual([
      'op_expired',
      'op_nooutbox',
      'op_unclaimed',
      'op_unknown',
    ]);
    expect(recoverable).toHaveLength(4);
    expect(recoverable.find((item) => item.operationId === 'op_expired')).toEqual({
      scope: SCOPE,
      surfaceId: 'sf_1',
      operationId: 'op_expired',
    });
  });

  it('租约到期后，租约内的操作变为可恢复', async () => {
    const store = await open({ file: storeFile() });
    await seed(store);
    const later = store.listRecoverable(NOW + 10 * LEASE).map((item) => item.operationId);
    expect(later).toContain('op_leased');
    expect(later).not.toContain('op_succeeded');
  });

  it('扫描覆盖整个 profile：其他范围的可恢复操作带着自己的范围返回', async () => {
    const store = await open({ file: storeFile() });
    await seed(store);
    await write(store, async (tx) => {
      tx.putOperation(operation({ scope: OTHER_SCOPE, operationId: 'op_theirs', status: 'unknown' }));
    });
    expect(store.listRecoverable(NOW).find((item) => item.operationId === 'op_theirs')).toEqual({
      scope: OTHER_SCOPE,
      surfaceId: 'sf_1',
      operationId: 'op_theirs',
    });
  });
});

describe('事务', () => {
  it('事务体中途抛错时回滚，之前写入的记录都不存在', async () => {
    const store = await open({ file: storeFile() });
    await expect(
      store.transaction(async (tx) => {
        tx.putSurface(surface({ surfaceId: 'sf_a' }));
        tx.putOperation(operation({ operationId: 'op_a' }));
        await Promise.resolve();
        tx.putPrepare(prepare({ prepareId: 'prep_a' }));
        throw new Error('中途失败');
      }),
    ).rejects.toThrow('中途失败');
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_a'))).toBeNull();
    expect(await read(store, (tx) => tx.getOperation(SCOPE, 'sf_1', 'op_a'))).toBeNull();
    expect(await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_a'))).toBeNull();
    // 回滚后存储仍可用
    await write(store, async (tx) => {
      tx.putSurface(surface({ surfaceId: 'sf_b' }));
    });
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_b'))).not.toBeNull();
  });

  it('存储错误抛出时同样回滚并把错误原样抛出', async () => {
    const store = await open({ file: storeFile() });
    await write(store, async (tx) => {
      tx.putSurface(surface());
    });
    await expect(
      store.transaction(async (tx) => {
        tx.putSurface(surface({ surfaceId: 'sf_a' }));
        tx.putSurface(surface());
      }),
    ).rejects.toBeInstanceOf(HostStoreError);
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_a'))).toBeNull();
  });

  it('事务返回事务体的结果，事务内能读到本事务的写入', async () => {
    const store = await open({ file: storeFile() });
    const result = await store.transaction(async (tx) => {
      tx.putSurface(surface());
      return tx.getSurface(SCOPE, 'sf_1')?.revision ?? null;
    });
    expect(result).toBe(1);
  });

  it('嵌套事务被拒绝', async () => {
    const store = await open({ file: storeFile() });
    await expect(
      store.transaction(async () => {
        await store.transaction(async () => undefined);
      }),
    ).rejects.toMatchObject({ code: 'INVALID_FIELD', detail: 'nested_transaction' });
  });

  it('事务里调用非事务方法被拒绝', async () => {
    const store = await open({ file: storeFile() });
    const inside = async (call: () => unknown): Promise<unknown> =>
      store.transaction(async () => {
        await call();
      });
    await expect(inside(() => store.claimOutbox(1, NOW))).rejects.toMatchObject({
      code: 'INVALID_FIELD',
      detail: 'non_transactional_call',
    });
    await expect(inside(() => store.completeOutbox(task(), NOW))).rejects.toMatchObject({
      code: 'INVALID_FIELD',
      detail: 'non_transactional_call',
    });
    await expect(inside(() => store.listRecoverable(NOW))).rejects.toMatchObject({
      code: 'INVALID_FIELD',
      detail: 'non_transactional_call',
    });
    await expect(inside(() => store.getSurface(SCOPE, 'sf_1'))).rejects.toMatchObject({
      code: 'INVALID_FIELD',
      detail: 'non_transactional_call',
    });
    await expect(inside(() => store.close())).rejects.toMatchObject({
      code: 'INVALID_FIELD',
      detail: 'non_transactional_call',
    });
  });

  it('并发的事务串行执行，后者看到前者的写入', async () => {
    const store = await open({ file: storeFile() });
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const first = store.transaction(async (tx) => {
      firstStarted.resolve();
      await releaseFirst.promise;
      tx.putSurface(surface());
    });
    const second = store.transaction(async (tx) => {
      const secondSawFirst = tx.getSurface(SCOPE, 'sf_1') !== null;
      tx.putSurface(surface({ surfaceId: 'sf_2', createCallId: 'call-2' }));
      return secondSawFirst;
    });
    // 两个事务都已入队，先让第一个停在写入之前，再放行
    await firstStarted.promise;
    releaseFirst.resolve();
    await first;
    expect(await second).toBe(true);
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_2'))).not.toBeNull();
  });

  it('排队中的事务在存储关闭后以 store_closed 失败，不会写入库', async () => {
    const store = await open({ file: storeFile() });
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const first = store.transaction(async (tx) => {
      firstStarted.resolve();
      await releaseFirst.promise;
      tx.putSurface(surface());
    });
    const second = store.transaction(async (tx) => {
      tx.putSurface(surface({ surfaceId: 'sf_2' }));
    });
    await firstStarted.promise;
    const closing = store.close();
    releaseFirst.resolve();
    await first;
    await expectCode(second, 'HOST_UNAVAILABLE', 'store_closed');
    await closing;
  });

  it('事务里派生、事务结束后才运行的异步分支可以开新事务', async () => {
    const store = await open({ file: storeFile() });
    const afterCommit = Promise.withResolvers<void>();
    let branch: Promise<unknown> | undefined;
    await store.transaction(async () => {
      branch = afterCommit.promise.then(() => store.transaction(async () => undefined));
    });
    afterCommit.resolve();
    await expect(branch).resolves.toBeUndefined();
  });
});

describe('配 @iui/core 的最小链路', () => {
  const analyzeBinding: ActionBinding = {
    actionId: 'analyze',
    kind: 'agent',
    providerId: '',
    operation: '',
    readPaths: ['/period'],
    sideEffect: 'none',
    terminal: false,
    prepare: 'none',
    idempotent: false,
    reconcilable: false,
    bindingVersion: 'analyze-b1',
  };
  const analyzeDescriptor: ActionDescriptor = {
    id: 'analyze',
    kind: 'agent',
    read: ['/period'],
    prepare: 'none',
    executable: true,
    terminal: false,
  };

  function statusOf(result: Result<OperationStatus>): OperationStatus {
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }

  function validationFor(revision: number): ValidationState {
    return {
      dataRevision: revision,
      templateFingerprint: 'tfp-1',
      sourceVersion: 'src-1',
      ruleVersion: 'rule-1',
      expiresAt: new Date(NOW + 10 * 60_000).toISOString(),
      issues: [],
    };
  }

  it('建卡 → 保存 → 准备 → 受理 → 执行成功，操作与卡片状态正确落库', async () => {
    const registry = createProviderRegistry();
    registry.register(analyzeBinding);
    const store = await open({ file: storeFile() });

    // 建卡（版本 1）
    await write(store, async (tx) => {
      tx.putSurface(surface());
      tx.putValidation(validation({ dataRevision: 1 }));
    });

    // 保存：用户把 /period 改成 30d，版本 1 → 2
    const mutationRequest: Mutation = {
      baseRevision: 1,
      mutationId: 'mut_save',
      changes: [{ op: 'set', path: '/period', value: '30d' }],
    };
    const saved = surface({
      revision: 2,
      snapshot: snapshotFor('sf_1', 2),
      protectedPaths: ['/period'],
      updatedAt: NOW + 1,
    });
    saved.snapshot.data = { period: '30d' };
    saved.snapshot.validation = validationFor(2);
    await write(store, async (tx) => {
      expect(tx.updateSurface(SCOPE, 'sf_1', 1, saved)).toBe(true);
      tx.putValidation(validation({ dataRevision: 2 }));
      tx.putMutation(
        mutation({ baseRevision: 1, resultRevision: 2, requestDigest: sha256Hex(canonicalize(mutationRequest)) }),
      );
    });

    // 准备：宿主用 prepareOperation 的结果生成准备记录
    const prepared = prepareOperation({
      scope: SCOPE,
      snapshot: saved.snapshot,
      binding: analyzeBinding,
      descriptor: analyzeDescriptor,
      input: {},
      validation: saved.snapshot.validation,
      now: NOW,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(prepared.error.message);
    await write(store, async (tx) => {
      tx.supersedePrepares(SCOPE, 'sf_1', 'analyze', 'prep_1');
      tx.putPrepare(prepareRecordFrom(prepared.value, { prepareId: 'prep_1', frozenInput: {}, issues: [], warnings: [], createdAt: NOW }));
    });

    // 受理：门禁 → 事务内消费确认并写操作账
    const intent = buildDispatchIntent('execute', saved.snapshot, 'analyze', {}, { operationId: 'op_1' });
    expect(intent.ok).toBe(true);
    if (!intent.ok) throw new Error(intent.error.message);
    const stored = await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1'));
    if (stored === null) throw new Error('准备记录应当存在');
    const approval = validateExecute({
      scope: SCOPE,
      snapshot: saved.snapshot,
      binding: analyzeBinding,
      descriptor: analyzeDescriptor,
      prepared: toConfirmationRecord(stored),
      request: intent.value,
      validation: saved.snapshot.validation,
      now: NOW,
    });
    expect(approval.ok).toBe(true);
    if (!approval.ok) throw new Error(approval.error.message);
    await write(store, async (tx) => {
      expect(tx.consumePrepare(SCOPE, 'sf_1', 'prep_1')).toBe(true);
      tx.putOperation(
        operation({
          baseRevision: saved.revision,
          requestDigest: VERSIONED_DIGEST,
          params: approval.value.params as Record<string, unknown>,
          paramsDigest: prepared.value.paramsDigest,
          status: statusOf(nextOperationStatus('none', 'accept')),
          statusVersion: 1,
        }),
      );
      tx.enqueueOutbox(task());
    });

    // 执行成功：事务外领取，事务内写终态并完成任务
    const [claimed] = await store.claimOutbox(1, NOW);
    expect(claimed?.operationId).toBe('op_1');
    await write(store, async (tx) => {
      const pending = tx.getOperation(SCOPE, 'sf_1', 'op_1');
      if (pending === null) throw new Error('操作应当存在');
      expect(pending.status).toBe('pending');
      expect(pending.params).toEqual({
        fields: { '/period': '30d' },
        input: {},
        bindingVersion: 'analyze-b1',
        sourceVersion: 'src-1',
      });
      expect(
        tx.updateOperation(
          SCOPE,
          'sf_1',
          'op_1',
          1,
          operation({
            baseRevision: 2,
            requestDigest: VERSIONED_DIGEST,
            params: approval.value.params as Record<string, unknown>,
            status: statusOf(nextOperationStatus('pending', 'succeeded')),
            statusVersion: 2,
            receipt: { delivered: true },
            updatedAt: NOW + 2,
          }),
        ),
      ).toBe(true);
      // 非终结的 agent 动作：卡片保持 open，版本不变
      expect(nextSurfaceStatus('open', 'save')).toEqual({ ok: true, value: 'open' });
      expect(tx.getSurface(SCOPE, 'sf_1')?.revision).toBe(2);
    });
    await store.completeOutbox(task(), NOW + 2);

    expect(await read(store, (tx) => tx.getOperation(SCOPE, 'sf_1', 'op_1'))).toMatchObject({
      status: 'succeeded',
      statusVersion: 2,
      receipt: { delivered: true },
    });
    expect(await read(store, (tx) => tx.getSurface(SCOPE, 'sf_1'))).toMatchObject({ revision: 2, status: 'open' });
    expect((await read(store, (tx) => tx.getPrepare(SCOPE, 'sf_1', 'prep_1')))?.consumed).toBe(true);
    expect(store.listRecoverable(NOW + 10 * LEASE)).toEqual([]);
  });
});

describe('SurfaceService 受理：冻结与带版本摘要（P3a）', () => {
  const SESSION = 'session-1';
  const AGENT_SCOPE = scopeOf(SESSION);
  const MAX_BYTES = 65_536;
  // 仓库内的权威向量文件；只读取用例名与带版本存储值
  const vector = JSON.parse(
    readFileSync(new URL('../../../conformance/vectors/agent-action-digest.json', import.meta.url), 'utf8'),
  ) as { cases: Array<{ name: string; digest?: string }> };
  const vectorCases = vector.cases;

  let store: HostStore;
  let service: SurfaceService;
  let events: HostEvent[];
  let cardSeq = 0;

  beforeEach(async () => {
    store = await open({ file: storeFile() });
    events = [];
    service = serviceWith();
  });

  function serviceWith(options: { providers?: ProviderHost; limits?: Partial<Limits> } = {}): SurfaceService {
    return new SurfaceService({
      store,
      providers: options.providers ?? createProviderHost(),
      now: () => NOW,
      notify: (notice) => events.push(notice.event),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    });
  }

  interface CardOptions {
    data?: Record<string, unknown>;
    read?: string[];
    prepare?: 'none' | 'required';
    executable?: boolean;
    title?: string;
    revision?: number;
    issues?: Issue[];
    action?: ActionDescriptor;
    view?: View;
    surfaceId?: string;
  }

  /** 直接落一张已发布的卡片（范围取自 scopeOf）与当前版本的有效预检；不经建卡流程。 */
  async function publishCard(options: CardOptions = {}): Promise<string> {
    const surfaceId = options.surfaceId ?? `sf_${(cardSeq += 1)}`;
    const revision = options.revision ?? 1;
    const action: ActionDescriptor = options.action ?? {
      id: 'analyze',
      kind: 'agent',
      read: options.read ?? ['/period'],
      prepare: options.prepare ?? 'required',
      executable: options.executable ?? true,
      terminal: false,
    };
    const data = options.data ?? { period: '7d' };
    const snapshot: SurfaceSnapshot = {
      protocol: 'iui/1.0',
      catalog: 'base/1',
      surfaceId,
      revision,
      status: 'open',
      title: options.title ?? '选择对比范围',
      summary: '选择时间范围后继续分析。',
      view: options.view ?? {
        modes: ['inline', 'fullscreen'],
        root: 'main',
        components: [{ id: 'go', type: 'Button', label: '继续分析', actionId: action.id }],
        actions: [{ id: action.id, kind: action.kind, ...(action.read === undefined ? {} : { read: [...action.read] }) }],
      },
      data: structuredClone(data),
      actions: [action],
      origin: { templateFingerprint: 'tfp-1', sourceVersion: 'src-1' },
    };
    await write(store, async (tx) => {
      tx.putSurface(
        surface({
          scope: AGENT_SCOPE,
          surfaceId,
          // 每张卡的创建调用号唯一：存储按创建调用号唯一
          createCallId: `call-${surfaceId}`,
          revision,
          snapshot,
          initialData: structuredClone(data),
          expiresAt: NOW + 30 * 24 * 3600_000,
        }),
      );
      tx.putValidation(validation({ scope: AGENT_SCOPE, surfaceId, dataRevision: revision, issues: options.issues ?? [] }));
    });
    return surfaceId;
  }

  async function currentRevision(surfaceId: string): Promise<number> {
    const record = await store.getSurface(AGENT_SCOPE, surfaceId);
    if (record === null) throw new Error(`卡片应当存在：${surfaceId}`);
    return record.revision;
  }

  function prepare(surfaceId: string, actionId = 'analyze', input: Record<string, unknown> = {}): Promise<Confirmation> {
    return currentRevision(surfaceId).then((baseRevision) => service.prepare(SESSION, surfaceId, { actionId, baseRevision, input }));
  }

  const operationOf = (surfaceId: string, operationId: string): Promise<OperationRecord | null> =>
    read(store, (tx) => tx.getOperation(AGENT_SCOPE, surfaceId, operationId));
  const outboxOf = (surfaceId: string, operationId: string) =>
    read(store, (tx) => tx.getOutboxTask({ kind: 'execute', scope: AGENT_SCOPE, surfaceId, operationId }));
  const prepareByRef = (surfaceId: string, confirmationRef: string) =>
    read(store, (tx) => tx.getPrepareByConfirmation(AGENT_SCOPE, surfaceId, confirmationRef));

  /** 断言 promise 以指定逻辑码的 HostError 失败，并返回它供进一步核对。 */
  async function expectHost(promise: Promise<unknown>, code: string, check?: (error: HostError) => void): Promise<HostError> {
    let caught: unknown = null;
    await promise.then(
      () => undefined,
      (error: unknown) => {
        caught = error;
      },
    );
    if (!(caught instanceof HostError)) throw new Error(`应当抛 HostError(${code})，实际：${String(caught)}`);
    expect(caught.code).toBe(code);
    check?.(caught);
    return caught;
  }

  /** 零 operation/outbox/事件副作用。 */
  async function expectNoMutation(surfaceId: string): Promise<void> {
    expect(await read(store, (tx) => tx.listOperations(AGENT_SCOPE, surfaceId))).toEqual([]);
    expect(events).toEqual([]);
  }

  /** 新版摘要的独立复算：固定键材料经构建后的 @iui/core requestDigest 取十六进制，再转 32 字节 Base64URL。 */
  function versioned(command: ActionCommand): string {
    const material: DispatchIntent = {
      phase: 'execute',
      actionId: command.actionId,
      baseRevision: command.baseRevision,
      operationId: command.operationId,
      input: command.input,
    };
    if (command.confirmationRef !== undefined) material.confirmationRef = command.confirmationRef;
    if (command.acknowledgedWarningIds !== undefined) material.acknowledgedWarningIds = command.acknowledgedWarningIds;
    return `jcs-v1:${Buffer.from(requestDigest(material), 'hex').toString('base64url')}`;
  }

  /** 旧算法的独立复算：不加 phase、可选项缺省省略、警告排序；即 card-material.ts::digestOf 的字节。 */
  function legacy(command: ActionCommand): string {
    return sha256Hex(
      canonicalize({
        operationId: command.operationId,
        actionId: command.actionId,
        baseRevision: command.baseRevision,
        input: command.input,
        ...(command.confirmationRef === undefined ? {} : { confirmationRef: command.confirmationRef }),
        ...(command.acknowledgedWarningIds === undefined
          ? {}
          : { acknowledgedWarningIds: [...command.acknowledgedWarningIds].sort() }),
      }),
    );
  }

  /** 模型侧动作文本的独立复算：固定前缀、一个 LF 与五键对象的规范 JSON（@iui/protocol 的 canonicalize）。 */
  function actionText(input: Record<string, unknown>): string {
    return `IUI_AGENT_ACTION/1\n${canonicalize(input)}`;
  }

  function vectorDigest(fragment: string): string {
    const found = vectorCases.find((entry) => entry.name.includes(fragment) && entry.digest !== undefined)?.digest;
    if (found === undefined) throw new Error(`向量里没有：${fragment}`);
    return found;
  }

  /** 卡片预检里的两条警告；准备记录要求确认它们的 ID。 */
  const WARNINGS = [issue('warning', '第一条'), issue('warning', '第二条')];
  /** 两条警告的 ID，升序（即 requiredWarningIds 的顺序）。 */
  function sortedWarningIds(): [string, string] {
    const [first, second] = WARNINGS.map(warningId).sort();
    if (first === undefined || second === undefined) throw new Error('应当有两条警告');
    return [first, second];
  }

  function deliveredText(operation: OperationRecord | null): string {
    // 操作账里由 deliveryFor 冻结的投递消息；没有独立校验器，下面按块类型再核对一次
    const message = operation?.delivery?.message as DeliveryMessage | undefined;
    const block = message?.content[0];
    if (block?.type !== 'text') throw new Error('操作应当冻结单文本投递消息');
    return block.text;
  }

  it('isVersionedAgentDigest：合法 50 字符通过；无前缀、未知前缀、非法字符、长度不符、非法尾部比特、截断与损坏一律 false', () => {
    const valid = vectorDigest('真实受理形状');
    expect(valid).toHaveLength(50);
    expect(isVersionedAgentDigest(valid)).toBe(true);
    // 权威向量里全部带版本的存储值都通过
    for (const entry of vectorCases) {
      if (entry.digest !== undefined) expect(isVersionedAgentDigest(entry.digest)).toBe(true);
    }
    const body = valid.slice('jcs-v1:'.length);
    const last = body.charCodeAt(42);
    const illegalTail = String.fromCharCode(last + 1);
    const rejected = [
      '',
      'jcs-v1:',
      body,
      sha256Hex('legacy'),
      // 截断
      'jcs-v1:' + body.slice(0, 42),
      'jcs-v1:' + body.slice(0, 20),
      // 未知前缀
      'jcs-v2:' + body,
      'JCS-V1:' + body,
      'jcs-v1' + body,
      'jcs-v1:' + body + '=',
      // 非法字符
      'jcs-v1:' + body.slice(0, 42) + '+',
      'jcs-v1:' + body.slice(0, 42) + '/',
      'jcs-v1:' + body.slice(0, 42) + ' ',
      'jcs-v1:' + body + '\n',
      // 长度不符：44 字符（33 字节）与 22 字符（16 字节）
      'jcs-v1:' + body + 'A',
      'jcs-v1:' + Buffer.alloc(33).toString('base64url'),
      'jcs-v1:' + Buffer.alloc(16).toString('base64url'),
      // 非法尾部比特：解码仍得 32 字节，但重编码与原文不同
      'jcs-v1:' + body.slice(0, 42) + illegalTail,
      'jcs-v1:' + body.slice(0, 42) + 'B',
      // 整体损坏
      'jcs-v1:***************************************************',
      `jcs-v1:${body.slice(0, 10)}+/${body.slice(13)}`,
    ];
    for (const text of rejected) expect(isVersionedAgentDigest(text), text).toBe(false);
  });

  it('新 agent 操作写入 jcs-v1: 摘要，与权威向量逐字一致；缺省与显式 [] 可区分', async () => {
    const descriptor: ActionDescriptor = {
      id: 'confirm_registration',
      kind: 'agent',
      read: [],
      prepare: 'required',
      executable: true,
      terminal: false,
    };
    const confirmationRef = 'confirm_0123456789abcdef01234567';
    /** 向量用固定确认引用：按宿主方式经 prepareOperation 注入并落准备记录。 */
    const cardWithRef = async (): Promise<string> => {
      const surfaceId = await publishCard({ revision: 8, action: descriptor, data: {} });
      const record = await store.getSurface(AGENT_SCOPE, surfaceId);
      if (record === null) throw new Error('卡片应当存在');
      const snapshot = await service.snapshotOf(record);
      const binding = service.bindingOf(descriptor);
      if (binding === null) throw new Error('agent 动作应当有绑定');
      const prepared = prepareOperation({
        scope: AGENT_SCOPE,
        snapshot,
        binding,
        descriptor,
        input: {},
        validation: snapshot.validation,
        now: NOW,
        confirmationRef,
      });
      if (!prepared.ok) throw new Error(prepared.error.message);
      await write(store, async (tx) => {
        tx.putPrepare(
          prepareRecordFrom(prepared.value, {
            prepareId: `prep_${surfaceId}`,
            frozenInput: {},
            issues: [],
            warnings: [],
            createdAt: NOW,
          }),
        );
      });
      return surfaceId;
    };
    const base = { operationId: 'op_0123456789abcdef01234567', actionId: 'confirm_registration', baseRevision: 8, input: {}, confirmationRef };

    const omitted = await cardWithRef();
    const first = await service.accept(SESSION, omitted, base);
    const firstRecord = await operationOf(omitted, base.operationId);
    expect(firstRecord?.requestDigest).toBe(vectorDigest('缺省：acknowledgedWarningIds 缺省时键不出现'));
    expect(firstRecord?.requestDigest).toBe('jcs-v1:vVdSVS_hUoLJHt2zOsMc69BU9hP9x_pBTevJ7395Q_8');
    expect(isVersionedAgentDigest(firstRecord?.requestDigest ?? '')).toBe(true);
    expect(firstRecord).toMatchObject({ kind: 'agent', baseRevision: 8, acknowledgedWarningIds: [] });
    expect(deliveredText(firstRecord)).toBe(
      actionText({
        actionId: 'confirm_registration',
        baseRevision: 8,
        operationId: 'op_0123456789abcdef01234567',
        projection: {},
        surfaceId: omitted,
      }),
    );
    expect(deliveredText(firstRecord)).toBe(
      `IUI_AGENT_ACTION/1\n{"actionId":"confirm_registration","baseRevision":8,"operationId":"op_0123456789abcdef01234567","projection":{},"surfaceId":"${omitted}"}`,
    );

    const explicit = await cardWithRef();
    await service.accept(SESSION, explicit, { ...base, acknowledgedWarningIds: [] });
    const explicitRecord = await operationOf(explicit, base.operationId);
    expect(explicitRecord?.requestDigest).toBe(vectorDigest('显式空数组：acknowledgedWarningIds 为 [] 与缺省不同'));
    expect(explicitRecord?.requestDigest).toBe('jcs-v1:pBUyAt2Ma-jVyvZqHkB_55A5quAsG1h3yo3TedUsC5E');
    expect(explicitRecord?.requestDigest).not.toBe(firstRecord?.requestDigest);
    expect(explicitRecord?.acknowledgedWarningIds).toEqual([]);
    expect(first.status).toBe('pending');
  });

  it('模型侧动作文本严格五键且与设计示例逐字一致：不含 input、确认凭据、警告或任何额外说明', async () => {
    // 设计 Revision H §7.1 第三层的合成示例：卡片 ID、动作、版本、操作号与投影都按示例构造
    const surfaceId = 'sf_0123456789abcdef01234567';
    const confirmationRef = 'confirm_0123456789abcdef01234567';
    const descriptor: ActionDescriptor = {
      id: 'confirm_registration',
      kind: 'agent',
      read: ['/draft/childName', '/draft/class'],
      prepare: 'required',
      executable: true,
      terminal: false,
    };
    await publishCard({
      surfaceId,
      revision: 8,
      action: descriptor,
      data: { draft: { childName: '示例儿童', class: '中班', secret: '不得外发' } },
    });
    const record = await store.getSurface(AGENT_SCOPE, surfaceId);
    if (record === null) throw new Error('卡片应当存在');
    const snapshot = await service.snapshotOf(record);
    const binding = service.bindingOf(descriptor);
    if (binding === null) throw new Error('agent 动作应当有绑定');
    const prepared = prepareOperation({
      scope: AGENT_SCOPE,
      snapshot,
      binding,
      descriptor,
      input: {},
      validation: snapshot.validation,
      now: NOW,
      confirmationRef,
    });
    if (!prepared.ok) throw new Error(prepared.error.message);
    await write(store, async (tx) => {
      tx.putPrepare(
        prepareRecordFrom(prepared.value, {
          prepareId: 'prep_design',
          frozenInput: {},
          issues: [],
          warnings: [],
          createdAt: NOW,
        }),
      );
    });
    const command: ActionCommand = {
      operationId: 'op_0123456789abcdef01234567',
      actionId: 'confirm_registration',
      baseRevision: 8,
      input: {},
      confirmationRef,
    };
    await service.accept(SESSION, surfaceId, command);
    const text = deliveredText(await operationOf(surfaceId, command.operationId));
    expect(text).toBe(
      'IUI_AGENT_ACTION/1\n' +
        '{"actionId":"confirm_registration","baseRevision":8,"operationId":"op_0123456789abcdef01234567",' +
        '"projection":{"/draft/childName":"示例儿童","/draft/class":"中班"},"surfaceId":"sf_0123456789abcdef01234567"}',
    );
    // 严格五键、键序按 JCS、只含读白名单命中的字段
    const [prefix, body] = text.split('\n');
    expect(prefix).toBe('IUI_AGENT_ACTION/1');
    expect(text.split('\n')).toHaveLength(2);
    expect(Object.keys(JSON.parse(body ?? '') as Record<string, unknown>)).toEqual([
      'actionId',
      'baseRevision',
      'operationId',
      'projection',
      'surfaceId',
    ]);
    expect(text).not.toContain('不得外发');
    expect(text).not.toContain(confirmationRef);

    // 哨兵：带警告与确认引用的真实受理，文本里不得出现 input、确认凭据或警告（ID 与文案都不出现）
    const [w1, w2] = sortedWarningIds();
    const warned = await publishCard({ issues: WARNINGS, data: { period: '7d' } });
    const warningRef = (await prepare(warned)).confirmationRef ?? '';
    await service.accept(SESSION, warned, {
      operationId: 'op_sentinel',
      actionId: 'analyze',
      baseRevision: 1,
      input: {},
      confirmationRef: warningRef,
      acknowledgedWarningIds: [w2, w1],
    });
    const sentinelText = deliveredText(await operationOf(warned, 'op_sentinel'));
    for (const forbidden of ['"input"', 'confirmationRef', 'acknowledgedWarningIds', warningRef, w1, w2, '第一条', '第二条', '来自卡片']) {
      expect(sentinelText, forbidden).not.toContain(forbidden);
    }
    expect(sentinelText).toBe(
      actionText({ actionId: 'analyze', baseRevision: 1, operationId: 'op_sentinel', projection: { '/period': '7d' }, surfaceId: warned }),
    );
  });

  it('同键同参只回放；换参、换确认引用、缺省换成显式 [] 都按 DUPLICATE_CONFLICT；回放零新 outbox、零重复消费', async () => {
    const surfaceId = await publishCard();
    const confirmation = await prepare(surfaceId);
    const command: ActionCommand = {
      operationId: 'op_1',
      actionId: 'analyze',
      baseRevision: 1,
      input: {},
      confirmationRef: confirmation.confirmationRef ?? '',
    };
    const first = await service.accept(SESSION, surfaceId, command);
    const stored = await operationOf(surfaceId, 'op_1');
    expect(stored?.requestDigest).toBe(versioned(command));
    expect(isVersionedAgentDigest(stored?.requestDigest ?? '')).toBe(true);
    expect(stored?.requestDigest).not.toBe(legacy(command));

    const replay = await service.accept(SESSION, surfaceId, { ...command });
    expect(replay).toEqual(first);
    await expectHost(service.accept(SESSION, surfaceId, { ...command, input: { note: 'changed' } }), 'DUPLICATE_CONFLICT', (error) => {
      expect(error.detail).toBe('operation_mismatch');
    });
    await expectHost(service.accept(SESSION, surfaceId, { ...command, baseRevision: 2 }), 'DUPLICATE_CONFLICT');
    await expectHost(service.accept(SESSION, surfaceId, { ...command, confirmationRef: 'confirm_other' }), 'DUPLICATE_CONFLICT');
    await expectHost(service.accept(SESSION, surfaceId, { ...command, acknowledgedWarningIds: [] }), 'DUPLICATE_CONFLICT');
    await expectNoMutationAfterReplay(surfaceId);
    expect((await read(store, (tx) => tx.listOperations(AGENT_SCOPE, surfaceId))).length).toBe(1);
    expect((await prepareByRef(surfaceId, command.confirmationRef ?? ''))?.consumed).toBe(true);
  });

  /** 回放与冲突都不得新增 outbox 或事件；只有第一次受理留下的那一条。 */
  async function expectNoMutationAfterReplay(surfaceId: string): Promise<void> {
    expect(await read(store, (tx) => tx.listOperations(AGENT_SCOPE, surfaceId))).toHaveLength(1);
    expect(events).toHaveLength(1);
  }

  it('查重先于摘要算法选择：已存 legacy 行只用旧 digestOf 比对并回放，警告重排仍匹配，绝不用新算法重算旧行', async () => {
    const surfaceId = await publishCard();
    const command: ActionCommand = {
      operationId: 'op_legacy',
      actionId: 'analyze',
      baseRevision: 1,
      input: {},
      confirmationRef: 'confirm_legacy',
      acknowledgedWarningIds: ['warn_b', 'warn_a'],
    };
    // 升级前落库的旧行：64 位十六进制、无前缀
    await write(store, async (tx) => {
      tx.putOperation(
        operation({
          scope: AGENT_SCOPE,
          surfaceId,
          operationId: command.operationId,
          requestDigest: legacy(command),
          acknowledgedWarningIds: [...(command.acknowledgedWarningIds ?? [])],
          status: 'succeeded',
          statusVersion: 2,
          receipt: { delivered: true },
        }),
      );
    });
    expect(legacy(command)).toMatch(/^[0-9a-f]{64}$/);
    expect(legacy(command)).not.toBe(versioned(command));

    // 旧算法排序警告：换序的请求仍命中旧行并回放原回执（新算法会判冲突）
    const replay = await service.accept(SESSION, surfaceId, { ...command, acknowledgedWarningIds: ['warn_a', 'warn_b'] });
    expect(replay).toMatchObject({ operationId: 'op_legacy', status: 'succeeded', statusVersion: 2 });
    expect(await service.accept(SESSION, surfaceId, { ...command })).toEqual(replay);
    // 换参仍按旧算法判冲突
    await expectHost(service.accept(SESSION, surfaceId, { ...command, input: { note: 'x' } }), 'DUPLICATE_CONFLICT');
    await expectHost(service.accept(SESSION, surfaceId, { ...command, confirmationRef: 'confirm_other' }), 'DUPLICATE_CONFLICT');
    // 旧行摘要未被回填或改写
    expect((await operationOf(surfaceId, 'op_legacy'))?.requestDigest).toBe(legacy(command));
    expect(await outboxOf(surfaceId, 'op_legacy')).toBeNull();
    expect(events).toEqual([]);
  });

  it('已存 jcs-v1: 行只按新规则比对，失败不回退旧算法：警告重排即冲突', async () => {
    const [w1, w2] = sortedWarningIds();
    const surfaceId = await publishCard({ issues: WARNINGS });
    const command: ActionCommand = {
      operationId: 'op_order',
      actionId: 'analyze',
      baseRevision: 1,
      input: {},
      confirmationRef: (await prepare(surfaceId)).confirmationRef ?? '',
      acknowledgedWarningIds: [w1, w2],
    };
    await service.accept(SESSION, surfaceId, command);
    const stored = await operationOf(surfaceId, 'op_order');
    expect(stored?.requestDigest).toBe(versioned(command));
    // 旧算法会排序后匹配；新算法保持请求顺序，换序必须冲突
    expect(legacy(command)).toBe(legacy({ ...command, acknowledgedWarningIds: [w2, w1] }));
    await expectHost(
      service.accept(SESSION, surfaceId, { ...command, acknowledgedWarningIds: [w2, w1] }),
      'DUPLICATE_CONFLICT',
    );
    await expectHost(service.accept(SESSION, surfaceId, { ...command, acknowledgedWarningIds: [w1, w1, w2] }), 'DUPLICATE_CONFLICT');
    expect((await operationOf(surfaceId, 'op_order'))?.requestDigest).toBe(stored?.requestDigest);
  });

  it('警告数组保持请求顺序：不排序、不去重，三种写法各自受理且摘要互不相同', async () => {
    const [w1, w2] = sortedWarningIds();
    const surfaceId = await publishCard({ issues: WARNINGS });
    const variants: string[][] = [
      [w1, w2],
      [w2, w1],
      [w2, w1, w2],
    ];
    const digests: string[] = [];
    for (const [index, acknowledgedWarningIds] of variants.entries()) {
      const confirmationRef = (await prepare(surfaceId)).confirmationRef ?? '';
      const command: ActionCommand = { operationId: `op_w${index}`, actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef, acknowledgedWarningIds };
      const receipt = await service.accept(SESSION, surfaceId, command);
      const stored = await operationOf(surfaceId, command.operationId);
      expect(receipt.status).toBe('pending');
      expect(stored?.requestDigest).toBe(versioned(command));
      expect(stored?.acknowledgedWarningIds).toEqual(acknowledgedWarningIds);
      digests.push(stored?.requestDigest ?? '');
    }
    expect(new Set(digests).size).toBe(3);
    // 排序后的材料得到不同摘要：证明没有排序
    const sorted = versioned({ operationId: 'op_w0', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef: 'confirm_x', acknowledgedWarningIds: [w1, w2] });
    expect(sorted).not.toBe(digests[0]);
  });

  it('既有非 agent 动作沿用旧摘要契约：tool 操作仍写 64 位十六进制（警告排序），不写 jcs-v1:', async () => {
    const binding: ActionBinding = {
      actionId: 'commit',
      kind: 'tool',
      providerId: 'erp',
      operation: 'commitOrder',
      readPaths: ['/period'],
      sideEffect: 'write',
      terminal: false,
      prepare: 'required',
      idempotent: true,
      reconcilable: true,
      bindingVersion: 'commit-b1',
    };
    const providers = createProviderHost();
    providers.registerProvider({
      providerId: 'erp',
      bindings: [binding],
      port: {
        async execute(context) {
          return { status: 'succeeded', receipt: { key: context.downstreamRequestId } };
        },
        async reconcile() {
          return { status: 'unknown' };
        },
      },
    });
    service = serviceWith({ providers });
    const [w1, w2] = sortedWarningIds();
    const surfaceId = await publishCard({
      issues: WARNINGS,
      action: { id: 'commit', kind: 'tool', read: ['/period'], prepare: 'required', executable: true, terminal: false },
    });
    const confirmationRef = (await prepare(surfaceId, 'commit')).confirmationRef ?? '';
    const command: ActionCommand = { operationId: 'op_tool', actionId: 'commit', baseRevision: 1, input: {}, confirmationRef, acknowledgedWarningIds: [w2, w1] };
    await service.accept(SESSION, surfaceId, command);
    const stored = await operationOf(surfaceId, 'op_tool');
    expect(stored?.kind).toBe('tool');
    expect(stored?.requestDigest).toBe(legacy(command));
    expect(stored?.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(isVersionedAgentDigest(stored?.requestDigest ?? '')).toBe(false);
    expect(stored?.requestDigest).not.toBe(versioned(command));
    expect(stored?.delivery).toBeNull();
    // 同键换序按旧算法（排序）仍回放
    await service.accept(SESSION, surfaceId, { ...command, acknowledgedWarningIds: [w1, w2] });
  });

  it('回放先于当前动作/描述符检查：动作撤销、绑定不可执行后匹配重放仍返回原回执；新操作号按 ACTION_UNAVAILABLE 拒绝', async () => {
    const surfaceId = await publishCard();
    const command: ActionCommand = {
      operationId: 'op_revoke',
      actionId: 'analyze',
      baseRevision: 1,
      input: {},
      confirmationRef: (await prepare(surfaceId)).confirmationRef ?? '',
    };
    const first = await service.accept(SESSION, surfaceId, command);
    const revoke = async (actions: ActionDescriptor[]): Promise<void> => {
      await write(store, async (tx) => {
        const current = tx.getSurface(AGENT_SCOPE, surfaceId);
        if (current === null) throw new Error('卡片应当存在');
        expect(tx.updateSurface(AGENT_SCOPE, surfaceId, current.revision, { ...current, snapshot: { ...current.snapshot, actions } })).toBe(true);
      });
    };
    // 动作撤销：描述符整个移除
    await revoke([]);
    expect(await service.accept(SESSION, surfaceId, command)).toEqual(first);
    await expectHost(service.accept(SESSION, surfaceId, { ...command, operationId: 'op_new' }), 'ACTION_UNAVAILABLE');
    await expectHost(prepare(surfaceId), 'ACTION_UNAVAILABLE');
    // 动作回到卡片但不可执行
    await revoke([
      { id: 'analyze', kind: 'agent', read: ['/period'], prepare: 'required', executable: false, terminal: false },
    ]);
    expect(await service.accept(SESSION, surfaceId, command)).toEqual(first);
    await expectHost(service.accept(SESSION, surfaceId, { ...command, operationId: 'op_new' }), 'ACTION_UNAVAILABLE');
    await expectNoMutationAfterReplay(surfaceId);
  });

  it('权限正反例：卡片对其他会话不可见（回放也不泄露），本会话正常受理', async () => {
    const surfaceId = await publishCard();
    const command: ActionCommand = {
      operationId: 'op_scope',
      actionId: 'analyze',
      baseRevision: 1,
      input: {},
      confirmationRef: (await prepare(surfaceId)).confirmationRef ?? '',
    };
    await expectHost(service.accept('session-2', surfaceId, command), 'ACCESS_DENIED', (error) => {
      expect(error.detail).toBe('not_found');
    });
    await expectHost(service.prepare('session-2', surfaceId, { actionId: 'analyze', baseRevision: 1, input: {} }), 'ACCESS_DENIED');
    await expectNoMutation(surfaceId);
    const receipt = await service.accept(SESSION, surfaceId, command);
    expect(receipt.status).toBe('pending');
    expect((await operationOf(surfaceId, 'op_scope'))?.requestDigest).toBe(versioned(command));
  });

  it('typed canonical error 映射 INVALID_FIELD 且零 operation/outbox/确认消费；不落 HOST_UNAVAILABLE', async () => {
    const surfaceId = await publishCard();
    const confirmationRef = (await prepare(surfaceId)).confirmationRef ?? '';
    const base: ActionCommand = { operationId: 'op_bad', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef };
    // P1a：requestDigest 对孤立代理项抛 typed error
    expect(() => requestDigest({ phase: 'execute', actionId: 'analyze', baseRevision: 1, input: { s: '\ud800' } })).toThrow(CanonicalizationError);
    const bad: ActionCommand[] = [
      { ...base, input: { note: '\ud800' } },
      { ...base, input: { note: '\udc00' } },
      { ...base, confirmationRef: `${confirmationRef}\ud800` },
      { ...base, acknowledgedWarningIds: ['warn_\ud800'] },
    ];
    for (const command of bad) {
      const error = await expectHost(service.accept(SESSION, surfaceId, command), 'INVALID_FIELD');
      expect(error.code).not.toBe('HOST_UNAVAILABLE');
      expect(error.message).not.toContain('宿主内部失败');
    }
    await expectNoMutation(surfaceId);
    expect((await prepareByRef(surfaceId, confirmationRef))?.consumed).toBe(false);
    // 之后用合法请求仍可受理：确认未被失败的请求消费
    const ok = await service.accept(SESSION, surfaceId, base);
    expect(ok.status).toBe('pending');

    // 回放路径同样只捕获 typed error：已存 jcs-v1: 行 + 不可规范化的重放请求
    const replay = await expectHost(
      service.accept(SESSION, surfaceId, { ...base, acknowledgedWarningIds: ['warn_\ud800'] }),
      'INVALID_FIELD',
    );
    expect(replay.code).not.toBe('DUPLICATE_CONFLICT');
    expect((await read(store, (tx) => tx.listOperations(AGENT_SCOPE, surfaceId))).length).toBe(1);
  });

  it('确认摘要用完整 JSON Pointer + JSON 类型 + 值：同名末段不合并，对象/数组完整展开，空投影显示「无字段」', async () => {
    const surfaceId = await publishCard({
      data: { a: { name: '甲' }, b: { name: '乙' }, items: [1, 2], meta: { k: 'v' }, flag: true, nothing: null },
      read: ['/a/name', '/b/name', '/items', '/meta', '/flag', '/nothing'],
    });
    const confirmation = await prepare(surfaceId);
    expect(confirmation.summary).toContain('以下字段将发回同一 Agent 并进入会话记录：');
    for (const item of [
      '/a/name（string）= "甲"',
      '/b/name（string）= "乙"',
      '/items（array）= [1,2]',
      '/meta（object）= {"k":"v"}',
      '/flag（boolean）= true',
      '/nothing（null）= null',
    ]) {
      expect(confirmation.summary).toContain(item);
    }
    expect(confirmation.summary).toContain('动作：继续对话并发送');
    // 旧格式只取末段：两个 name 会被合并成同一行
    expect(confirmation.summary).not.toMatch(/(^|\n)name = /);
    expect(confirmation.summary.match(/\/a\/name/g)).toHaveLength(1);
    expect(confirmation.summary.match(/\/b\/name/g)).toHaveLength(1);

    const empty = await publishCard({ read: ['/missing'] });
    const emptyConfirmation = await prepare(empty);
    expect(emptyConfirmation.summary).toContain('无字段');
    expect(emptyConfirmation.confirmationRef).not.toBeNull();
  });

  it('投递文本取准备记录冻结字段：准备后改草稿再执行按 CONFIRMATION_STALE/REVISION_CONFLICT 拒绝，新草稿值不进消息；摘要、冻结字段与文本同源', async () => {
    const view: View = {
      modes: ['inline', 'fullscreen'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['period', 'go'] },
        {
          id: 'period',
          type: 'Choice',
          label: '时间范围',
          bind: '/period',
          writable: 'user',
          options: [
            { value: '7d', label: '近七天' },
            { value: '30d', label: '近三十天' },
          ],
        },
        { id: 'go', type: 'Button', label: '继续分析', actionId: 'analyze' },
      ],
      actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
    };
    const surfaceId = await publishCard({ view });
    const first = await prepare(surfaceId);
    expect(first.summary).toContain('/period（string）= "7d"');
    const confirmationRef = first.confirmationRef ?? '';
    await service.save(SESSION, surfaceId, {
      baseRevision: 1,
      mutationId: 'mut_1',
      changes: [{ op: 'set', path: '/period', value: '30d' }],
    });
    expect(await currentRevision(surfaceId)).toBe(2);
    events = [];
    // 卡片版本已前进：旧确认引用对不上新版本，不得用新草稿重算投递
    await expectHost(
      service.accept(SESSION, surfaceId, { operationId: 'op_stale', actionId: 'analyze', baseRevision: 2, input: {}, confirmationRef }),
      'CONFIRMATION_STALE',
    );
    // 请求版本落后：不以待当前版本覆盖请求版本
    await expectHost(
      service.accept(SESSION, surfaceId, { operationId: 'op_stale', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef }),
      'REVISION_CONFLICT',
      (error) => expect(error.data).toEqual({ currentRevision: 2 }),
    );
    await expectNoMutation(surfaceId);
    expect((await prepareByRef(surfaceId, confirmationRef))?.consumed).toBe(false);

    const second = await prepare(surfaceId);
    const secondRef = second.confirmationRef ?? '';
    await service.accept(SESSION, surfaceId, { operationId: 'op_frozen', actionId: 'analyze', baseRevision: 2, input: {}, confirmationRef: secondRef });
    const stored = await operationOf(surfaceId, 'op_frozen');
    expect(deliveredText(stored)).toBe(
      actionText({ actionId: 'analyze', baseRevision: 2, operationId: 'op_frozen', projection: { '/period': '30d' }, surfaceId }),
    );
    // 摘要、操作账里的冻结字段与动作文本是同一份投影
    expect(second.summary).toContain('/period（string）= "30d"');
    const prepareRecord = await read(store, (tx) => tx.getPrepare(AGENT_SCOPE, surfaceId, stored?.prepareId ?? ''));
    expect(prepareRecord?.params.fields).toEqual({ '/period': '30d' });
    expect(stored?.params.fields).toEqual(prepareRecord?.params.fields);
    expect(deliveredText(stored)).toContain('"projection":{"/period":"30d"}');
  });

  it('卡片描述符声明 prepare:"none" 的 agent 动作仍强制 prepare+确认引用', async () => {
    const surfaceId = await publishCard({ prepare: 'none' });
    // 不带确认引用：没有准备记录，拒绝
    await expectHost(
      service.accept(SESSION, surfaceId, { operationId: 'op_none_1', actionId: 'analyze', baseRevision: 1, input: {} }),
      'CONFIRMATION_STALE',
    );
    const confirmation = await prepare(surfaceId);
    expect(confirmation.confirmationRef).toMatch(/^confirm_[0-9a-f]{24}$/);
    const confirmationRef = confirmation.confirmationRef ?? '';
    // 有准备记录但请求不带引用：不得走「免确认取最新准备」分支
    await expectHost(
      service.accept(SESSION, surfaceId, { operationId: 'op_none_1', actionId: 'analyze', baseRevision: 1, input: {} }),
      'CONFIRMATION_STALE',
    );
    await expectHost(
      service.accept(SESSION, surfaceId, { operationId: 'op_none_1', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef: 'confirm_wrong' }),
      'CONFIRMATION_STALE',
    );
    await expectNoMutation(surfaceId);
    const receipt = await service.accept(SESSION, surfaceId, { operationId: 'op_none_1', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef });
    expect(receipt.status).toBe('pending');
    expect((await operationOf(surfaceId, 'op_none_1'))?.prepareId).not.toBeNull();
    expect(await outboxOf(surfaceId, 'op_none_1')).not.toBeNull();
  });

  it('投影路径项至多 500：500 受理，501 在任何准备记录写入前按 LIMIT_EXCEEDED(fields) 拒绝', async () => {
    const data = Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`f${index}`, index]));
    const paths = Object.keys(data).map((key) => `/${key}`);
    const ok = await publishCard({ data, read: paths.slice(0, 500) });
    expect((await prepare(ok)).confirmationRef).not.toBeNull();
    const tooMany = await publishCard({ data, read: paths });
    await expectHost(prepare(tooMany), 'LIMIT_EXCEEDED', (error) => {
      expect(error.data).toEqual({ limit: 'fields' });
    });
    expect(await read(store, (tx) => tx.latestPrepare(AGENT_SCOPE, tooMany, 'analyze'))).toBeNull();
    // 宿主只能收紧
    service = serviceWith({ limits: { fields: 3 } });
    const tightened = await publishCard({ data, read: paths.slice(0, 4) });
    await expectHost(prepare(tightened), 'LIMIT_EXCEEDED');
  });

  it('确认 summary UTF-8 等于 65,536 接受、65,537 拒绝；拒绝不签发引用、不写准备记录、不取代此前有效确认', async () => {
    // 用探针量出固定开销，再构造恰好等于上限的 summary
    const probe = await publishCard({ data: { pad: 'x' }, read: ['/pad'] });
    const probeBytes = Buffer.byteLength((await prepare(probe)).summary, 'utf8');
    const target = MAX_BYTES - probeBytes + 1;
    const atCap = await publishCard({ data: { pad: 'x'.repeat(target) }, read: ['/pad'] });
    const confirmation = await prepare(atCap);
    expect(Buffer.byteLength(confirmation.summary, 'utf8')).toBe(MAX_BYTES);
    expect(confirmation.confirmationRef).not.toBeNull();
    expect(await prepareByRef(atCap, confirmation.confirmationRef ?? '')).not.toBeNull();

    const overCap = await publishCard({ data: { pad: 'x'.repeat(target + 1) }, read: ['/pad'] });
    await expectHost(prepare(overCap), 'LIMIT_EXCEEDED', (error) => {
      expect(error.data).toEqual({ limit: 'summaryBytes' });
    });
    expect(await read(store, (tx) => tx.latestPrepare(AGENT_SCOPE, overCap, 'analyze'))).toBeNull();
    expect(events).toEqual([]);

    // 此前有效确认不被失败准备取代：投影含 /period 与 /pad，保存把 /pad 撑过上限
    const kept = await publishCard({
      view: userWritableView(['/period', '/pad']),
      read: ['/period', '/pad'],
      data: { period: '7d', pad: 'x' },
    });
    const earlier = await prepare(kept);
    const earlierRef = earlier.confirmationRef ?? '';
    await service.save(SESSION, kept, {
      baseRevision: 1,
      mutationId: 'mut_pad',
      changes: [{ op: 'set', path: '/pad', value: 'x'.repeat(target + 1) }],
    });
    await expectHost(prepare(kept), 'LIMIT_EXCEEDED');
    const still = await prepareByRef(kept, earlierRef);
    expect(still?.superseded).toBe(false);
    expect(still?.consumed).toBe(false);
    expect((await read(store, (tx) => tx.latestPrepare(AGENT_SCOPE, kept, 'analyze')))?.confirmationRef).toBe(earlierRef);
  });

  it('投影 JCS UTF-8 等于 65,536 过投影门禁、65,537 按 LIMIT_EXCEEDED(projectionBytes) 拒绝', async () => {
    // 规范文本 {"/pad":"xxx"}：固定部分 + 值的字符数
    const fixed = Buffer.byteLength(canonicalize({ '/pad': 'xxx' }), 'utf8') - 3;
    const target = MAX_BYTES - fixed;
    expect(Buffer.byteLength(canonicalize({ '/pad': 'x'.repeat(target) }), 'utf8')).toBe(MAX_BYTES);
    expect(Buffer.byteLength(canonicalize({ '/pad': 'x'.repeat(target + 1) }), 'utf8')).toBe(MAX_BYTES + 1);
    // 恰等于上限：投影门禁放行（随后的摘要门禁因摘要必然更大而拒绝，但不是投影上限）
    const atCap = await publishCard({ data: { pad: 'x'.repeat(target) }, read: ['/pad'] });
    await expectHost(prepare(atCap), 'LIMIT_EXCEEDED', (error) => {
      expect(error.data).toEqual({ limit: 'summaryBytes' });
    });
    const overCap = await publishCard({ data: { pad: 'x'.repeat(target + 1) }, read: ['/pad'] });
    await expectHost(prepare(overCap), 'LIMIT_EXCEEDED', (error) => {
      expect(error.data).toEqual({ limit: 'projectionBytes' });
    });
    expect(await read(store, (tx) => tx.latestPrepare(AGENT_SCOPE, overCap, 'analyze'))).toBeNull();
  });

  it('动作文本整段 UTF-8（含前缀与 LF）等于 65,536 受理、65,537 在写操作账/入待办/消费确认之前按 LIMIT_EXCEEDED(actionTextBytes) 拒绝；按字节而非字符计', async () => {
    /** 受理一张 pad 卡片并返回落库的动作文本。 */
    const acceptPad = async (surfaceId: string, operationId: string): Promise<string> => {
      const confirmationRef = (await prepare(surfaceId)).confirmationRef ?? '';
      const receipt = await service.accept(SESSION, surfaceId, { operationId, actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef });
      expect(receipt.status).toBe('pending');
      return deliveredText(await operationOf(surfaceId, operationId));
    };
    // 探针与各临界卡的卡片 ID、操作号分别等长：固定开销可以直接套用
    const probeText = await acceptPad(await publishCard({ surfaceId: 'sf_text_0', data: { pad: 'x' }, read: ['/pad'] }), 'op_text00');
    expect(probeText.startsWith('IUI_AGENT_ACTION/1\n')).toBe(true);
    const target = MAX_BYTES - Buffer.byteLength(probeText, 'utf8') + 1;

    // 恰等于上限（含前缀与 LF）：受理并进入 outbox
    const atCapText = await acceptPad(
      await publishCard({ surfaceId: 'sf_text_1', data: { pad: 'x'.repeat(target) }, read: ['/pad'] }),
      'op_text01',
    );
    expect(Buffer.byteLength(atCapText, 'utf8')).toBe(MAX_BYTES);
    expect(await outboxOf('sf_text_1', 'op_text01')).not.toBeNull();
    // 多字节字符按 UTF-8 字节计：少 3 个 ASCII、多 1 个三字节字符，字节数不变、字符数更少
    const cjkAtCap = await acceptPad(
      await publishCard({ surfaceId: 'sf_text_2', data: { pad: 'x'.repeat(target - 3) + '长' }, read: ['/pad'] }),
      'op_text02',
    );
    expect(Buffer.byteLength(cjkAtCap, 'utf8')).toBe(MAX_BYTES);

    // 恰多 1 字节（65,537）：少 5 个 ASCII、多 2 个三字节字符；准备仍可通过（摘要未超限），受理在写操作账/入待办/消费确认之前拒绝
    events = [];
    const overPad = 'x'.repeat(target - 5) + '长长';
    const overCap = await publishCard({ surfaceId: 'sf_text_3', data: { pad: overPad }, read: ['/pad'] });
    // 超限文本不会被落库，用独立复算钉住它恰好是上限 + 1，而不是更多
    expect(
      Buffer.byteLength(
        actionText({ actionId: 'analyze', baseRevision: 1, operationId: 'op_text03', projection: { '/pad': overPad }, surfaceId: 'sf_text_3' }),
        'utf8',
      ),
    ).toBe(MAX_BYTES + 1);
    const overConfirmation = await prepare(overCap);
    expect(Buffer.byteLength(overConfirmation.summary, 'utf8')).toBeLessThanOrEqual(MAX_BYTES);
    const overRef = overConfirmation.confirmationRef ?? '';
    await expectHost(
      service.accept(SESSION, overCap, { operationId: 'op_text03', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef: overRef }),
      'LIMIT_EXCEEDED',
      (error) => {
        expect(error.data).toEqual({ limit: 'actionTextBytes' });
      },
    );
    await expectNoMutation(overCap);
    expect(await outboxOf(overCap, 'op_text03')).toBeNull();
    expect((await prepareByRef(overCap, overRef))?.consumed).toBe(false);
  });

  /** 用户可改 /period 与 /pad 的合法视图：保存草稿要走真实的 save 路径。 */
  function userWritableView(read: string[]): View {
    return {
      modes: ['inline', 'fullscreen'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['period', 'pad', 'go'] },
        {
          id: 'period',
          type: 'Choice',
          label: '时间范围',
          bind: '/period',
          writable: 'user',
          options: [
            { value: '7d', label: '近七天' },
            { value: '30d', label: '近三十天' },
          ],
        },
        { id: 'pad', type: 'TextInput', bind: '/pad', label: '备注', writable: 'user' },
        { id: 'go', type: 'Button', label: '继续分析', actionId: 'analyze' },
      ],
      actions: [{ id: 'analyze', kind: 'agent', read }],
    };
  }
});

describe('SurfaceService 操作查询：同作用域卡片可见性边界（P3a）', () => {
  const SESSION = 'session-1';
  const AGENT_SCOPE = scopeOf(SESSION);

  let store: HostStore;
  let service: SurfaceService;

  beforeEach(async () => {
    store = await open({ file: storeFile() });
    service = new SurfaceService({
      store,
      providers: createProviderHost(),
      now: () => NOW,
      notify: () => undefined,
    });
  });

  /** 直接落一张卡片与一条终态操作：不经建卡与受理流程，只固定可见性、归属与状态。 */
  async function seed(
    options: {
      surfaceId?: string;
      publication?: 'published' | 'pending' | 'failed';
      status?: SurfaceStatus;
      expiresAt?: number | null;
      actions?: ActionDescriptor[];
    } = {},
  ): Promise<string> {
    const surfaceId = options.surfaceId ?? 'sf_op_1';
    const snapshot = snapshotFor(surfaceId, 1);
    await write(store, async (tx) => {
      tx.putSurface(
        surface({
          scope: AGENT_SCOPE,
          surfaceId,
          createCallId: `call-${surfaceId}`,
          publication: options.publication ?? 'published',
          status: options.status ?? 'open',
          expiresAt: options.expiresAt === undefined ? NOW + 30 * 24 * 3600_000 : options.expiresAt,
          snapshot: options.actions === undefined ? snapshot : { ...snapshot, actions: options.actions },
        }),
      );
      tx.putOperation(
        operation({
          scope: AGENT_SCOPE,
          surfaceId,
          operationId: 'op_1',
          status: 'succeeded',
          receipt: { delivered: true },
        }),
      );
    });
    return surfaceId;
  }

  /** 断言 promise 以指定逻辑码与诊断细节的 HostError 失败。 */
  async function expectHostError(promise: Promise<unknown>, code: string, detail?: string): Promise<void> {
    let caught: unknown = null;
    await promise.then(
      () => undefined,
      (error: unknown) => {
        caught = error;
      },
    );
    expect(caught).toBeInstanceOf(HostError);
    expect((caught as HostError).code).toBe(code);
    if (detail !== undefined) expect((caught as HostError).detail).toBe(detail);
  }

  it('卡片不存在或不属于本会话时不泄露回执', async () => {
    await seed();
    await expectHostError(service.operation(SESSION, 'sf_missing', 'op_1'), 'ACCESS_DENIED', 'not_found');
    await expectHostError(service.operation('session-2', 'sf_op_1', 'op_1'), 'ACCESS_DENIED', 'not_found');
  });

  it('卡片未发布时拒绝回执', async () => {
    await seed({ surfaceId: 'sf_pending', publication: 'pending' });
    await expectHostError(service.operation(SESSION, 'sf_pending', 'op_1'), 'ACCESS_DENIED', 'unpublished');
    await seed({ surfaceId: 'sf_failed', publication: 'failed' });
    await expectHostError(service.operation(SESSION, 'sf_failed', 'op_1'), 'ACCESS_DENIED', 'unpublished');
  });

  it('已发布但没有对应操作时按不存在处理', async () => {
    await seed();
    await expectHostError(service.operation(SESSION, 'sf_op_1', 'op_missing'), 'ACCESS_DENIED', 'not_found');
  });

  it('卡片已不存在时不按操作账泄露旧回执', async () => {
    await seed();
    // 卡片与操作账没有外键：卡片行消失后操作行仍在，旧回执不得脱离卡片读出
    await write(store, async (tx) => {
      expect(tx.deleteSurface(AGENT_SCOPE, 'sf_op_1')).toBe(true);
      expect(tx.getOperation(AGENT_SCOPE, 'sf_op_1', 'op_1')).not.toBeNull();
    });
    await expectHostError(service.operation(SESSION, 'sf_op_1', 'op_1'), 'ACCESS_DENIED', 'not_found');
  });

  it('已关闭的卡片仍可读历史回执', async () => {
    await seed({ surfaceId: 'sf_closed', status: 'closed' });
    const receipt = await service.operation(SESSION, 'sf_closed', 'op_1');
    expect(receipt).toMatchObject({ operationId: 'op_1', actionId: 'analyze', status: 'succeeded' });
    expect(receipt.receipt).toEqual({ delivered: true });
  });

  it('已到期的卡片仍可读历史回执，且查询不推进卡片版本与状态', async () => {
    await seed({ surfaceId: 'sf_expired', expiresAt: NOW - 1 });
    const receipt = await service.operation(SESSION, 'sf_expired', 'op_1');
    expect(receipt).toMatchObject({ operationId: 'op_1', status: 'succeeded' });
    const record = await store.getSurface(AGENT_SCOPE, 'sf_expired');
    expect(record).toMatchObject({ status: 'open', revision: 1 });
  });

  it('回执不依赖当前动作：动作撤销后仍可读回执', async () => {
    await seed({ surfaceId: 'sf_revoke', actions: [] });
    const receipt = await service.operation(SESSION, 'sf_revoke', 'op_1');
    expect(receipt).toMatchObject({ operationId: 'op_1', actionId: 'analyze', status: 'succeeded' });
  });
});
