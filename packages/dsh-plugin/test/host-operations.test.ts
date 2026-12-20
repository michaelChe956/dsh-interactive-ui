/**
 * 原生宿主 SQLite 操作存储的行为用例（P03b）。
 *
 * 测试数据库建在系统临时目录的子目录里，每个用例结束后删除，不写入仓库。
 * 覆盖：打开与关闭、Schema 版本、权限、符号链接、往返、版本 CAS、确认消费、主键冲突、
 * outbox 领取与完成、可恢复操作、事务回滚与嵌套、关闭后拒绝，以及配 @iui/core 的最小链路。
 */
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, sha256Hex } from '@iui/protocol';
import type {
  ActionDescriptor,
  Issue,
  Mutation,
  OperationStatus,
  Result,
  Scope,
  SurfaceSnapshot,
  SurfaceStatus,
  ValidationState,
} from '@iui/protocol';
import {
  buildDispatchIntent,
  createProviderRegistry,
  nextOperationStatus,
  nextSurfaceStatus,
  prepareOperation,
  requestDigest,
  validateExecute,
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

const SCOPE: Scope = { tenantId: 'profile-私有', actorId: 'owner', sessionId: 'session-1' };
const OTHER_SCOPE: Scope = { tenantId: 'profile-私有', actorId: 'owner', sessionId: 'session-2' };
const NOW = Date.parse('2026-12-20T08:00:00.000Z');
const LEASE = 60_000;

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
          requestDigest: requestDigest(intent.value),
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
            requestDigest: requestDigest(intent.value),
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
