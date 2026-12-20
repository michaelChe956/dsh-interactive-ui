/**
 * 操作生命周期的行为用例（P04）：终结型写操作的结果驱动卡片状态，崩溃恢复按原操作号补做或对账，未知不重发。
 *
 * 直接在存储里摆出崩溃后可能留下的状态（待执行、租约过期、结果未知），再跑恢复。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionBinding, ProviderPort, ProviderResult } from '@iui/core';
import type { HostEvent, SurfaceSnapshot } from '@iui/protocol';
import {
  openHostStore,
  type HostStore,
  type OperationRecord,
  type OperationTx,
  type OutboxTask,
  type SurfaceRecord,
} from '../src/host/sqlite.js';
import { ProviderHost, type ProviderDefinition } from '../src/host/provider.js';
import { createWebHost, type WebHost } from '../src/host/web.js';
import { PENDING_PUBLISH_TIMEOUT_MS } from '../src/host/constants.js';
import { deliveryMessageId, type DeliveryMessage, type DeliveryTarget } from '../src/host/service.js';
import { PRESENT_TOOL, type CommandContext } from '../src/tools.js';

const SESSION = 'session-1';
const SCOPE = { tenantId: 'dsh-private-profile', actorId: 'owner', sessionId: SESSION };
const OPERATION = 'op_000000000000000000000001';
const NOW = Date.parse('2026-12-20T08:00:00.000Z');

const TERMINAL: ActionBinding = {
  actionId: 'commit',
  kind: 'tool',
  providerId: 'erp',
  operation: 'commitOrder',
  readPaths: ['/period'],
  sideEffect: 'write',
  terminal: true,
  prepare: 'required',
  idempotent: true,
  reconcilable: true,
  bindingVersion: 'b1',
};
const ONCE: ActionBinding = {
  ...TERMINAL,
  actionId: 'notify',
  operation: 'sendOnce',
  sideEffect: 'read',
  terminal: false,
  idempotent: false,
  reconcilable: false,
};

let dir = '';
let store: HostStore | null = null;
let clock = NOW;
let sequence = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'iui-lifecycle-'));
  clock = NOW;
});

afterEach(async () => {
  await store?.close().catch(() => undefined);
  store = null;
  await rm(dir, { recursive: true, force: true });
});

class FakeAgent implements DeliveryTarget {
  readonly inbox = new Set<string>();
  readonly log = new Set<string>();
  delivered = 0;
  inboxHas(messageId: string): boolean {
    return this.inbox.has(messageId);
  }
  logHasMessage(messageId: string): boolean {
    return this.log.has(messageId);
  }
  deliver(message: DeliveryMessage): void {
    this.inbox.add(message.id);
    this.delivered += 1;
  }
}

interface Harness {
  host: WebHost;
  agent: FakeAgent;
  executed: string[];
  reconciled: string[];
  events: HostEvent[];
}

async function setup(result: ProviderResult = { status: 'succeeded', receipt: { ok: true } }): Promise<Harness> {
  store = await openHostStore({ file: join(dir, `store-${(sequence += 1)}.sqlite`) });
  const executed: string[] = [];
  const reconciled: string[] = [];
  const events: HostEvent[] = [];
  const port: ProviderPort = {
    async execute(context) {
      executed.push(context.downstreamRequestId);
      return result;
    },
    async reconcile(context) {
      reconciled.push(context.downstreamRequestId);
      return { status: 'failed', receipt: { applied: false } };
    },
  };
  const providers = new ProviderHost();
  const definition: ProviderDefinition = { providerId: 'erp', bindings: [TERMINAL, ONCE], port };
  providers.registerProvider(definition);
  const agent = new FakeAgent();
  const host = createWebHost({
    store,
    providers,
    now: () => clock,
    notify: (notice) => events.push(notice.event),
    deliveryTarget: (sessionId) => (sessionId === SESSION ? agent : undefined),
  });
  return { host, agent, executed, reconciled, events };
}

const SNAPSHOT: SurfaceSnapshot = {
  protocol: 'iui/1.0',
  catalog: 'base/1',
  surfaceId: 'sf_1',
  revision: 2,
  status: 'submitting',
  title: '核对',
  summary: '请核对',
  view: { modes: ['inline'], root: 'main', components: [{ id: 'main', type: 'Stack', children: ['go'] }, { id: 'go', type: 'Button', label: '提交', actionId: 'commit' }], actions: [{ id: 'commit', kind: 'tool', read: ['/period'] }] },
  data: { period: '7d' },
  actions: [{ id: 'commit', kind: 'tool', read: ['/period'], prepare: 'required', executable: true, terminal: true }],
};

function surface(status: SurfaceSnapshot['status'] = 'submitting'): SurfaceRecord {
  return {
    scope: SCOPE,
    surfaceId: 'sf_1',
    createCallId: CALL,
    createToolName: PRESENT_TOOL,
    templateRef: null,
    revision: 2,
    status,
    publication: 'published',
    snapshot: { ...SNAPSHOT, status },
    initialData: { period: '7d' },
    protectedPaths: [],
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: NOW + 1_000_000,
  };
}
const CALL = 'call-present-1';

function operation(actionId: string, status: OperationRecord['status'], delivery: Record<string, unknown> | null = null): OperationRecord {
  return {
    scope: SCOPE,
    surfaceId: 'sf_1',
    operationId: OPERATION,
    actionId,
    kind: actionId === 'analyze' ? 'agent' : 'tool',
    baseRevision: 2,
    requestDigest: 'd',
    frozenInput: {},
    params: { fields: { '/period': '7d' }, input: {}, bindingVersion: 'b1', sourceVersion: 'inline-1' },
    paramsDigest: 'p',
    requiredWarningIds: [],
    acknowledgedWarningIds: [],
    delivery,
    prepareId: null,
    status,
    statusVersion: status === 'unknown' ? 2 : 1,
    downstreamRequestId: OPERATION,
    receipt: null,
    items: [],
    errorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function task(claimUntil: number | null): OutboxTask {
  return { kind: 'execute', scope: SCOPE, surfaceId: 'sf_1', operationId: OPERATION, payload: {}, claimEpoch: claimUntil === null ? 0 : 1, attempt: claimUntil === null ? 0 : 1, claimUntil, createdAt: NOW, completedAt: null };
}

const MESSAGE: DeliveryMessage = { id: deliveryMessageId(OPERATION), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] };

async function seed(record: SurfaceRecord, op: OperationRecord, outbox: OutboxTask | null): Promise<void> {
  if (store === null) throw new Error('存储未打开');
  await store.transaction(async (tx) => {
    tx.putSurface(record);
    tx.putOperation(op);
    if (outbox !== null) tx.enqueueOutbox(outbox);
  });
}

const read = async <T>(query: (tx: OperationTx) => T): Promise<T> => {
  if (store === null) throw new Error('存储未打开');
  return store.transaction((tx) => Promise.resolve(query(tx)));
};

describe('执行结果驱动卡片状态', () => {
  it('终结型写操作成功：操作与卡片同时落到终态，任务一并完成并通知', async () => {
    const h = await setup();
    await seed(surface(), operation('commit', 'pending'), task(null));
    await h.host.lifecycle.runOutbox();
    expect(h.executed).toEqual([OPERATION]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'succeeded', statusVersion: 2 });
    expect(await read((tx) => tx.getSurface(SCOPE, 'sf_1'))).toMatchObject({ status: 'submitted', revision: 3 });
    expect(await read((tx) => tx.getOutboxTask(task(null)))).toMatchObject({ completedAt: NOW });
    expect(h.events).toEqual([{ type: 'ui_operation', surfaceId: 'sf_1', revision: 3, operationId: OPERATION, statusVersion: 2 }]);
  });

  it('终结型写操作明确失败时卡片回到开放；结果未知时卡片进入待核对', async () => {
    const failed = await setup({ status: 'failed', receipt: { code: 'VALIDATION_BLOCKED' } });
    await seed(surface(), operation('commit', 'pending'), task(null));
    await failed.host.lifecycle.runOutbox();
    expect(await read((tx) => tx.getSurface(SCOPE, 'sf_1'))).toMatchObject({ status: 'open', revision: 3 });
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'failed',
      errorCode: 'VALIDATION_BLOCKED',
    });

    const unknown = await setup({ status: 'unknown' });
    await seed(surface(), operation('commit', 'pending'), task(null));
    await unknown.host.lifecycle.runOutbox();
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('uncertain');
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      errorCode: 'OUTCOME_UNKNOWN',
    });
  });

  it('不幂等的下游结果未知时不重发，记为未知', async () => {
    const h = await setup();
    await seed(surface(), operation('notify', 'pending'), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(h.executed).toEqual([]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'unknown', errorCode: 'OUTCOME_UNKNOWN' });
  });
});

describe('崩溃恢复', () => {
  it('幂等下游的待执行操作在租约过期后补做一次', async () => {
    const h = await setup();
    await seed(surface(), operation('commit', 'pending'), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(h.executed).toEqual([OPERATION]);
    expect((await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION)))?.status).toBe('succeeded');
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('submitted');
  });

  it('没有 outbox 行的待执行操作重新登记后执行', async () => {
    const h = await setup();
    await seed(surface(), operation('commit', 'pending'), null);
    await h.host.lifecycle.reconcile();
    expect(h.executed).toEqual([OPERATION]);
  });

  it('结果未知的业务动作按原操作号对账，对账结果驱动卡片回到开放', async () => {
    const h = await setup();
    await seed(surface('uncertain'), operation('commit', 'unknown'), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(h.executed).toEqual([]);
    expect(h.reconciled).toEqual([OPERATION]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'failed', statusVersion: 3 });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('open');
  });

  it('结果未知的 agent 投递按消息 ID 核对：已进日志不再投递，哪儿都没有才补投', async () => {
    const inLog = await setup();
    await seed(surface('open'), operation('analyze', 'unknown', { message: MESSAGE }), task(NOW - 1));
    inLog.agent.log.add(MESSAGE.id);
    await inLog.host.lifecycle.reconcile();
    expect(inLog.agent.delivered).toBe(0);
    expect((await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION)))?.status).toBe('succeeded');

    const lost = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }), task(NOW - 1));
    lost.agent.log.add(MESSAGE.id);
    await lost.host.lifecycle.reconcile();
    expect(lost.agent.delivered).toBe(0);

    const nowhere = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }), null);
    await nowhere.host.lifecycle.reconcile();
    expect(nowhere.agent.delivered).toBe(1);
    expect(nowhere.agent.inbox.has(MESSAGE.id)).toBe(true);
  });

  it('受理时没有冻结投递消息的 agent 操作按失败处理', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', null), task(null));
    await h.host.lifecycle.runOutbox();
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'failed', receipt: { code: 'HOST_UNAVAILABLE' } });
  });

  it('租约内的任务不会被恢复流程再次领取', async () => {
    const h = await setup();
    await seed(surface(), operation('commit', 'pending'), task(clock + 60_000));
    await h.host.lifecycle.reconcile();
    expect(h.executed).toEqual([]);
  });
});

describe('到期与未发布清理', () => {
  const context = (): CommandContext => ({ callId: CALL, rootCallId: undefined, toolName: PRESENT_TOOL, sessionId: SESSION, sessionIsSubagent: false, signal: undefined });

  it('待核对的创建超过上限后删除卡片并把锚点记为失败', async () => {
    const h = await setup();
    const receipt = await h.host.sink.accept(
      {
        tool: PRESENT_TOOL,
        args: {
          title: '选择对比范围',
          summary: '选择时间范围后继续分析。',
          view: {
            modes: ['inline', 'fullscreen'],
            root: 'main',
            components: [
              { id: 'main', type: 'Stack', children: ['period', 'go'] },
              { id: 'period', type: 'Choice', label: '时间范围', bind: '/period', writable: 'user', options: [{ value: '7d', label: '近七天' }] },
              { id: 'go', type: 'Button', label: '继续分析', actionId: 'analyze' },
            ],
            actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
          },
          data: { period: '7d' },
        },
      },
      context(),
    );
    clock += PENDING_PUBLISH_TIMEOUT_MS;
    await h.host.lifecycle.cleanupExpired();
    expect(await read((tx) => tx.getSurface(SCOPE, receipt.surfaceId))).toBeNull();
    expect((await read((tx) => tx.getAnchorByCall(SCOPE, CALL)))?.publication).toBe('failed');
  });

  it('读不续期：到期只改状态，到期时刻不变', async () => {
    const h = await setup();
    const expiring = { ...surface('open'), expiresAt: NOW + 5_000 };
    await seed(expiring, operation('notify', 'failed'), null);
    clock += 6_000;
    await h.host.lifecycle.cleanupExpired();
    const after = await read((tx) => tx.getSurface(SCOPE, 'sf_1'));
    expect(after).toMatchObject({ status: 'expired', expiresAt: NOW + 5_000, revision: 3 });
    expect(h.events.map((event) => event.type)).toEqual(['ui_closed']);
  });
});
