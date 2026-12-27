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
import { OperationLifecycle } from '../src/host/lifecycle.js';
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
  /** 投递尝试次数：抛错的尝试也计入。 */
  attempts = 0;
  /** 投递时抛出该错误，模拟投递结果未知。 */
  failWith: Error | null = null;
  /** 只读核对时的钩子：用来模拟核对期间发生的并发写入。 */
  onProbe: (() => void) | null = null;
  /** 只读核对的次数：核对会读收件箱与会话日志，不投递任何消息。 */
  probes = 0;
  inboxHas(messageId: string): boolean {
    this.probes += 1;
    this.onProbe?.();
    return this.inbox.has(messageId);
  }
  logHasMessage(messageId: string): boolean {
    this.probes += 1;
    this.onProbe?.();
    return this.log.has(messageId);
  }
  deliver(message: DeliveryMessage): void {
    this.attempts += 1;
    if (this.failWith !== null) throw this.failWith;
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

async function setup(
  result: ProviderResult = { status: 'succeeded', receipt: { ok: true } },
  options: { agentOnline?: boolean } = {},
): Promise<Harness> {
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
    deliveryTarget: (sessionId) => (options.agentOnline !== false && sessionId === SESSION ? agent : undefined),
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

function operation(
  actionId: string,
  status: OperationRecord['status'],
  delivery: Record<string, unknown> | null = null,
  requestDigest = 'd',
): OperationRecord {
  return {
    scope: SCOPE,
    surfaceId: 'sf_1',
    operationId: OPERATION,
    actionId,
    kind: actionId === 'analyze' ? 'agent' : 'tool',
    baseRevision: 2,
    requestDigest,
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

/** 旧算法摘要：没有版本前缀，永远不是首次投递候选。 */
const LEGACY_DIGEST = 'a'.repeat(64);
/** 带版本摘要：`jcs-v1:` 加 43 个 Base64URL 字符，严格解码恰为 32 字节。 */
const VERSIONED_DIGEST = `jcs-v1:${Buffer.alloc(32, 0).toString('base64url')}`;

/** 摘要变体：逐个不合格的写法，领取、预留与投递都必须为零。 */
const DIGEST_VARIANTS: ReadonlyArray<{ name: string; digest: string }> = [
  { name: '无版本前缀', digest: LEGACY_DIGEST },
  { name: '未知前缀', digest: `jcs-v2:${'A'.repeat(43)}` },
  { name: '含非法字符', digest: `jcs-v1:${'A'.repeat(42)}+` },
  { name: '42 个字符', digest: `jcs-v1:${'A'.repeat(42)}` },
  { name: '44 个字符', digest: `jcs-v1:${'A'.repeat(44)}` },
  { name: '非法尾部比特', digest: `jcs-v1:${'A'.repeat(42)}B` },
  { name: '截断', digest: `jcs-v1:${'A'.repeat(20)}` },
  { name: '整体损坏', digest: `jcs-v1:${'A'.repeat(20)}=` },
];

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

describe('逐项结果的权威结算', () => {
  it('混合逐项：成功与失败并存时权威状态是部分，卡片落到部分', async () => {
    const h = await setup({
      status: 'succeeded',
      receipt: { ok: true },
      items: [
        { id: 'i1', status: 'succeeded' },
        { id: 'i2', status: 'failed' },
      ],
    });
    await seed(surface(), operation('commit', 'pending'), task(null));
    await h.host.lifecycle.runOutbox();
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'partial',
      statusVersion: 2,
      items: [
        { id: 'i1', status: 'succeeded' },
        { id: 'i2', status: 'failed' },
      ],
    });
    expect(await read((tx) => tx.getSurface(SCOPE, 'sf_1'))).toMatchObject({ status: 'partial', revision: 3 });
  });

  it('逐项里有未知：权威状态是未知，卡片进入待核对', async () => {
    const h = await setup({
      status: 'succeeded',
      receipt: { ok: true },
      items: [
        { id: 'i1', status: 'succeeded' },
        { id: 'i2', status: 'unknown' },
      ],
    });
    await seed(surface(), operation('commit', 'pending'), task(null));
    await h.host.lifecycle.runOutbox();
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      errorCode: 'OUTCOME_UNKNOWN',
      items: [
        { id: 'i1', status: 'succeeded' },
        { id: 'i2', status: 'unknown' },
      ],
    });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('uncertain');
  });

  it('逐项显式为空：权威状态是失败，卡片回到开放', async () => {
    const h = await setup({ status: 'succeeded', receipt: { ok: true }, items: [] });
    await seed(surface(), operation('commit', 'pending'), task(null));
    await h.host.lifecycle.runOutbox();
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'failed' });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('open');
  });

  it('没有逐项结果时顶层状态仍是权威', async () => {
    const h = await setup({ status: 'succeeded', receipt: { ok: true } });
    await seed(surface(), operation('commit', 'pending'), task(null));
    await h.host.lifecycle.runOutbox();
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'succeeded',
      statusVersion: 2,
    });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('submitted');
  });

  it('恢复时逐项证据优先：顶层未知但逐项已成功，按逐项汇总结算且不补做', async () => {
    const h = await setup();
    const executed: string[] = [];
    h.host.providers.registerProvider({
      providerId: 'erp2',
      bindings: [{ ...TERMINAL, actionId: 'commit2', providerId: 'erp2' }],
      port: {
        async execute(context) {
          executed.push(context.downstreamRequestId);
          return { status: 'unknown' };
        },
        async reconcile() {
          return { status: 'unknown', items: [{ id: 'i1', status: 'succeeded' }] };
        },
      },
    });
    await seed(surface('uncertain'), operation('commit2', 'unknown'), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(executed).toEqual([]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'succeeded',
      statusVersion: 3,
      items: [{ id: 'i1', status: 'succeeded' }],
    });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('submitted');
  });

  it('恢复时逐项里有未知：状态保持未知，逐项证据写回账本且不发重复通知', async () => {
    const h = await setup();
    h.host.providers.registerProvider({
      providerId: 'erp2',
      bindings: [{ ...TERMINAL, actionId: 'commit2', providerId: 'erp2' }],
      port: {
        async execute() {
          return { status: 'unknown' };
        },
        async reconcile() {
          return { status: 'unknown', items: [{ id: 'i1', status: 'succeeded' }, { id: 'i2', status: 'unknown' }] };
        },
      },
    });
    await seed(surface('uncertain'), operation('commit2', 'unknown'), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      statusVersion: 2,
      items: [
        { id: 'i1', status: 'succeeded' },
        { id: 'i2', status: 'unknown' },
      ],
    });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('uncertain');
    // 只有内部逐项证据变化：不发公开回执通知，也不递增版本
    expect(h.events).toEqual([]);
  });

  it('恢复时公开回执正文确有变化：递增状态版本让控制器认到新正文', async () => {
    const h = await setup();
    h.host.providers.registerProvider({
      providerId: 'erp3',
      bindings: [{ ...TERMINAL, actionId: 'commit3', providerId: 'erp3' }],
      port: {
        async execute() {
          return { status: 'unknown' };
        },
        async reconcile() {
          return { status: 'unknown', receipt: { applied: false }, items: [{ id: 'i1', status: 'unknown' }] };
        },
      },
    });
    await seed(surface('uncertain'), operation('commit3', 'unknown'), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      statusVersion: 3,
      receipt: { applied: false },
    });
    expect(h.events).toEqual([
      { type: 'ui_operation', surfaceId: 'sf_1', revision: 2, operationId: OPERATION, statusVersion: 3 },
    ]);
  });
});

describe('首次执行前的会话复核', () => {
  /** 查证用提供方：对账只按原操作号查，判定不了时保持未知。 */
  function verifyingProvider(h: Harness, verdict: ProviderResult): { calls: string[] } {
    const calls: string[] = [];
    h.host.providers.registerProvider({
      providerId: 'erp2',
      bindings: [{ ...TERMINAL, actionId: 'commit2', providerId: 'erp2' }],
      port: {
        async execute(context) {
          calls.push(`execute:${context.downstreamRequestId}`);
          return { status: 'succeeded', receipt: { applied: true } };
        },
        async reconcile(context) {
          calls.push(`reconcile:${context.downstreamRequestId}`);
          return verdict;
        },
      },
    });
    return { calls };
  }
  it('会话失权：固定 tool 不再执行，操作按失权失败', async () => {
    const h = await setup();
    const checked: string[] = [];
    const lifecycle = new OperationLifecycle(h.host.service.context, {
      sessionVisible: async (sessionId) => {
        checked.push(sessionId);
        return false;
      },
    });
    await seed(surface(), operation('commit', 'pending'), task(null));
    await lifecycle.runOutbox();
    expect(checked).toEqual([SESSION]);
    expect(h.executed).toEqual([]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'failed',
      errorCode: 'ACCESS_DENIED',
    });
  });

  it('会话失权：agent 消息不再投递', async () => {
    const h = await setup();
    const lifecycle = new OperationLifecycle(h.host.service.context, { sessionVisible: async () => false });
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, VERSIONED_DIGEST), task(null));
    await lifecycle.runOutbox();
    expect(h.agent.attempts).toBe(0);
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'failed',
      errorCode: 'ACCESS_DENIED',
    });
  });

  it('已在途的未知投递：失权后仍只读核对，不投递也不改状态', async () => {
    const h = await setup();
    const lifecycle = new OperationLifecycle(h.host.service.context, { sessionVisible: async () => false });
    await seed(surface('open'), operation('analyze', 'unknown', { message: MESSAGE }, VERSIONED_DIGEST), task(NOW - 1));
    await lifecycle.reconcile();
    expect(h.agent.attempts).toBe(0);
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      statusVersion: 2,
    });
  });

  it('已在途的未知业务动作：失权后仍按原操作号对账，不重发', async () => {
    const h = await setup();
    const lifecycle = new OperationLifecycle(h.host.service.context, { sessionVisible: async () => false });
    await seed(surface('uncertain'), operation('commit', 'unknown'), task(NOW - 1));
    await lifecycle.reconcile();
    expect(h.executed).toEqual([]);
    expect(h.reconciled).toEqual([OPERATION]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'failed',
      statusVersion: 3,
    });
  });

  it('过期重领的固定 tool：只按原号查证，不执行也不重发', async () => {
    const h = await setup();
    const { calls } = verifyingProvider(h, { status: 'unknown', receipt: { code: 'OUTCOME_UNKNOWN' } });
    const lifecycle = new OperationLifecycle(h.host.service.context, { sessionVisible: async () => false });
    // 领取过且租约已过期：前一持有人可能已经执行
    await seed(surface(), operation('commit2', 'pending'), task(NOW - 1));
    await lifecycle.runOutbox();
    expect(calls).toEqual([`reconcile:${OPERATION}`]);
    expect(h.executed).toEqual([]);
    // 判定不了就保持未知：卡片留在待核对，不因失权重开
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      errorCode: 'OUTCOME_UNKNOWN',
    });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('uncertain');
  });

  it('过期重领的 agent 投递：失权时不投递也不判定失败，等只读核对', async () => {
    const h = await setup();
    const lifecycle = new OperationLifecycle(h.host.service.context, { sessionVisible: async () => false });
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, VERSIONED_DIGEST), task(NOW - 1));
    await lifecycle.runOutbox();
    expect(h.agent.attempts).toBe(0);
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      errorCode: 'OUTCOME_UNKNOWN',
    });
    // 已可能发出的投递只按原号核对：命中日志即结算成功，仍不重发
    h.agent.log.add(MESSAGE.id);
    await lifecycle.reconcile();
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'succeeded',
      statusVersion: 3,
    });
  });

  it('复核不可用：首次领取直接拒绝，过期重领只按原号查证', async () => {
    const first = await setup();
    const firstLifecycle = new OperationLifecycle(first.host.service.context, {
      sessionVisible: async () => {
        throw new Error('授权服务不可用');
      },
    });
    await seed(surface(), operation('commit', 'pending'), task(null));
    await firstLifecycle.runOutbox();
    expect(first.executed).toEqual([]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'failed',
      errorCode: 'HOST_UNAVAILABLE',
    });

    const again = await setup();
    const { calls } = verifyingProvider(again, { status: 'unknown', receipt: { code: 'OUTCOME_UNKNOWN' } });
    const againLifecycle = new OperationLifecycle(again.host.service.context, {
      sessionVisible: async () => {
        throw new Error('授权服务不可用');
      },
    });
    await seed(surface(), operation('commit2', 'pending'), task(NOW - 1));
    await againLifecycle.runOutbox();
    expect(again.executed).toEqual([]);
    expect(calls).toEqual([`reconcile:${OPERATION}`]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      errorCode: 'OUTCOME_UNKNOWN',
    });
  });

  it('崩溃窗口：首次执行下游已受理但未写回，仍有授权的重领只查证不重复执行', async () => {
    const h = await setup();
    const { calls } = verifyingProvider(h, { status: 'succeeded', receipt: { applied: true } });
    const lifecycle = new OperationLifecycle(h.host.service.context, { sessionVisible: async () => true });
    await seed(surface(), operation('commit2', 'pending'), task(null));
    if (store === null) throw new Error('存储未打开');
    // 模拟崩溃：下游已受理，但写回事务失败，什么都没落库
    const original = store.transaction.bind(store);
    let crashed = false;
    store.transaction = ((...args: Parameters<typeof original>) => {
      if (calls.length > 0 && !crashed) {
        crashed = true;
        throw new Error('崩溃：写回失败');
      }
      return original(...args);
    }) as typeof store.transaction;
    await expect(lifecycle.runOutbox()).rejects.toThrow('崩溃');
    expect(calls).toEqual([`execute:${OPERATION}`]);
    // 崩溃后操作仍是待执行，任务仍被持有
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'pending', statusVersion: 1 });
    expect(await read((tx) => tx.getOutboxTask(task(null)))).toMatchObject({ attempt: 1, claimEpoch: 1, completedAt: null });
    // 租约过期后重领：授权仍在，但只按原号查证，不再执行
    clock += 60_001;
    await lifecycle.runOutbox();
    expect(calls).toEqual([`execute:${OPERATION}`, `reconcile:${OPERATION}`]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'succeeded',
      statusVersion: 2,
      receipt: { applied: true },
    });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('submitted');
  });
});

describe('崩溃恢复', () => {
  it('幂等下游的待执行操作在租约过期后不补做，只按原操作号查证', async () => {
    const h = await setup();
    await seed(surface(), operation('commit', 'pending'), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(h.executed).toEqual([]);
    expect(h.reconciled).toEqual([OPERATION]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'failed',
      statusVersion: 2,
      receipt: { applied: false },
    });
    expect((await read((tx) => tx.getSurface(SCOPE, 'sf_1')))?.status).toBe('open');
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

  it('结果未知的 agent 投递只读核对：已进日志按 reconcile_ok 结算，哪儿都没有就不重投', async () => {
    const inLog = await setup();
    await seed(surface('open'), operation('analyze', 'unknown', { message: MESSAGE }, VERSIONED_DIGEST), task(NOW - 1));
    inLog.agent.log.add(MESSAGE.id);
    await inLog.host.lifecycle.reconcile();
    expect(inLog.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'succeeded', statusVersion: 3 });

    const nowhere = await setup();
    await seed(surface('open'), operation('analyze', 'unknown', { message: MESSAGE }, VERSIONED_DIGEST), task(NOW - 1));
    await nowhere.host.lifecycle.reconcile();
    expect(nowhere.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'unknown', statusVersion: 2 });
  });

  it('预留投递后崩溃且启动时没有活 Agent：会话日志里的那条 user/message 才是结算证据', async () => {
    const h = await setup(undefined, { agentOnline: false });
    const pendingOperation = 'op_000000000000000000000002';
    // 崩溃时的状态：预留已完成、outbox 已完成、操作停在 unknown
    await seed(surface('open'), operation('analyze', 'unknown', { message: MESSAGE }, VERSIONED_DIGEST), { ...task(null), completedAt: NOW });
    // 启动时没有活 Agent，也没有待核对的建卡：恢复既不投递也不结算
    await h.host.lifecycle.reconcile();
    expect(h.agent.attempts).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'unknown', statusVersion: 2 });

    // 离线期间受理的另一条记录：它的消息 ID 不在日志里，对账不能把它当成已投递
    if (store === null) throw new Error('存储未打开');
    await store.transaction(async (tx) => {
      tx.putOperation({
        ...operation('analyze', 'pending', { message: { ...MESSAGE, id: deliveryMessageId(pendingOperation) } }, VERSIONED_DIGEST),
        operationId: pendingOperation,
      });
    });

    const wrongMessage = { seq: 1, type: 'user/message', data: { id: 'msg-not-ours', role: 'user', content: [{ type: 'text', text: '继续' }] } };
    const ourMessage = { seq: 2, type: 'user/message', data: { id: MESSAGE.id, role: 'user', content: [{ type: 'text', text: '继续' }] } };

    // 日志里只有别的消息 ID：不是证据，保持待核
    await h.host.lifecycle.reconcileSession({ id: SESSION, events: () => [wrongMessage] });
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'unknown', statusVersion: 2 });

    // 别的会话带着同一条日志过来：不跨会话结算
    await h.host.lifecycle.reconcileSession({ id: 'session-other', events: () => [wrongMessage, ourMessage] });
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'unknown', statusVersion: 2 });

    // 本会话的日志里出现受理时冻结的那条 user/message：结算成功
    await h.host.lifecycle.reconcileSession({ id: SESSION, events: () => [wrongMessage, ourMessage] });
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'succeeded',
      statusVersion: 3,
      receipt: { delivered: true, messageId: MESSAGE.id },
    });

    // 重复通知：不再结算一次
    await h.host.lifecycle.reconcileSession({ id: SESSION, events: () => [wrongMessage, ourMessage] });
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'succeeded', statusVersion: 3 });
    // 未匹配的 pending 记录：不投递也不结算
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', pendingOperation))).toMatchObject({ status: 'pending', statusVersion: 1 });
    expect(h.agent.attempts).toBe(0);
    expect(h.agent.delivered).toBe(0);
    expect(h.executed).toEqual([]);
    expect(h.reconciled).toEqual([]);
    expect(h.events).toEqual([
      { type: 'ui_operation', surfaceId: 'sf_1', revision: 2, operationId: OPERATION, statusVersion: 3 },
    ]);
  });

  it('受理时没有冻结投递消息的 agent 操作按失败处理', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', null, VERSIONED_DIGEST), task(null));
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

describe('版本门控与 legacy 恢复', () => {
  it.each(DIGEST_VARIANTS)('摘要不合格（$name）：active outbox 上零领取、零预留、零投递', async (variant) => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, variant.digest), task(null));
    await h.host.lifecycle.runOutbox();
    expect(h.agent.delivered).toBe(0);
    // 零领取：任务没被领取，租约与 attempt 都不动
    expect(await read((tx) => tx.getOutboxTask(task(null)))).toMatchObject({ attempt: 0, claimEpoch: 0, claimUntil: null, completedAt: null });
    // 零预留：操作既没被预留也没被结算
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'pending', statusVersion: 1 });
  });

  it.each(DIGEST_VARIANTS)('摘要不合格（$name）：恢复与对账路径上零 enqueue、零投递、零状态推进', async (variant) => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, variant.digest), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOutboxTask(task(NOW - 1)))).toMatchObject({ attempt: 1, claimEpoch: 1, completedAt: null });
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'pending', statusVersion: 1 });
  });

  it('摘要不合格的 pending 仍被列为待核：listRecoverable 的公共语义不变', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, LEGACY_DIGEST), task(null));
    expect(store?.listRecoverable(NOW).map((item) => item.operationId)).toContain(OPERATION);
    await h.host.lifecycle.reconcile();
    // 只读核对发生了，但没有任何状态推进
    expect(h.agent.probes).toBeGreaterThan(0);
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'pending', statusVersion: 1 });
  });

  it('摘要不合格的 unknown 没有入队证据：只读核对后保持待核', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'unknown', { message: MESSAGE }, LEGACY_DIGEST), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(h.agent.probes).toBeGreaterThan(0);
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'unknown', statusVersion: 2 });
  });

  it('摘要不合格的 pending 有入队证据：可结算旧记录，不投递', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, LEGACY_DIGEST), task(NOW - 1));
    h.agent.log.add(MESSAGE.id);
    await h.host.lifecycle.reconcile();
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'succeeded',
      statusVersion: 2,
      receipt: { delivered: true, messageId: MESSAGE.id },
    });
  });

  it('摘要不合格的 pending 没有入队证据：保持待核，不结算', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, LEGACY_DIGEST), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'pending', statusVersion: 1 });
  });

  it('投递在预留之后抛错：记录保持 unknown，回执保留失败原因，并通知浏览器', async () => {
    const h = await setup();
    h.agent.failWith = new Error('会话已关闭');
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, VERSIONED_DIGEST), task(null));
    await h.host.lifecycle.runOutbox();
    expect(h.agent.attempts).toBe(1);
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'unknown',
      statusVersion: 2,
      errorCode: 'OUTCOME_UNKNOWN',
      receipt: { reason: '会话已关闭' },
    });
    expect(h.events).toEqual([
      { type: 'ui_operation', surfaceId: 'sf_1', revision: 2, operationId: OPERATION, statusVersion: 2 },
    ]);
    // 未知结果不再自动重投
    await h.host.lifecycle.reconcile();
    expect(h.agent.attempts).toBe(1);
  });

  it('核对期间操作已被改为 unknown：预留的条件更新落败，不投递', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, VERSIONED_DIGEST), task(null));
    h.agent.onProbe = () => {
      h.agent.onProbe = null;
      void store?.transaction(async (tx) => {
        const current = tx.getOperation(SCOPE, 'sf_1', OPERATION);
        if (current === null) return;
        tx.updateOperation(SCOPE, 'sf_1', OPERATION, current.statusVersion, {
          ...current,
          status: 'unknown',
          statusVersion: current.statusVersion + 1,
          errorCode: 'OUTCOME_UNKNOWN',
        });
      });
    };
    await h.host.lifecycle.runOutbox();
    expect(h.agent.attempts).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'unknown', statusVersion: 2 });
  });

  it('被门控拦下的行不占领取名额：limit 为 1 时仍领到合格记录', async () => {
    await setup();
    const legacy = operation('analyze', 'pending', { message: MESSAGE }, LEGACY_DIGEST);
    const second = { ...legacy, operationId: 'op_000000000000000000000002' };
    const qualified = { ...legacy, operationId: 'op_000000000000000000000003', requestDigest: VERSIONED_DIGEST };
    await seed(surface('open'), legacy, task(null));
    if (store === null) throw new Error('存储未打开');
    await store.transaction(async (tx) => {
      tx.putOperation(second);
      tx.enqueueOutbox({ ...task(null), operationId: second.operationId });
      tx.putOperation(qualified);
      tx.enqueueOutbox({ ...task(null), operationId: qualified.operationId });
    });
    const claimed = await store.claimOutbox(1, NOW);
    expect(claimed.map((item) => item.operationId)).toEqual([qualified.operationId]);
  });

  it('带版本摘要的 pending 在租约过期后只恢复一次', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, VERSIONED_DIGEST), task(NOW - 1));
    await h.host.lifecycle.reconcile();
    expect(h.agent.delivered).toBe(1);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'succeeded', statusVersion: 3 });
  });

  it('带版本摘要的 agent 操作只投递一次：预留唯一，结果经 reconcile_ok 结算', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, VERSIONED_DIGEST), task(null));
    await Promise.all([h.host.lifecycle.runOutbox(), new OperationLifecycle(h.host.service.context).runOutbox()]);
    expect(h.agent.delivered).toBe(1);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'succeeded', statusVersion: 3 });
    expect(await read((tx) => tx.getOutboxTask(task(null)))).toMatchObject({ attempt: 1, claimEpoch: 1, completedAt: NOW });
  });

  it('同键重放不会产生第二次投递', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'pending', { message: MESSAGE }, VERSIONED_DIGEST), task(null));
    await h.host.lifecycle.runOutbox();
    await h.host.lifecycle.runOutbox();
    await h.host.lifecycle.reconcile();
    expect(h.agent.delivered).toBe(1);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'succeeded', statusVersion: 3 });
  });

  it('预留后崩溃：unknown 的记录只读核对，不再投递也不改状态', async () => {
    const h = await setup();
    await seed(surface('open'), operation('analyze', 'unknown', { message: MESSAGE }, VERSIONED_DIGEST), { ...task(null), completedAt: NOW });
    await h.host.lifecycle.reconcile();
    expect(h.agent.delivered).toBe(0);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'unknown', statusVersion: 2 });
  });

  it('tool 动作不受版本门控影响：旧摘要照常执行与对账', async () => {
    const h = await setup();
    await seed(surface(), operation('commit', 'pending', null, LEGACY_DIGEST), task(null));
    await h.host.lifecycle.reconcile();
    expect(h.executed).toEqual([OPERATION]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({ status: 'succeeded' });
  });

  it('旧摘要的待执行 tool 操作：首次领取失权直接拒绝，过期重领只按原号查证', async () => {
    const first = await setup();
    const firstLifecycle = new OperationLifecycle(first.host.service.context, { sessionVisible: async () => false });
    await seed(surface(), operation('commit', 'pending', null, LEGACY_DIGEST), task(null));
    await firstLifecycle.reconcile();
    expect(first.executed).toEqual([]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'failed',
      errorCode: 'ACCESS_DENIED',
    });

    const again = await setup();
    const againLifecycle = new OperationLifecycle(again.host.service.context, { sessionVisible: async () => false });
    await seed(surface(), operation('commit', 'pending', null, LEGACY_DIGEST), task(NOW - 1));
    await againLifecycle.reconcile();
    expect(again.executed).toEqual([]);
    expect(again.reconciled).toEqual([OPERATION]);
    expect(await read((tx) => tx.getOperation(SCOPE, 'sf_1', OPERATION))).toMatchObject({
      status: 'failed',
      receipt: { applied: false },
    });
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
