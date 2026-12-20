/**
 * 动作客户端的行为用例（P03c）。
 *
 * 视图的唯一入口：把「用户点了一个动作」变成「控制器先落库草稿，再经宿主分派，再把回执并回卡片」。
 * 用内存假端口（记录 dispatch 调用、可注入失败与延迟）配真实 SurfaceController；
 * 断言它只调用 flush、dispatch、handleHostError、applyReceipt，从不直接调用 port.save。
 */
import { describe, expect, it } from 'vitest';
import type {
  ActionDescriptor,
  ActionRequest,
  Confirmation,
  DispatchIntent,
  HostEvent,
  HostPort,
  IUIError,
  Mutation,
  Receipt,
  SurfaceSnapshot,
} from '@iui/protocol';
import {
  ActionClient,
  SurfaceController,
  type ActionClientOptions,
  type ControllerOptions,
  type UnavailableReason,
} from '../src/index.js';
import { baseSnapshot, deepCopy, initialData } from './controller-host.js';

const OPERATION_ID = 'op_0123456789abcdef01234567';
const OTHER_OPERATION_ID = 'op_ffffffffffffffffffffffff';
const CONFIRM_REF = 'confirm_0123456789abcdef01234567';

/** 可脚本化的宿主替身：记录调用，save 的放行与失败、dispatch 的结果与失败由用例注入。 */
class RecordingPort implements HostPort {
  readonly dispatchCalls: Array<{ surfaceId: string; intent: DispatchIntent }> = [];
  readonly saveCalls: Mutation[] = [];
  readonly loadCalls: string[] = [];
  readonly operationCalls: string[] = [];
  nextOperation: Receipt | null = null;
  /** 首次 save 被调用时兑现，用例据此等到保存在途。 */
  readonly saveStarted = Promise.withResolvers<void>();
  /** 非 null 时 save 以它失败。 */
  saveError: IUIError | null = null;
  /** 非 null 时 save 先等它再返回新快照。 */
  saveGate: Promise<void> | null = null;
  /** 非 null 时决定 dispatch 的结果；null 时按阶段给出规范的确认或回执。 */
  nextDispatch: ((intent: DispatchIntent) => Promise<Confirmation | Receipt>) | null = null;
  snapshot: SurfaceSnapshot;
  private readonly listeners = new Set<(event: HostEvent) => void>();

  constructor(snapshot: SurfaceSnapshot) {
    this.snapshot = deepCopy(snapshot);
  }

  load(surfaceId: string): Promise<SurfaceSnapshot> {
    this.loadCalls.push(surfaceId);
    return Promise.resolve(deepCopy(this.snapshot));
  }

  async save(surfaceId: string, mutation: Mutation): Promise<SurfaceSnapshot> {
    this.saveCalls.push(deepCopy(mutation));
    this.saveStarted.resolve();
    if (this.saveGate !== null) await this.saveGate;
    if (this.saveError !== null) throw this.saveError;
    const next = deepCopy(this.snapshot);
    next.revision += 1;
    for (const change of mutation.changes) {
      if (change.op === 'set') {
        const segments = change.path.slice(1).split('/');
        let target: Record<string, unknown> = next.data;
        for (const segment of segments.slice(0, -1)) {
          target = target[segment] as Record<string, unknown>;
        }
        target[segments[segments.length - 1] ?? ''] = change.value;
      }
    }
    if (next.validation !== undefined) next.validation = { ...next.validation, dataRevision: next.revision };
    this.snapshot = next;
    void surfaceId;
    return deepCopy(next);
  }

  dispatch(surfaceId: string, intent: DispatchIntent): Promise<Confirmation | Receipt> {
    this.dispatchCalls.push({ surfaceId, intent: deepCopy(intent) });
    if (this.nextDispatch !== null) return this.nextDispatch(deepCopy(intent));
    if (intent.phase === 'prepare') {
      return Promise.resolve({
        actionId: intent.actionId,
        revision: intent.baseRevision,
        summary: `将发送 ${intent.actionId}`,
        issues: [],
        warnings: [],
        confirmationRef: null,
        confirmationExpiresAt: null,
      });
    }
    return Promise.resolve({
      operationId: intent.operationId ?? OPERATION_ID,
      actionId: intent.actionId,
      status: 'succeeded',
      statusVersion: 1,
      revision: intent.baseRevision,
    });
  }

  getOperation(surfaceId: string, operationId: string): Promise<Receipt> {
    this.operationCalls.push(operationId);
    return Promise.resolve(this.nextOperation ?? {
      operationId,
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 1,
      revision: this.snapshot.revision,
    });
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  pickFile(): Promise<[]> {
    return Promise.resolve([]);
  }

  openFile(): Promise<void> {
    return Promise.resolve();
  }
}

const ANALYZE: ActionDescriptor = {
  id: 'analyze',
  kind: 'agent',
  read: ['/note'],
  prepare: 'none',
  executable: true,
  terminal: false,
};
const COMMIT: ActionDescriptor = {
  id: 'commit',
  kind: 'tool',
  read: ['/note'],
  prepare: 'required',
  executable: true,
  terminal: true,
};
const EXPAND: ActionDescriptor = { id: 'expand', kind: 'local', prepare: 'none', executable: true, terminal: false };

function snapshotWith(actions: ActionDescriptor[], overrides: Partial<SurfaceSnapshot> = {}): SurfaceSnapshot {
  const snapshot = baseSnapshot();
  snapshot.actions = actions.map((action) => ({ ...action }));
  const view = snapshot.view;
  if (view.template !== undefined) throw new Error('夹具的基线视图应当是内联视图');
  const requests: ActionRequest[] = actions.map((action) => ({
    id: action.id,
    kind: action.kind,
    ...(action.read === undefined ? {} : { read: [...action.read] }),
  }));
  snapshot.view = { modes: view.modes, root: view.root, components: view.components, actions: requests };
  return Object.assign(snapshot, overrides);
}

function setup(
  actions: ActionDescriptor[] = [ANALYZE],
  overrides: Partial<SurfaceSnapshot> = {},
  options: Partial<ActionClientOptions> = {},
): { port: RecordingPort; controller: SurfaceController; client: ActionClient } {
  const snapshot = snapshotWith(actions, overrides);
  const port = new RecordingPort(snapshot);
  const controllerOptions: ControllerOptions = {
    initialData: initialData(),
    // 用例不依赖合并保存的计时器：需要时由客户端的 flush 立即发送
    schedule: () => () => undefined,
  };
  const controller = new SurfaceController(port, deepCopy(snapshot), controllerOptions);
  const client = new ActionClient({ port, controller, ...options });
  return { port, controller, client };
}

function failure(code: IUIError['code'], message: string): IUIError {
  return { code, message };
}

function receipt(operationId: string, status: Receipt['status'], statusVersion: number, actionId = 'analyze'): Receipt {
  return { operationId, actionId, status, statusVersion, revision: 7 };
}

function reasonOf(item: { available: boolean; reason?: UnavailableReason | 'unknown' }): string {
  return item.available ? 'available' : (item.reason ?? 'unknown');
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

describe('可用性', () => {
  it('按 snapshot.actions 的原顺序逐个判定，可用的带描述符与确认要求', () => {
    const { client } = setup([ANALYZE, COMMIT, EXPAND]);
    const listed = client.list();
    expect(listed.map((item) => item.descriptor.id)).toEqual(['analyze', 'commit', 'expand']);
    expect(listed.every((item) => item.available)).toBe(true);
    const flags = listed.map((item) => (item.available ? item.requiresConfirmation : null));
    expect(flags).toEqual([false, true, false]);
  });

  it('不可执行与白名单外的本地动作各有原因', () => {
    const frozen: ActionDescriptor = { ...ANALYZE, executable: false };
    const rogue: ActionDescriptor = { ...EXPAND, id: 'wipe' };
    const { client } = setup([frozen, rogue]);
    const reasons = client.list().map(reasonOf);
    expect(reasons).toEqual(['not-executable', 'local-not-allowed']);
  });

  it('非 open 状态报 read-only', () => {
    for (const status of ['submitting', 'uncertain', 'submitted', 'partial', 'closed', 'expired'] as const) {
      const { client } = setup([ANALYZE], { status });
      expect(client.list().map(reasonOf)).toEqual(['read-only']);
    }
  });

  it('撤权后动作清单随私有内容清空，canRun 一律报 unknown', async () => {
    const harness = setup();
    harness.port.nextDispatch = () => Promise.reject(failure('ACCESS_DENIED', '无权访问'));
    await harness.client.prepare('analyze');
    expect(harness.client.list()).toEqual([]);
    expect(harness.client.canRun('analyze')).toEqual({ available: false, reason: 'unknown' });
  });

  it('冲突报 conflict', async () => {
    const harness = setup();
    harness.controller.edit('/note', '本地改');
    harness.port.saveError = failure('REVISION_CONFLICT', '版本落后');
    await harness.controller.flush();
    expect(harness.controller.conflict).not.toBeNull();
    expect(harness.client.list().map(reasonOf)).toEqual(['conflict']);
  });

  it('组合中报 composing，组合结束后恢复可用', () => {
    const harness = setup();
    harness.controller.beginComposition('/note');
    expect(harness.client.list().map(reasonOf)).toEqual(['composing']);
    harness.controller.endComposition('/note', '组合后');
    expect(harness.client.list().map(reasonOf)).toEqual(['available']);
  });

  it('优先级：不可执行 > 本地白名单 > 只读 > 冲突 > 组合中', async () => {
    const rogueFrozen: ActionDescriptor = { ...EXPAND, id: 'wipe', executable: false };
    expect(setup([rogueFrozen], { status: 'closed' }).client.list().map(reasonOf)).toEqual(['not-executable']);
    const rogue: ActionDescriptor = { ...EXPAND, id: 'wipe' };
    expect(setup([rogue], { status: 'closed' }).client.list().map(reasonOf)).toEqual(['local-not-allowed']);
    const closed = setup([ANALYZE], { status: 'closed' });
    closed.controller.beginComposition('/note');
    expect(closed.client.list().map(reasonOf)).toEqual(['read-only']);
    const conflicted = setup();
    conflicted.controller.edit('/note', '本地改');
    conflicted.port.saveError = failure('REVISION_CONFLICT', '版本落后');
    await conflicted.controller.flush();
    conflicted.controller.beginComposition('/note');
    expect(conflicted.client.list().map(reasonOf)).toEqual(['conflict']);
  });

  it('canRun：未知动作返回 unknown，已知动作与 list 的结论一致', () => {
    const { client } = setup([ANALYZE, EXPAND]);
    expect(client.canRun('missing')).toEqual({ available: false, reason: 'unknown' });
    expect(client.canRun('expand')).toMatchObject({ available: true, requiresConfirmation: false });
    expect(client.canRun('analyze')).toMatchObject({ available: true, requiresConfirmation: false });
  });
});

describe('prepare', () => {
  it('有未保存差量时先 flush：保存在途期间零 dispatch，完成后以新版本派发', async () => {
    const harness = setup();
    const gate = Promise.withResolvers<void>();
    harness.port.saveGate = gate.promise;
    harness.controller.edit('/note', '用户改过的备注');
    const preparing = harness.client.prepare('analyze');
    await harness.port.saveStarted.promise;
    expect(harness.port.saveCalls).toHaveLength(1);
    expect(harness.port.dispatchCalls).toHaveLength(0);
    gate.resolve();
    const result = await preparing;
    expect(result.ok).toBe(true);
    expect(harness.port.dispatchCalls).toHaveLength(1);
    expect(harness.port.dispatchCalls[0]?.surfaceId).toBe('sf_1');
    expect(harness.port.dispatchCalls[0]?.intent).toMatchObject({
      phase: 'prepare',
      actionId: 'analyze',
      baseRevision: 8,
      input: {},
    });
  });

  it('没有待发差量时不产生保存，直接以当前版本派发', async () => {
    const harness = setup();
    const result = await harness.client.prepare('analyze');
    expect(result.ok).toBe(true);
    expect(harness.port.saveCalls).toHaveLength(0);
    expect(harness.port.dispatchCalls[0]?.intent.baseRevision).toBe(7);
  });

  it('flush 遇到版本冲突时返回冲突且零 dispatch', async () => {
    const harness = setup();
    harness.controller.edit('/note', '本地改');
    harness.port.saveError = failure('REVISION_CONFLICT', '版本落后');
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });
    expect(harness.port.dispatchCalls).toHaveLength(0);
  });

  it('flush 结果不明时返回该错误且零 dispatch，差量仍未保存', async () => {
    const harness = setup();
    harness.controller.edit('/note', '本地改');
    harness.port.saveError = failure('TIMEOUT', '保存超时');
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(harness.port.dispatchCalls).toHaveLength(0);
    expect(harness.controller.unsaved).toBe(true);
  });

  it('成功时返回经复核的 Confirmation', async () => {
    const harness = setup();
    const confirmation: Confirmation = {
      actionId: 'analyze',
      revision: 7,
      summary: '将发送：/note=原始备注',
      issues: [],
      warnings: [{ severity: 'warning', message: '备注为空' }],
      confirmationRef: null,
      confirmationExpiresAt: null,
    };
    harness.port.nextDispatch = () => Promise.resolve(confirmation);
    expect(await harness.client.prepare('analyze')).toEqual({ ok: true, value: confirmation });
  });

  it('宿主返回非法确认时返回 INVALID_FIELD', async () => {
    const harness = setup();
    harness.port.nextDispatch = () =>
      Promise.resolve({
        actionId: 'analyze',
        revision: 7,
        issues: [],
        warnings: [],
        confirmationRef: null,
        confirmationExpiresAt: null,
      } as unknown as Confirmation);
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_FIELD' } });
  });

  it('宿主在 prepare 阶段返回 Receipt 时返回 INVALID_FIELD，且不并入回执', async () => {
    const harness = setup();
    harness.port.nextDispatch = () => Promise.resolve(receipt(OPERATION_ID, 'succeeded', 1));
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_FIELD' } });
    expect(harness.controller.snapshot.receipts ?? []).toEqual([]);
  });

  it('input 原样带入意图，调用方的输入对象不被修改', async () => {
    const harness = setup();
    const input = deepFreeze({ note: '补充说明', nested: deepFreeze({ a: [1, 2] }) });
    const result = await harness.client.prepare('analyze', input);
    expect(result.ok).toBe(true);
    expect(harness.port.dispatchCalls[0]?.intent.input).toEqual(input);
  });

  it('未给 input 时意图带空对象', async () => {
    const harness = setup();
    await harness.client.prepare('analyze');
    expect(harness.port.dispatchCalls[0]?.intent.input).toEqual({});
  });

  it('错误落地：ACCESS_DENIED 让控制器终止，各 getter 不回读私有内容', async () => {
    const harness = setup();
    harness.controller.edit('/note', '不应泄露的草稿');
    await harness.controller.flush();
    harness.port.nextDispatch = () => Promise.reject(failure('ACCESS_DENIED', '无权访问'));
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED', message: '无权访问' } });
    expect(harness.controller.revoked).toBe(true);
    expect(harness.controller.data).toEqual({});
    expect(harness.controller.snapshot.data).toEqual({});
    expect(harness.controller.snapshot.title).toBe('填单');
    expect(harness.port.dispatchCalls).toHaveLength(1);
  });

  it('错误落地：REVISION_CONFLICT 让控制器进入冲突并回源', async () => {
    const harness = setup();
    harness.port.nextDispatch = () => Promise.reject(failure('REVISION_CONFLICT', '版本落后'));
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });
    expect(harness.controller.conflict).not.toBeNull();
    expect(harness.port.loadCalls).toContain('sf_1');
  });

  it('错误落地：未知错误归一为 HOST_UNAVAILABLE 且状态不变', async () => {
    const harness = setup();
    harness.port.nextDispatch = () => Promise.reject(new Error('网络抖动'));
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'HOST_UNAVAILABLE', message: '网络抖动' } });
    expect(harness.controller.revoked).toBe(false);
    expect(harness.controller.conflict).toBeNull();
    expect(harness.controller.snapshot.status).toBe('open');
  });
});

describe('execute', () => {
  it('透传 operationId、confirmationRef、acknowledgedWarningIds', async () => {
    const harness = setup([COMMIT]);
    harness.port.nextDispatch = (intent) =>
      Promise.resolve(receipt(intent.operationId ?? '', 'pending', 1, intent.actionId));
    const result = await harness.client.execute('commit', {}, {
      operationId: OPERATION_ID,
      confirmationRef: CONFIRM_REF,
      acknowledgedWarningIds: ['warn_a'],
    });
    expect(result).toMatchObject({ ok: true, value: { operationId: OPERATION_ID, status: 'pending' } });
    expect(harness.port.dispatchCalls[0]?.intent).toEqual({
      phase: 'execute',
      actionId: 'commit',
      baseRevision: 7,
      input: {},
      operationId: OPERATION_ID,
      confirmationRef: CONFIRM_REF,
      acknowledgedWarningIds: ['warn_a'],
    });
  });

  it('有未保存差量时同样先 flush，再以新版本派发；客户端自己不调用 port.save', async () => {
    const harness = setup();
    const gate = Promise.withResolvers<void>();
    harness.port.saveGate = gate.promise;
    harness.controller.edit('/note', '执行前的修改');
    const executing = harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
    await harness.port.saveStarted.promise;
    expect(harness.port.dispatchCalls).toHaveLength(0);
    gate.resolve();
    const result = await executing;
    expect(result.ok).toBe(true);
    expect(harness.port.saveCalls).toHaveLength(1);
    expect(harness.port.dispatchCalls[0]?.intent).toMatchObject({ phase: 'execute', baseRevision: 8 });
  });

  it('操作号必须是 newOperationId 的格式，否则 INVALID_FIELD 且不调用端口', async () => {
    const harness = setup();
    for (const operationId of ['op_short', '', 'op_0123456789ABCDEF01234567', 'mut_0123456789abcdef01234567']) {
      const result = await harness.client.execute('analyze', {}, { operationId });
      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_FIELD', path: '/operationId' } });
    }
    expect(harness.port.dispatchCalls).toHaveLength(0);
  });

  it('无需确认的动作带了确认引用或警告确认时返回 INVALID_FIELD', async () => {
    const harness = setup();
    const withRef = await harness.client.execute('analyze', {}, { operationId: OPERATION_ID, confirmationRef: CONFIRM_REF });
    expect(withRef).toMatchObject({ ok: false, error: { code: 'INVALID_FIELD', path: '/confirmationRef' } });
    const withWarnings = await harness.client.execute('analyze', {}, {
      operationId: OTHER_OPERATION_ID,
      acknowledgedWarningIds: ['warn_a'],
    });
    expect(withWarnings).toMatchObject({ ok: false, error: { code: 'INVALID_FIELD', path: '/acknowledgedWarningIds' } });
    expect(harness.port.dispatchCalls).toHaveLength(0);
  });

  it('要求确认的动作缺少确认引用时返回 CONFIRMATION_STALE', async () => {
    const harness = setup([COMMIT]);
    const missing = await harness.client.execute('commit', {}, { operationId: OPERATION_ID });
    expect(missing).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_STALE' } });
    const blank = await harness.client.execute('commit', {}, { operationId: OPERATION_ID, confirmationRef: '' });
    expect(blank).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_STALE' } });
    expect(harness.port.dispatchCalls).toHaveLength(0);
  });

  it('成功回执并入公开的 snapshot.receipts；低 statusVersion 不倒退', async () => {
    const harness = setup();
    harness.port.nextDispatch = (intent) =>
      Promise.resolve(receipt(intent.operationId ?? '', 'pending', 2));
    await harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
    expect(harness.controller.snapshot.receipts).toEqual([receipt(OPERATION_ID, 'pending', 2)]);
    harness.port.nextDispatch = (intent) =>
      Promise.resolve(receipt(intent.operationId ?? '', 'succeeded', 1));
    await harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
    expect(harness.controller.snapshot.receipts).toEqual([receipt(OPERATION_ID, 'pending', 2)]);
    harness.port.nextDispatch = (intent) =>
      Promise.resolve(receipt(intent.operationId ?? '', 'succeeded', 3));
    const final = await harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
    expect(final).toEqual({ ok: true, value: receipt(OPERATION_ID, 'succeeded', 3) });
    expect(harness.controller.snapshot.receipts).toEqual([receipt(OPERATION_ID, 'succeeded', 3)]);
  });

  it('pending 与 unknown 回执只并入卡片，不轮询操作', async () => {
    const harness = setup();
    harness.port.nextDispatch = () => Promise.resolve(receipt(OPERATION_ID, 'pending', 1));
    const first = await harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
    expect(first).toMatchObject({ ok: true, value: { status: 'pending' } });
    harness.port.nextDispatch = () => Promise.resolve(receipt(OPERATION_ID, 'unknown', 2));
    const second = await harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
    expect(second).toMatchObject({ ok: true, value: { status: 'unknown' } });
    expect(harness.controller.snapshot.receipts).toEqual([receipt(OPERATION_ID, 'unknown', 2)]);
    expect(harness.port.operationCalls).toEqual([]);
  });

  it('execute 阶段宿主返回非回执时返回 INVALID_FIELD', async () => {
    const harness = setup();
    harness.port.nextDispatch = () =>
      Promise.resolve({
        actionId: 'analyze',
        revision: 7,
        summary: '将发送',
        issues: [],
        warnings: [],
        confirmationRef: null,
        confirmationExpiresAt: null,
      });
    const result = await harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_FIELD' } });
    expect(harness.controller.snapshot.receipts ?? []).toEqual([]);
  });

  it('execute 的 input 不被修改，错误同样落到控制器生命周期', async () => {
    const harness = setup();
    const input = deepFreeze({ note: '补充' });
    harness.port.nextDispatch = () => Promise.reject(failure('ACCESS_DENIED', '无权执行'));
    const result = await harness.client.execute('analyze', input, { operationId: OPERATION_ID });
    expect(result).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
    expect(harness.controller.revoked).toBe(true);
    expect(harness.port.dispatchCalls[0]?.intent.input).toEqual(input);
  });
});

describe('门禁', () => {
  it('非 open：closed 与 expired 返回 SURFACE_EXPIRED，其余返回 ACTION_UNAVAILABLE 并写状态', async () => {
    for (const [status, code] of [
      ['closed', 'SURFACE_EXPIRED'],
      ['expired', 'SURFACE_EXPIRED'],
      ['submitting', 'ACTION_UNAVAILABLE'],
      ['uncertain', 'ACTION_UNAVAILABLE'],
      ['submitted', 'ACTION_UNAVAILABLE'],
      ['partial', 'ACTION_UNAVAILABLE'],
    ] as const) {
      const harness = setup([ANALYZE], { status });
      const prepared = await harness.client.prepare('analyze');
      expect(prepared).toMatchObject({ ok: false, error: { code, detail: `当前状态 ${status}` } });
      const executed = await harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
      expect(executed).toMatchObject({ ok: false, error: { code } });
      expect(harness.port.dispatchCalls).toHaveLength(0);
    }
  });

  it('已撤权返回 ACCESS_DENIED', async () => {
    const harness = setup();
    harness.port.nextDispatch = () => Promise.reject(failure('ACCESS_DENIED', '无权访问'));
    await harness.client.prepare('analyze');
    harness.port.nextDispatch = null;
    const result = await harness.client.execute('analyze', {}, { operationId: OPERATION_ID });
    expect(result).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
    expect(harness.port.dispatchCalls).toHaveLength(1);
  });

  it('冲突返回 REVISION_CONFLICT', async () => {
    const harness = setup();
    harness.controller.edit('/note', '本地改');
    harness.port.saveError = failure('REVISION_CONFLICT', '版本落后');
    await harness.controller.flush();
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } });
    expect(harness.port.dispatchCalls).toHaveLength(0);
  });

  it('组合中返回 ACTION_UNAVAILABLE', async () => {
    const harness = setup();
    harness.controller.beginComposition('/note');
    const result = await harness.client.prepare('analyze');
    expect(result).toMatchObject({ ok: false, error: { code: 'ACTION_UNAVAILABLE' } });
    expect(harness.port.dispatchCalls).toHaveLength(0);
  });

  it('不可执行、本地动作、未知动作返回 ACTION_UNAVAILABLE，路径指向动作', async () => {
    const frozen: ActionDescriptor = { ...ANALYZE, executable: false };
    const frozenHarness = setup([frozen]);
    expect(await frozenHarness.client.prepare('analyze')).toMatchObject({
      ok: false,
      error: { code: 'ACTION_UNAVAILABLE', path: '/actions/analyze' },
    });
    expect(await frozenHarness.client.execute('analyze', {}, { operationId: OPERATION_ID })).toMatchObject({
      ok: false,
      error: { code: 'ACTION_UNAVAILABLE' },
    });
    const local = setup([EXPAND]);
    // 白名单内的本地动作在 list 里可用，但不经本客户端的 prepare 与 execute
    expect(local.client.list().map(reasonOf)).toEqual(['available']);
    expect(await local.client.prepare('expand')).toMatchObject({
      ok: false,
      error: { code: 'ACTION_UNAVAILABLE', path: '/actions/expand' },
    });
    expect(await local.client.execute('expand', {}, { operationId: OPERATION_ID })).toMatchObject({
      ok: false,
      error: { code: 'ACTION_UNAVAILABLE' },
    });
    const unknown = setup([ANALYZE]);
    expect(await unknown.client.prepare('missing')).toMatchObject({
      ok: false,
      error: { code: 'ACTION_UNAVAILABLE', path: '/actions/missing' },
    });
    expect(await unknown.client.execute('missing', {}, { operationId: OPERATION_ID })).toMatchObject({
      ok: false,
      error: { code: 'ACTION_UNAVAILABLE' },
    });
    for (const harness of [frozenHarness, local, unknown]) {
      expect(harness.port.dispatchCalls).toHaveLength(0);
      expect(harness.port.saveCalls).toHaveLength(0);
    }
  });
});

describe('编号与订阅', () => {
  it('newOperationId 是 op_ 加 24 位小写十六进制，且互不相同', () => {
    const { client } = setup();
    const ids = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      const id = client.newOperationId();
      expect(id).toMatch(/^op_[0-9a-f]{24}$/);
      ids.add(id);
    }
    expect(ids.size).toBe(200);
  });

  it('subscribe 透传控制器的通知，退订后不再收到', () => {
    const harness = setup();
    let notified = 0;
    const unsubscribe = harness.client.subscribe(() => {
      notified += 1;
    });
    harness.controller.edit('/note', '触发通知');
    expect(notified).toBe(1);
    unsubscribe();
    harness.controller.reset('/note');
    expect(notified).toBe(1);
  });

  it('按同一操作号向宿主查询回执并并入卡片，不执行第二次 dispatch', async () => {
    const harness = setup();
    harness.port.nextOperation = receipt(OPERATION_ID, 'pending', 1);

    const result = await harness.client.getOperation(OPERATION_ID);

    expect(result).toEqual({ ok: true, value: receipt(OPERATION_ID, 'pending', 1) });
    expect(harness.port.operationCalls).toEqual([OPERATION_ID]);
    expect(harness.controller.snapshot.receipts).toContainEqual(receipt(OPERATION_ID, 'pending', 1));
    expect(harness.port.dispatchCalls).toEqual([]);
    expect(harness.port.saveCalls).toEqual([]);
  });

  it('拒绝不合法操作号且不查询宿主', async () => {
    const harness = setup();

    await expect(harness.client.getOperation('bad-id')).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_FIELD', path: '/operationId' },
    });
    expect(harness.port.operationCalls).toEqual([]);
  });
});
