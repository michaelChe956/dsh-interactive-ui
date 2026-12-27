/**
 * P02 草稿控制器的行为用例。
 *
 * 覆盖简报第 14 节的 18 组行为：合并保存、结果不明、并发冲突、远端快照、单项与全量还原、
 * 失焦、计数与保护、输入法组合、预检新鲜度、只读状态、隔离与不可变、保护冲突、终止、
 * 宿主事件、可编辑性、类型两态与合批复核、宿主能力。
 *
 * 端口、时钟与调度器都是注入的内存替身，测试不碰网络、文件与真实时间。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, canonicalize } from '@iui/protocol';
import type { Capabilities, Change, Mutation, SurfaceId, SurfaceSnapshot } from '@iui/protocol';

import { SurfaceController, type ControllerOptions, type SaveResult } from '../src/index.js';
import { checkRepresentable, cloneRepresentable } from '../src/catalog.js';
import {
  foldWorkingLayer,
  isolateWorkingCopy,
  readWorkingLayer,
  type QueueChange,
  type WorkLayerStats,
  type WorkingCache,
} from '../src/reducer.js';
import {
  FakeClock,
  FakeHost,
  baseSnapshot,
  deepCopy,
  drain,
  initialData,
} from './controller-host.js';

const CAPS: Capabilities = {
  protocolMajors: ['1'],
  catalogVersions: ['base/1'],
  components: [
    'Stack', 'Grid', 'Group', 'Tabs', 'Divider', 'Text', 'Badge', 'Alert', 'Metric',
    'Table', 'Chart', 'Choice', 'TextInput', 'NumberInput', 'DateInput', 'Form',
    'FileList', 'FileUpload', 'Issues', 'ActionBar', 'Button', 'Receipt',
  ],
  layouts: ['inline', 'fullscreen'],
  actions: ['analyze'],
};

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/** 运行时收窄：把未知值当作普通对象读字段。 */
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('期望对象值');
  }
  return value as Record<string, unknown>;
}

/** 按组件 id 改写视图里的一个组件，返回新的快照。 */
function patchComponent(
  snapshot: SurfaceSnapshot,
  id: string,
  patch: Record<string, unknown>,
): SurfaceSnapshot {
  const copy = deepCopy(snapshot);
  for (const component of copy.view.components ?? []) {
    if (component.id === id) {
      Object.assign(asRecord(component), patch);
    }
  }
  return copy;
}

/** 同卡获准的不可变初值。 */
function snapshotWith(overrides: Partial<SurfaceSnapshot>): SurfaceSnapshot {
  return Object.assign(baseSnapshot(), overrides);
}

interface Harness {
  controller: SurfaceController;
  host: FakeHost;
  clock: FakeClock;
}

function setup(params: {
  snapshot?: SurfaceSnapshot;
  host?: FakeHost;
  capabilities?: Capabilities;
  currentRuleVersion?: string;
  initialData?: Record<string, unknown>;
} = {}): Harness {
  const clock = new FakeClock();
  // 有现成宿主时以它的初值为默认来源；无宿主时用用例的初值构造宿主。
  const initial = params.initialData ?? params.host?.initial ?? initialData();
  const snapshot = params.snapshot ?? params.host?.snapshot ?? baseSnapshot();
  const host = params.host ?? new FakeHost(snapshot, initial);
  if (params.host !== undefined) {
    // 夹具失配必须显式：宿主与控制器必须共享同一份基线与初值。
    if (params.snapshot !== undefined && params.snapshot !== params.host.snapshot) {
      throw new Error('夹具失配：宿主与用例的快照不是同一份');
    }
    if (params.initialData !== undefined &&
      JSON.stringify(params.initialData) !== JSON.stringify(params.host.initial)) {
      throw new Error('夹具失配：宿主与用例的初值不是同一份');
    }
  }
  const options: ControllerOptions = {
    initialData: initial,
    now: clock.now,
    schedule: clock.schedule,
  };
  if (params.capabilities !== undefined) {
    options.capabilities = params.capabilities;
  }
  if (params.currentRuleVersion !== undefined) {
    options.currentRuleVersion = params.currentRuleVersion;
  }
  const controller = new SurfaceController(host, snapshot, options);
  return { controller, host, clock };
}

/** 同步抛错的宿主替身：端口在首次调用栈里就抛错，不产生异步回包。 */
class SyncThrowHost extends FakeHost {
  /** 物理写尝试次数。 */
  attempts = 0;

  override save(surfaceId: SurfaceId, mutation: Mutation): Promise<SurfaceSnapshot> {
    this.attempts += 1;
    throw { code: 'INVALID_FIELD', message: '同步抛错' };
  }
}

/** 等订阅首次看到目标公开状态，断言仍在测试主体执行。 */
function observeState(controller: SurfaceController, matches: () => boolean): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const unsubscribe = controller.subscribe(() => {
    if (matches()) {
      unsubscribe();
      resolve();
    }
  });
  return promise;
}

describe('草稿控制器', () => {
  it('T0-闸门：账本按同号同包、同号异包与新号过旧判定', async () => {
    const host = new FakeHost(baseSnapshot());
    const mutation = {
      baseRevision: 7,
      mutationId: 'mut_manual',
      changes: [{ op: 'set' as const, path: '/note', value: '甲' }],
    };

    // 手动放行：正常落库一次并记账。
    host.holdSaves = true;
    const landing = host.save('sf_1', mutation);
    const call = await host.waitForSave();
    call.release();
    const landed = await landing;
    expect(landed.revision).toBe(8);
    expect(host.snapshot.revision).toBe(8);
    host.holdSaves = false;

    // 自动路径：同号同包命中历史结果，不再增版。
    const replay = await host.save('sf_1', mutation);
    expect(replay.revision).toBe(8);
    expect(host.snapshot.revision).toBe(8);

    // 同号异包：按冲突拒绝。
    await expect(
      host.save('sf_1', { ...mutation, changes: [{ op: 'set', path: '/note', value: '乙' }] }),
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });

    // 新号带旧基线：按冲突拒绝。
    await expect(host.save('sf_1', { ...mutation, mutationId: 'mut_new' })).rejects.toMatchObject({
      code: 'REVISION_CONFLICT',
    });
    expect(host.snapshot.revision).toBe(8);
  });

  it('T0-闸门：卡片读取与两个操作号各自独立且互不阻塞', async () => {
    const host = new FakeHost(baseSnapshot());
    host.holdLoads = true;
    host.holdOperations = true;

    const load = host.load('sf_1');
    const first = host.getOperation('sf_1', 'op_1');
    const second = host.getOperation('sf_1', 'op_2');

    const loadGate = await host.waitForLoad();
    const opOne = await host.waitForOperation('op_1');
    const opTwo = await host.waitForOperation('op_2');
    expect(loadGate.seq).toBe(1);
    expect(opOne.seq).toBe(1);
    expect(opTwo.seq).toBe(1);
    expect(host.activeLoads).toBe(1);
    expect(host.maxConcurrentLoads).toBe(1);
    expect(host.operationCounts('op_1')).toEqual({ active: 1, peak: 1 });
    expect(host.operationCounts('op_2')).toEqual({ active: 1, peak: 1 });

    // 一次只放开一个：它完成后另两个仍挂起。
    opOne.release();
    await first;
    expect(host.operationCounts('op_1')).toEqual({ active: 0, peak: 1 });
    expect(host.operationCounts('op_2')).toEqual({ active: 1, peak: 1 });
    expect(host.activeLoads).toBe(1);

    opTwo.release();
    await second;
    expect(host.operationCounts('op_2')).toEqual({ active: 0, peak: 1 });

    loadGate.release();
    await load;
    expect(host.activeLoads).toBe(0);
    expect(host.maxConcurrentLoads).toBe(1);
  });

  it('夹具：宿主与控制器共享初值与基线，失配直接报错', async () => {
    const host = new FakeHost(baseSnapshot());
    expect(() => setup({ host, initialData: { ...initialData(), note: '别的初值' } })).toThrow(/初值/);

    // 正常还原按用例指定的初值落库。
    const initial = { ...initialData(), note: '指定初值' };
    const snapshot = snapshotWith({ data: { ...initialData(), note: '现值' } });
    const scoped = setup({ snapshot, initialData: initial });
    scoped.controller.edit('/note', '改过的');
    await scoped.controller.flush();
    expect(scoped.host.snapshot.data.note).toBe('改过的');
    const request = scoped.controller.requestResetAll();
    await scoped.controller.confirmResetAll(request);
    expect(scoped.host.snapshot.data.note).toBe('指定初值');
  });

  it('T0-闸门：进入才计数，放行后走正常处理并记账，失败可注入', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    // 进入物理调用才计数：此时请求在途中，宿主状态还没变。
    const call = await host.waitForSave();
    expect(call.seq).toBe(1);
    expect(call.mutation.baseRevision).toBe(7);
    expect(call.mutation.changes).toEqual([{ op: 'set', path: '/note', value: '甲' }]);
    expect(host.activeSaves).toBe(1);
    expect(host.maxConcurrentSaves).toBe(1);
    expect(host.snapshot.revision).toBe(7);

    // 放行后继续正常处理：条件写通过、一次应用并记账。
    call.release();
    const result = await flushing;
    expect(result.ok).toBe(true);
    expect(host.snapshot.revision).toBe(8);
    expect(host.activeSaves).toBe(0);
    expect(host.maxConcurrentSaves).toBe(1);
  });

  it('T0-闸门：失败注入与违规响应都不落账', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    const call = await host.waitForSave();
    call.fail({ code: 'TIMEOUT', message: '结果不明' });
    const result = await flushing;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('TIMEOUT');
    // 失败不落库，也不记账。
    expect(host.snapshot.revision).toBe(7);

    // 违规响应：不走正常处理，也不落账。
    const other = setup();
    other.host.holdSaves = true;
    other.controller.edit('/note', '甲');
    const second = other.controller.flush();
    const otherCall = await other.host.waitForSave();
    otherCall.replyRaw(snapshotWith({ surfaceId: 'sf_other', revision: 8 }));
    const otherResult = await second;
    expect(otherResult.ok).toBe(false);
    expect(other.host.snapshot.revision).toBe(7);

    // 没有落账：同号再请求仍按新请求处理，能真正落库一次。
    const retry = other.controller.flush();
    const retryCall = await other.host.waitForSave();
    expect(retryCall.mutation.mutationId).toBe(other.host.saveCalls[0]?.mutationId);
    retryCall.release();
    await retry;
    expect(other.host.snapshot.revision).toBe(8);
  });

  it('T0-闸门：卡片读取与每个操作号各有队列和计数器', async () => {
    const { host } = setup();
    host.holdLoads = true;
    host.holdOperations = true;

    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    const load = await host.waitForLoad();
    expect(load.seq).toBe(1);
    expect(load.surfaceId).toBe('sf_1');
    expect(host.activeLoads).toBe(1);
    // 按通知的版本放行：不用旧版本响应新通知，也不留下未收尾的补拉。
    host.snapshot = snapshotWith({ revision: 8, data: { ...initialData(), note: '最新值' } });
    load.release();
    await load.completed;
    expect(host.activeLoads).toBe(0);
    expect(host.loadCalls).toHaveLength(1);

    host.emit({
      type: 'ui_operation',
      surfaceId: 'sf_1',
      revision: 7,
      operationId: 'op_1',
      statusVersion: 5,
    });
    const operation = await host.waitForOperation('op_1');
    expect(operation.operationId).toBe('op_1');
    expect(host.operationCalls).toEqual(['op_1']);
    expect(host.operationCounts('op_1')).toEqual({ active: 1, peak: 1 });
    operation.release();
    await operation.completed;
    expect(host.operationCounts('op_1')).toEqual({ active: 0, peak: 1 });
  });

  it('N11-不可信值：宽数组按规范字节预算判定而不是节点总数', () => {
    const wide = new Array<number>(20_000).fill(0);
    const checked = checkRepresentable(wide, '/form/tags');
    expect(checked.ok).toBe(true);
    const cloned = cloneRepresentable(wide, '/form/tags');
    expect(cloned.ok).toBe(true);
    if (!cloned.ok) {
      throw new Error('期望可表示');
    }
    expect((cloned.value as number[])).toHaveLength(20_000);
  });

  it('N11-不可信值：普通 ASCII 字符串与短键宽对象按实际字节接受', () => {
    const text = 'a'.repeat(750_000);
    const record: Record<string, number> = {};
    for (let index = 0; index < 70_000; index += 1) {
      record[`a${String(index).padStart(5, '0')}`] = 0;
    }

    expect(checkRepresentable(text, '/note').ok).toBe(true);
    expect(checkRepresentable(record, '/form/meta').ok).toBe(true);
  });

  it('N11-不可信值：NUL 字符按六字节转义，恰好达到预算仍可表示', () => {
    const exact = '\0'.repeat(349_525);
    expect(checkRepresentable(exact, '/note').ok).toBe(true);
    expect(checkRepresentable(`${exact}a`, '/note')).toMatchObject({
      ok: false,
      error: { code: 'LIMIT_EXCEEDED', path: '/note', data: { limit: 'expandedBytes' } },
    });
  });

  it.each([
    { name: '混合字符值', value: 'a/é中😀"\\\b\f\n\r\t\0\u001f\u2028' },
    { name: '混合字符键', value: { ['a/é中😀"\\\b\f\n\r\t\0\u001f\u2028']: null } },
    { name: '有限数与零', value: [1e21, 1e-7, -1.23e-31, 0, -0] },
    { name: '容器和逗号', value: [{}, [], [true, false, null], { a: 0, b: 1 }] },
  ])('N11-不可信值：$name 的规范字节边界', ({ value }) => {
    // 只序列化小样本；其余预算由第二项的已知字节填满。
    const smallBytes = new TextEncoder().encode(canonicalize(value)).length;
    const remaining = DEFAULT_LIMITS.expandedBytes - smallBytes - 5;
    const padding = '\0'.repeat(Math.floor(remaining / 6)) + 'a'.repeat(remaining % 6);

    expect(checkRepresentable([value, padding], '/form/meta').ok).toBe(true);
    expect(checkRepresentable([value, `${padding}a`], '/form/meta')).toMatchObject({
      ok: false,
      error: { code: 'LIMIT_EXCEEDED', path: '/form/meta', data: { limit: 'expandedBytes' } },
    });
  });

  it('N11-不可信值：极深值按深度预算返回 LIMIT_EXCEEDED', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 600; index += 1) {
      deep = { nested: deep };
    }
    const checked = checkRepresentable(deep, '/form/meta');
    expect(checked.ok).toBe(false);
    if (checked.ok) {
      throw new Error('期望超预算');
    }
    expect(checked.error.code).toBe('LIMIT_EXCEEDED');
    expect(checked.error.data).toMatchObject({ limit: 'valueDepth' });
  });

  it.each([true, false])('N11-不可信值：共享尾在两个引用处都遵守深度预算（浅分支优先：%s）', (shallowFirst) => {
    const nested = (tail: unknown, count: number): unknown => {
      for (let index = 0; index < count; index += 1) {
        tail = { next: tail };
      }
      return tail;
    };
    const shared = nested(null, 300);
    const withPrefix = (count: number) => {
      const deep = nested(shared, count);
      return shallowFirst ? { shallow: shared, deep } : { deep, shallow: shared };
    };

    expect(checkRepresentable(withPrefix(211), '/form/meta').ok).toBe(true);
    expect(checkRepresentable(withPrefix(212), '/form/meta')).toMatchObject({
      ok: false,
      error: { code: 'LIMIT_EXCEEDED', path: '/form/meta', data: { limit: 'valueDepth' } },
    });
  });

  it('N11-不可信值：规范文本超过展开字节预算返回 LIMIT_EXCEEDED', () => {
    const huge = '长'.repeat(DEFAULT_LIMITS.expandedBytes);
    const checked = checkRepresentable(huge, '/note');
    expect(checked.ok).toBe(false);
    if (checked.ok) {
      throw new Error('期望超预算');
    }
    expect(checked.error.code).toBe('LIMIT_EXCEEDED');
    expect(checked.error.data).toMatchObject({ limit: 'expandedBytes' });
  });

  it('N11-不可信值：自引用、互引用、非法数值、稀疏数组与孤立代理项都判不可表示', () => {
    const selfReferential: Record<string, unknown> = { tag: '甲' };
    selfReferential.self = selfReferential;
    const left: Record<string, unknown> = { name: '左' };
    const right: Record<string, unknown> = { name: '右', left };
    left.right = right;
    const sparse: unknown[] = [];
    sparse[2] = '稀疏';
    const loneSurrogate = `孤立代理项${String.fromCharCode(0xd800)}`;

    const cases: Array<{ name: string; value: unknown }> = [
      { name: '自引用', value: selfReferential },
      { name: '互引用', value: { left, right } },
      { name: '非法数值', value: { amount: Number.NaN } },
      { name: '无穷数值', value: { amount: Number.POSITIVE_INFINITY } },
      { name: '稀疏数组', value: sparse },
      { name: '孤立代理项', value: { note: loneSurrogate } },
    ];
    for (const item of cases) {
      const checked = checkRepresentable(item.value, '/form/meta');
      expect(checked.ok, item.name).toBe(false);
      if (checked.ok) {
        throw new Error('期望不可表示');
      }
      expect(checked.error.code).toBe('INVALID_FIELD');
      expect(checked.error.path).toBe('/form/meta');

      const cloned = cloneRepresentable(item.value, '/form/meta');
      expect(cloned.ok, item.name).toBe(false);
    }
  });

  it('N11-不可信值：只取描述符数据，普通读取陷阱不被执行', () => {
    let reads = 0;
    let descriptorReads = 0;
    const target = { tag: '甲' };
    const proxy = new Proxy(target, {
      get() {
        reads += 1;
        return '被替换';
      },
      getOwnPropertyDescriptor(source, key) {
        descriptorReads += 1;
        return Object.getOwnPropertyDescriptor(source, key);
      },
    });

    const checked = checkRepresentable(proxy, '/form/meta');
    if (!checked.ok) {
      throw new Error('期望可表示');
    }
    expect(checked.value === proxy).toBe(true);
    expect(descriptorReads).toBe(1);
    expect(reads).toBe(0);

    const cloned = cloneRepresentable(proxy, '/form/meta');
    if (!cloned.ok) {
      throw new Error('期望可表示');
    }
    target.tag = '乙';
    expect(cloned.value === proxy).toBe(false);
    expect(cloned.value).toEqual({ tag: '甲' });
    expect(descriptorReads).toBe(2);
    expect(reads).toBe(0);
  });

  it.each([
    { name: '纯检查', inspect: checkRepresentable },
    { name: '克隆', inspect: cloneRepresentable },
  ])('N11-不可信值：累计超限后停止读取后续描述符（$name）', ({ inspect }) => {
    const keys: PropertyKey[] = [];
    let reads = 0;
    const observed = <T extends object>(source: T): T => new Proxy(source, {
      get(target, key, receiver) {
        reads += 1;
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        keys.push(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    // 子树本身未超限，加上根节点已累计的部分即超限。
    const child = observed({ text: '\0'.repeat(349_520), unread: false });
    const source = observed({ earlier: 0, child, later: false });

    expect(inspect(source, '/form/meta')).toMatchObject({
      ok: false,
      error: { code: 'LIMIT_EXCEEDED', path: '/form/meta', data: { limit: 'expandedBytes' } },
    });
    expect(keys).toEqual(['earlier', 'child', 'text']);
    expect(reads).toBe(0);
  });

  it('N11-不可信值：共享子树的每次引用都计入精确展开字节', () => {
    // 数组的括号、逗号、末尾空字符串占 6 字节，两份 {"a":""} 共占 16 字节。
    const shared = { a: 'a'.repeat((DEFAULT_LIMITS.expandedBytes - 22) / 2) };
    expect(checkRepresentable([shared, shared, ''], '/form/meta').ok).toBe(true);
    expect(checkRepresentable([shared, shared, 'a'], '/form/meta')).toMatchObject({
      ok: false,
      error: { code: 'LIMIT_EXCEEDED', path: '/form/meta', data: { limit: 'expandedBytes' } },
    });
  });

  it('N11-不可信值：逐层共享的结构在字节上限处早停', () => {
    let reads = 0;
    const counted = (source: Record<string, unknown>): Record<string, unknown> =>
      new Proxy(source, {
        getOwnPropertyDescriptor(target, key) {
          reads += 1;
          return Object.getOwnPropertyDescriptor(target, key);
        },
      });
    const leaf = counted({ a: 'a'.repeat(1024) });
    let node = leaf;
    for (let index = 0; index < 12; index += 1) {
      node = counted({ left: node, right: node });
    }

    const checked = checkRepresentable(node, '/form/meta');
    expect(checked.ok).toBe(false);
    if (checked.ok) {
      throw new Error('期望超预算');
    }
    expect(checked.error.code).toBe('LIMIT_EXCEEDED');
    expect(checked.error.data).toMatchObject({ limit: 'expandedBytes' });
    // 超限发生在缓存子树的复用处，尚未读根的右分支。
    expect(reads).toBeLessThan(25);
  });

  it('N11-不可信值：反射钩子抛出不透明对象时返回逻辑错误', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw revoked.proxy;
        },
      },
    );
    const checked = checkRepresentable(hostile, '/form/meta');
    expect(checked.ok).toBe(false);
    if (checked.ok) {
      throw new Error('期望拒绝');
    }
    expect(checked.error.code).toBe('INVALID_FIELD');
    expect(checked.error.path).toBe('/form/meta');
  });

  it('N11-不可信值：属性检查不执行数组访问器且反射异常返回逻辑错误', () => {
    let reads = 0;
    const value = [0];
    Object.defineProperty(value, '0', { get() { reads += 1; return 1; } });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const input of [value, revoked.proxy, { [String.fromCharCode(0xd800)]: 1 }]) {
      expect(checkRepresentable(input, '/form/meta')).toMatchObject({
        ok: false, error: { code: 'INVALID_FIELD', path: '/form/meta' },
      });
      expect(cloneRepresentable(input, '/form/meta')).toMatchObject({
        ok: false, error: { code: 'INVALID_FIELD', path: '/form/meta' },
      });
    }
    expect(reads).toBe(0);
  });
  it('N11-不可信值：嵌套合法对象与共享的非循环子对象成功并与原件隔离', () => {
    const shared = { deep: { level: 1 } };
    const source = { tag: '甲', nested: { list: [1, 2, 3] }, shared, sharedAgain: shared };

    const checked = checkRepresentable(source, '/form/meta');
    expect(checked.ok).toBe(true);

    const cloned = cloneRepresentable(source, '/form/meta');
    expect(cloned.ok).toBe(true);
    if (!cloned.ok) {
      throw new Error('期望可表示');
    }
    const copy = cloned.value as Record<string, unknown>;
    expect(copy).toEqual(source);
    expect(copy).not.toBe(source);
    const nested = copy.nested as Record<string, unknown>;
    expect(nested).not.toBe(source.nested);
    // 共享的子对象在副本里仍然是同一个副本对象，但与原件隔离。
    expect(copy.shared).toBe(copy.sharedAgain);
    expect(copy.shared).not.toBe(shared);

    // 改副本不影响原件。
    (copy.shared as Record<string, unknown>).deep = { level: 2 };
    expect(shared.deep).toEqual({ level: 1 });
  });

  it('M02-工作层：两段折叠只建一份可写整树，空队列不复制', () => {
    const stats: WorkLayerStats = {
      workingTreeCopies: 0,
      isolatedCopies: 0,
      valueCopies: 0,
    };
    const saved = { big: { a: 1, b: { c: 2 } }, other: 3 };

    const work = foldWorkingLayer(
      {
        saved,
        ownerChanges: [{ op: 'set', path: '/big/a', value: 9 }],
        queue: [{ op: 'set', path: '/other', value: 4 }],
        initial: {},
      },
      stats,
    );
    expect(stats.workingTreeCopies).toBe(1);
    expect(stats.valueCopies).toBe(2);
    expect(work).toEqual({ big: { a: 9, b: { c: 2 } }, other: 4 });
    // 原件不被改写。
    expect(saved).toEqual({ big: { a: 1, b: { c: 2 } }, other: 3 });

    const empty: WorkLayerStats = { workingTreeCopies: 0, isolatedCopies: 0, valueCopies: 0 };
    foldWorkingLayer({ saved, ownerChanges: [], queue: [], initial: {} }, empty);
    expect(empty.workingTreeCopies).toBe(1);
    expect(empty.valueCopies).toBe(0);
  });

  it('M02-工作层：全量替换不遍历废弃基线且保留初值自有键', () => {
    let oldReads = 0;
    const saved = { get old() { oldReads += 1; return ['过时']; } };
    const initial = { ['__proto__']: { retained: true }, count: 1 };
    const work = foldWorkingLayer({
      saved, initial, ownerChanges: [{ op: 'resetAll' }],
      queue: [{ op: 'set', path: '/count', value: 2 }],
    });
    expect(oldReads).toBe(0);
    expect(Object.hasOwn(work, '__proto__')).toBe(true);
    expect(work).toEqual({ ['__proto__']: { retained: true }, count: 2 });
  });

  it('M02-工作层：整卡 owner 的实际 resetAll 与预览同时表达时以 saved 为基线', () => {
    const saved = { note: '现值', locked: '只读现值', count: 1 };
    const initial = { note: '初值', locked: '只读初值', count: 9 };
    const work = foldWorkingLayer({
      saved,
      initial,
      ownerChanges: [{ op: 'resetAll' }],
      previewPaths: ['/note'],
      queue: [{ op: 'set', path: '/count', value: 2 }],
    });
    // 预览清单内的路径按初值还原，禁改内容不动，后队列在同一副本上继续。
    expect(work).toEqual({ note: '初值', locked: '只读现值', count: 2 });
  });

  it('M02-工作层：整树复制次数与实际克隆次数一致', () => {
    let reads = 0;
    const saved = {
      get untouched() {
        reads += 1;
        return { deep: { value: 1 } };
      },
      other: 1,
    };
    const stats: WorkLayerStats = { workingTreeCopies: 0, isolatedCopies: 0, valueCopies: 0 };
    foldWorkingLayer(
      { saved, initial: {}, ownerChanges: [{ op: 'set', path: '/other', value: 2 }] },
      stats,
    );
    // 一次折叠只克隆一次整树：未改子树的读取次数与克隆次数相同。
    expect(stats.workingTreeCopies).toBe(1);
    expect(reads).toBe(stats.workingTreeCopies);

    const cache: WorkingCache = { data: null };
    const input = {
      saved,
      initial: {},
      ownerChanges: [{ op: 'set', path: '/other', value: 2 }] as Change[],
    };
    readWorkingLayer(cache, input, stats);
    const afterFirst = reads;
    readWorkingLayer(cache, input, stats);
    expect(reads).toBe(afterFirst);
    expect(stats.workingTreeCopies).toBe(2);

    const publicCopy = isolateWorkingCopy(cache.data as Record<string, unknown>, stats);
    expect(stats.isolatedCopies).toBe(1);
    // 对外副本复制的是工作副本，不再读取原件。
    expect(reads).toBe(afterFirst);
    expect(publicCopy).not.toBe(cache.data);
  });

  it('M02-工作层：整卡预览与后队列共用一份副本，缓存命中无内部重建', () => {
    const stats: WorkLayerStats = {
      workingTreeCopies: 0,
      isolatedCopies: 0,
      valueCopies: 0,
    };
    const cache: WorkingCache = { data: null };
    const input = {
      saved: { note: '现值', other: 5 },
      previewPaths: ['/note'],
      queue: [{ op: 'set', path: '/other', value: 6 }] as QueueChange[],
      initial: { note: '初值' },
    };

    const first = readWorkingLayer(cache, input, stats);
    expect(stats.workingTreeCopies).toBe(1);
    expect(first).toEqual({ note: '初值', other: 6 });

    // 缓存命中：不再重建内部副本。
    const second = readWorkingLayer(cache, input, stats);
    expect(stats.workingTreeCopies).toBe(1);
    expect(second).toBe(first);

    // 对外隔离副本单独计数，且不与内部副本共享引用。
    const publicCopy = isolateWorkingCopy(first, stats);
    expect(stats.isolatedCopies).toBe(1);
    expect(stats.workingTreeCopies).toBe(1);
    expect(publicCopy).not.toBe(first);
    publicCopy.note = '外部改';
    expect(first.note).toBe('初值');

    // 失效后重算：仍只建一份整树。
    cache.data = null;
    readWorkingLayer(cache, input, stats);
    expect(stats.workingTreeCopies).toBe(2);
  });
  it('1-合并保存：连续编辑只发一批，flush 立即发，在途期间的编辑进入下一批', async () => {
    const { controller, host, clock } = setup();
    host.holdSaves = true;

    controller.edit('/note', '一');
    controller.edit('/note', '二');
    controller.edit('/note', '三');
    clock.advance(500);
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);
    expect(host.saveCalls[0]?.changes).toEqual([{ op: 'set', path: '/note', value: '三' }]);
    expect(host.saveCalls[0]?.baseRevision).toBe(7);
    expect(host.saveCalls[0]?.mutationId).toMatch(/^mut_[0-9a-f]{24}$/);

    // 在途期间再编辑：并入下一批，不混进在途请求。
    controller.edit('/count', 2);
    clock.advance(500);
    await drain();
    expect(host.saveCalls).toHaveLength(1);

    host.releaseSave();
    await drain();
    clock.advance(500);
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.baseRevision).toBe(8);
    expect(host.saveCalls[1]?.changes).toEqual([{ op: 'set', path: '/count', value: 2 }]);
  });

  it('1-合并保存：flush 立即发送，并发 flush 共享同一在途', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const first = controller.flush();
    const second = controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);
    host.releaseSave();
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(host.saveCalls).toHaveLength(1);
  });

  it('2-结果不明：不自动重试不换号，flush 用原号原包核对后才发下一批', async () => {
    const { controller, host, clock } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    clock.advance(500);
    const firstCall = await host.waitForSave();
    firstCall.fail({ code: 'TIMEOUT', message: '结果不明' });
    await firstCall.completed;
    await drain();
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.unsaved).toBe(true);
    expect(controller.canSubmit).toBe(false);
    expect(controller.inFlight).not.toBeNull();

    // 又编辑：不自动重试，也不把新编辑混进未决请求。
    controller.edit('/count', 2);
    await drain();
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.pending).toEqual([{ op: 'set', path: '/count', value: 2 }]);

    // 显式 flush：用原编号与原请求体核对。
    const checking = controller.flush();
    const secondCall = await host.waitForSave();
    secondCall.release();
    await checking;
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.mutationId).toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.changes).toEqual(host.saveCalls[0]?.changes);

    // 前批结论明确后才发下一批，且换新编号。
    clock.advance(500);
    const thirdCall = await host.waitForSave();
    thirdCall.release();
    await thirdCall.completed;
    await drain();
    expect(host.saveCalls).toHaveLength(3);
    expect(host.saveCalls[2]?.mutationId).not.toBe(host.saveCalls[1]?.mutationId);
    expect(host.saveCalls[2]?.changes).toEqual([{ op: 'set', path: '/count', value: 2 }]);
  });

  it('3-两标签冲突：版本落后进冲突，保留本地值，reapply 以新基线保存', async () => {
    const hostA = new FakeHost(baseSnapshot());
    const hostB = new FakeHost(baseSnapshot());
    const controllerA = new SurfaceController(hostA, hostA.snapshot, { initialData: initialData() });
    const controllerB = new SurfaceController(hostB, hostB.snapshot, { initialData: initialData() });

    controllerA.edit('/note', '甲');
    await controllerA.flush();
    expect(hostA.snapshot.revision).toBe(8);

    // 宿主已到 v8：B 的首包基线仍是 v7，由条件写自然产生冲突。
    hostB.snapshot = hostA.snapshot;

    controllerB.edit('/note', '乙');
    const result = await controllerB.flush();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('REVISION_CONFLICT');
    expect(hostB.saveCalls[0]?.baseRevision).toBe(7);
    expect(controllerB.conflict).not.toBeNull();
    expect(controllerB.conflict?.remote?.revision).toBe(8);
    expect(controllerB.data.note).toBe('乙');
    expect(controllerB.conflict?.paths.map((entry) => entry.path)).toEqual(['/note']);
    expect(controllerB.conflict?.paths[0]?.local).toBe('乙');
    expect(controllerB.conflict?.paths[0]?.remote).toBe('甲');

    const reapplied = await controllerB.resolveConflict('reapply');
    expect(reapplied.ok).toBe(true);
    expect(hostB.saveCalls[1]?.baseRevision).toBe(8);
    expect(hostB.saveCalls[1]?.changes).toEqual([{ op: 'set', path: '/note', value: '乙' }]);
    expect(controllerB.conflict).toBeNull();
  });

  it('3-两标签冲突：discard 后与远端一致', async () => {
    const host = new FakeHost(baseSnapshot());
    const controller = new SurfaceController(host, host.snapshot, { initialData: initialData() });
    host.snapshot = snapshotWith({ revision: 8, data: { ...initialData(), note: '远端值' } });

    controller.edit('/note', '本地值');
    await controller.flush();
    expect(controller.conflict).not.toBeNull();

    const discarded = await controller.resolveConflict('discard');
    expect(discarded.ok).toBe(true);
    expect(controller.data.note).toBe('远端值');
    expect(controller.pending).toEqual([]);
    expect(controller.conflict).toBeNull();
  });

  it('3-两标签冲突：reapply 有一条失效时保留冲突与全部差量，零发送', async () => {
    const host = new FakeHost(baseSnapshot());
    const controller = new SurfaceController(host, host.snapshot, { initialData: initialData() });
    // 远端把 /form/qty 从视图里拿掉：该差量在新基线下不再合法。
    const remote = snapshotWith({ revision: 8 });
    for (const component of remote.view.components ?? []) {
      if (component.id === 'form') {
        delete (component as Record<string, unknown>).schema;
      }
    }
    host.snapshot = remote;

    controller.edit('/form/qty', 5);
    controller.edit('/note', '本地值');
    await controller.flush();
    expect(controller.conflict).not.toBeNull();

    const before = host.saveCalls.length;
    const reapply = await controller.resolveConflict('reapply');
    expect(reapply.ok).toBe(false);
    expect(host.saveCalls).toHaveLength(before);
    expect(controller.conflict).not.toBeNull();
    expect(controller.conflict?.errors.length).toBeGreaterThan(0);
    expect(controller.pending.length).toBe(2);
  });

  it('4-远端：同版本、不同状态版本时采纳新的卡片状态', () => {
    const { controller } = setup();

    controller.applyRemote(snapshotWith({
      revision: 7,
      status: 'submitted',
      receipts: [
        { operationId: 'op_1', actionId: 'analyze', status: 'succeeded', statusVersion: 2, revision: 7 },
      ],
    }));

    // 工具动作改变了卡片状态但没有推进卡片版本：状态版本更大才采纳
    expect(controller.snapshot.status).toBe('submitted');
    expect(controller.snapshot.revision).toBe(7);
  });

  it('4-远端：迟到的旧状态版本不回退已采纳的卡片状态', () => {
    const { controller } = setup();

    controller.applyRemote(snapshotWith({
      revision: 7,
      status: 'submitted',
      receipts: [
        { operationId: 'op_1', actionId: 'analyze', status: 'succeeded', statusVersion: 2, revision: 7 },
      ],
    }));
    controller.applyRemote(snapshotWith({
      revision: 7,
      status: 'submitting',
      receipts: [
        { operationId: 'op_1', actionId: 'analyze', status: 'pending', statusVersion: 1, revision: 7 },
      ],
    }));

    expect(controller.snapshot.status).toBe('submitted');
  });

  it('4-远端：终态回执带动回源，卡片状态跟着工具结果走', async () => {
    const { controller, host } = setup();
    host.snapshot = snapshotWith({ revision: 7, status: 'submitted' });
    host.nextReceipt = () => ({
      operationId: 'op_1',
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 2,
      revision: 7,
    });

    host.emit({ type: 'ui_operation', surfaceId: 'sf_1', revision: 7, operationId: 'op_1', statusVersion: 2 });
    await drain();

    expect(host.loadCalls.length).toBeGreaterThan(0);
    expect(controller.snapshot.status).toBe('submitted');
  });

  it('4-远端：版本更小的快照丢弃，同版本只合并回执与预检', async () => {
    const { controller, host } = setup();
    controller.applyRemote(snapshotWith({ revision: 6, data: { ...initialData(), note: '旧值' } }));
    expect(controller.data.note).toBe('原始备注');
    expect(host.loadCalls).toHaveLength(0);

    const sameRevision = snapshotWith({
      revision: 7,
      data: { ...initialData(), note: '同版本远端值' },
      receipts: [
        { operationId: 'op_1', actionId: 'analyze', status: 'succeeded', statusVersion: 2, revision: 7 },
      ],
    });
    controller.applyRemote(sameRevision);
    expect(controller.data.note).toBe('原始备注');
    expect(controller.snapshot.revision).toBe(7);
    // 同版本不改数据、状态与保护。
    expect(controller.snapshot.status).toBe('open');
    expect(controller.snapshot.protected ?? []).toEqual([]);
    expect(controller.humanTouched).toEqual([]);
  });

  it('3-两标签冲突：同一条件写存储下先到者成功，后到者进冲突并能重放', async () => {
    const host = new FakeHost(baseSnapshot());
    const first = new SurfaceController(host, host.snapshot, { initialData: initialData() });
    const second = new SurfaceController(host, host.snapshot, { initialData: initialData() });

    first.edit('/note', '甲');
    await first.flush();
    expect(host.snapshot.revision).toBe(8);
    expect(host.snapshot.data.note).toBe('甲');

    second.edit('/note', '乙');
    const result = await second.flush();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('REVISION_CONFLICT');
    expect(second.conflict).not.toBeNull();
    expect(second.conflict?.remote?.revision).toBe(8);
    expect(second.data.note).toBe('乙');

    // 重放以远端为基线，用新编号保存。
    const reapplied = await second.resolveConflict('reapply');
    expect(reapplied.ok).toBe(true);
    expect(host.saveCalls[2]?.baseRevision).toBe(8);
    expect(host.saveCalls[2]?.mutationId).not.toBe(host.saveCalls[1]?.mutationId);
    expect(host.snapshot.revision).toBe(9);
    expect(host.snapshot.data.note).toBe('乙');
  });

  it('4-远端：无未决修改时新版本直接采纳，有未决时进入冲突', async () => {
    const { controller } = setup();
    controller.applyRemote(snapshotWith({ revision: 8, data: { ...initialData(), note: '远端值' } }));
    expect(controller.data.note).toBe('远端值');
    expect(controller.snapshot.revision).toBe(8);
    expect(controller.conflict).toBeNull();

    const other = setup();
    other.controller.edit('/note', '本地值');
    other.controller.applyRemote(snapshotWith({ revision: 8, data: { ...initialData(), note: '远端值' } }));
    expect(other.controller.conflict).not.toBeNull();
    expect(other.controller.data.note).toBe('本地值');
  });

  it('4-远端：差异为空也仍然是冲突', async () => {
    const { controller } = setup();
    // 本地待发的值与远端一致：没有差异可列，但仍然是冲突。
    controller.edit('/note', '远端值');
    controller.applyRemote(snapshotWith({ revision: 8, data: { ...initialData(), note: '远端值' } }));
    expect(controller.conflict).not.toBeNull();
    expect(controller.conflict?.paths).toEqual([]);
  });

  it('4-远端：自身晚到的旧版本回执不覆盖已见版本，也不清冲突', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;
    controller.edit('/note', '本地值');
    const flushing = controller.flush();
    await host.waitForSave();
    controller.applyRemote(snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }));
    expect(controller.conflict).not.toBeNull();

    // 正常放行：宿主按条件写落库并返回同一版本，控制器按水位判定为落后。
    host.releaseSave(0);
    await flushing;
    expect(controller.snapshot.revision).toBe(7);
    expect(controller.conflict).not.toBeNull();
  });

  it('5-单项还原：还原后工作值回到初值', async () => {
    const { controller } = setup();
    controller.edit('/note', '改过的备注');
    expect(controller.data.note).toBe('改过的备注');
    const result = controller.reset('/note');
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(controller.data.note).toBe('原始备注');
    expect(controller.editedCount).toBe(0);
  });

  it('5-必填为空：空值仍可保存草稿但不能提交，重开后依旧不能提交', async () => {
    const host = new FakeHost(
      snapshotWith({
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          issues: [{ severity: 'error', path: '/form/qty', message: '数量必填' }],
        },
      }),
    );
    const { controller } = setup({ host });
    expect(controller.canSubmit).toBe(false);
    expect(controller.issues).toHaveLength(1);

    const result = controller.edit('/form/qty', null);
    expect(result.ok).toBe(true);
    await controller.flush();
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.canSubmit).toBe(false);

    const reopened = new SurfaceController(host, host.snapshot, { initialData: initialData() });
    expect(reopened.data.form).toEqual({
      qty: null,
      amount: 10,
      note: '初始备注',
      meta: { tag: '初值', nested: { deep: 1 } },
      tags: ['初始'],
      flag: true,
    });
    expect(reopened.canSubmit).toBe(false);
  });

  it('5-构造缺少初值时抛错', () => {
    const host = new FakeHost(baseSnapshot());
    expect(() => {
      // @ts-expect-error 故意缺少必填的初值。
      new SurfaceController(host, host.snapshot, {});
    }).toThrow(/initialData/);
  });

  it('6-全量还原：申请只给条数与凭据，确认只发一笔 resetAll', async () => {
    const { controller, host } = setup();
    controller.edit('/note', '甲');
    controller.edit('/count', 2);
    await controller.flush();
    expect(host.saveCalls).toHaveLength(1);

    const request = controller.requestResetAll();
    expect(request.count).toBe(2);
    expect(request.revision).toBe(7 + 1);
    expect(host.saveCalls).toHaveLength(1);

    // 不调用确认：零写入，计数不变。
    expect(controller.editedCount).toBe(2);

    const confirmed = await controller.confirmResetAll(request);
    expect(confirmed.ok).toBe(true);
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.changes).toEqual([{ op: 'resetAll' }]);
    expect(controller.editedCount).toBe(0);
    expect(controller.humanTouched).toEqual([]);
  });

  it('6-全量还原：凭据重复使用、过期、版本或代次变化都被拒且零写入', async () => {
    const { controller, host, clock } = setup();
    controller.edit('/note', '甲');
    await controller.flush();
    const baseline = host.saveCalls.length;

    const reused = controller.requestResetAll();
    await controller.confirmResetAll(reused);
    expect(host.saveCalls).toHaveLength(baseline + 1);
    const again = await controller.confirmResetAll(reused);
    expect(again.ok).toBe(false);
    expect(again.error?.code).toBe('CONFIRMATION_STALE');
    expect(host.saveCalls).toHaveLength(baseline + 1);

    const expired = controller.requestResetAll();
    clock.advance(5 * 60 * 1000 + 1);
    const expiredResult = await controller.confirmResetAll(expired);
    expect(expiredResult.ok).toBe(false);
    expect(expiredResult.error?.code).toBe('CONFIRMATION_STALE');
    expect(host.saveCalls).toHaveLength(baseline + 1);

    const staleRevision = controller.requestResetAll();
    controller.applyRemote(snapshotWith({ revision: 30, data: { ...initialData(), note: '远端值' } }));
    const staleResult = await controller.confirmResetAll(staleRevision);
    expect(staleResult.ok).toBe(false);
    expect(staleResult.error?.code).toBe('CONFIRMATION_STALE');
    expect(host.saveCalls).toHaveLength(baseline + 1);

    const staleGeneration = controller.requestResetAll();
    controller.edit('/count', 3);
    const generationResult = await controller.confirmResetAll(staleGeneration);
    expect(generationResult.ok).toBe(false);
    expect(generationResult.error?.code).toBe('CONFIRMATION_STALE');
    expect(host.saveCalls).toHaveLength(baseline + 1);
  });

  it('6-全量还原：冲突中、只读、组合中都拒绝且零写入', async () => {
    const { controller, host } = setup();
    controller.edit('/note', '甲');
    await controller.flush();
    const baseline = host.saveCalls.length;

    // 本地仍有待发差量时收到更高版本的远端快照：进入冲突。
    controller.edit('/count', 4);
    controller.applyRemote(snapshotWith({ revision: 30, data: { ...initialData(), note: '远端值' } }));
    expect(controller.conflict).not.toBeNull();
    const conflictRequest = controller.requestResetAll();
    const conflictResult = await controller.confirmResetAll(conflictRequest);
    expect(conflictResult.ok).toBe(false);
    expect(host.saveCalls).toHaveLength(baseline);

    const readOnly = setup({ snapshot: snapshotWith({ status: 'closed' }) });
    const readOnlyRequest = readOnly.controller.requestResetAll();
    const readOnlyResult = await readOnly.controller.confirmResetAll(readOnlyRequest);
    expect(readOnlyResult.ok).toBe(false);
    expect(readOnly.host.saveCalls).toHaveLength(0);

    const composing = setup();
    composing.controller.beginComposition('/note');
    const composingRequest = composing.controller.requestResetAll();
    const composingResult = await composing.controller.confirmResetAll(composingRequest);
    expect(composingResult.ok).toBe(false);
    expect(composing.host.saveCalls).toHaveLength(0);
  });

  it('6-全量还原：失败时旧差量仍在，确认后的新编辑保留', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;
    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    const call = await host.waitForSave();
    call.fail({ code: 'INVALID_FIELD', message: '整卡还原不被允许' });
    const failed = await confirming;
    expect(failed.ok).toBe(false);
    expect(controller.pending).toEqual([{ op: 'set', path: '/note', value: '甲' }]);
    expect(controller.unsaved).toBe(true);

    const kept = setup();
    kept.host.holdSaves = true;
    kept.controller.edit('/note', '甲');
    const keptRequest = kept.controller.requestResetAll();
    const flushing = kept.controller.confirmResetAll(keptRequest);
    await kept.host.waitForSave();
    kept.controller.edit('/count', 7);
    kept.host.releaseSave();
    await flushing;
    expect(kept.controller.pending).toEqual([{ op: 'set', path: '/count', value: 7 }]);
    expect(kept.controller.data.count).toBe(7);
  });

  it('7-失焦：没有待发差量时零保存、问题与计数不变', async () => {
    const { controller, host, clock } = setup();
    const before = controller.issues;
    const result = controller.edit('/note', '原始备注');
    expect(result.changed).toBe(false);
    controller.blur('/note');
    clock.advance(1000);
    await drain();
    expect(host.saveCalls).toHaveLength(0);
    expect(controller.issues).toEqual(before);
    expect(controller.editedCount).toBe(0);
  });

  it('8-计数与保护：改回原值计数归零但保护保留，set 增、reset 删、resetAll 清', async () => {
    const { controller } = setup();
    controller.edit('/note', '改过');
    expect(controller.humanTouched).toEqual(['/note']);
    expect(controller.editedCount).toBe(1);

    controller.edit('/note', '原始备注');
    expect(controller.editedCount).toBe(0);
    expect(controller.humanTouched).toEqual(['/note']);

    controller.reset('/note');
    expect(controller.humanTouched).toEqual([]);

    controller.edit('/count', 3);
    controller.edit('/form/qty', 2);
    expect(controller.humanTouched).toEqual(['/count', '/form/qty']);
    controller.requestResetAll();
    const request = controller.requestResetAll();
    await controller.confirmResetAll(request);
    expect(controller.humanTouched).toEqual([]);
  });

  it('8-计数与保护：父容器与子字段不重复计数，编辑当前值不新增保护', async () => {
    const host = new FakeHost(snapshotWith({ protected: ['/form'] }));
    const { controller } = setup({ host });
    controller.edit('/form/qty', 2);
    expect(controller.editedCount).toBe(1);

    const before = controller.humanTouched;
    const same = controller.edit('/form/qty', 2);
    expect(same.changed).toBe(false);
    expect(controller.humanTouched).toEqual(before);
  });

  it('9-输入法：组合期间零保存，结束后才保存一次', async () => {
    const { controller, host, clock } = setup();
    controller.beginComposition('/note');
    controller.updateComposition('/note', '拼');
    controller.updateComposition('/note', '拼音');
    clock.advance(1000);
    await drain();
    expect(host.saveCalls).toHaveLength(0);
    expect(controller.composing).toBe('/note');
    expect(controller.composingText).toBe('拼音');

    const result = controller.endComposition('/note', '拼音');
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(controller.composing).toBeNull();
    clock.advance(500);
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);
    expect(host.saveCalls[0]?.changes).toEqual([{ op: 'set', path: '/note', value: '拼音' }]);
  });

  it('9-输入法：组合期间关闭视图与远端快照都不保存半段文字', async () => {
    const { controller, host } = setup();
    controller.beginComposition('/note');
    controller.updateComposition('/note', '半段');
    controller.closeView();
    expect(host.saveCalls).toHaveLength(0);
    expect(controller.data.note).toBe('原始备注');
    expect(controller.composing).toBe('/note');

    controller.applyRemote(snapshotWith({ revision: 7, data: { ...initialData(), note: '原始备注' } }));
    expect(host.saveCalls).toHaveLength(0);
    expect(controller.data.note).toBe('原始备注');
    expect(controller.composingText).toBe('半段');
  });

  it('9-输入法：组合期间对同一路径的编辑视为组合更新', async () => {
    const { controller, host, clock } = setup();
    controller.beginComposition('/note');
    const result = controller.edit('/note', '拼');
    expect(result.ok).toBe(true);
    expect(result.reason).toBe('composing');
    expect(controller.composingText).toBe('拼');
    clock.advance(1000);
    await drain();
    expect(host.saveCalls).toHaveLength(0);
  });

  it('10-预检：编辑使旧预检失效，问题随之为空', async () => {
    const { controller } = setup();
    expect(controller.validationFresh).toBe(true);
    controller.edit('/note', '甲');
    expect(controller.validationFresh).toBe(false);
    expect(controller.issues).toEqual([]);
    expect(controller.canSubmit).toBe(false);
  });

  it('10-预检：同版本迟到的不匹配结果不覆盖有效预检', async () => {
    const { controller } = setup();
    expect(controller.validationFresh).toBe(true);
    controller.applyRemote(
      snapshotWith({
        revision: 7,
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-别的',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          issues: [{ severity: 'error', message: '不匹配的迟到结果' }],
        },
      }),
    );
    expect(controller.validationFresh).toBe(true);
    expect(controller.issues).toEqual([]);
  });

  it('10-预检：脏状态下的旧版本回包不复活旧结果', async () => {
    const { controller } = setup();
    controller.edit('/note', '甲');
    expect(controller.validationFresh).toBe(false);
    controller.applyRemote(
      snapshotWith({
        revision: 7,
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          issues: [],
        },
      }),
    );
    expect(controller.validationFresh).toBe(false);
    expect(controller.canSubmit).toBe(false);
  });

  it('10-预检：到期时刻相等即失效，缺来源版本或版本不匹配都不新鲜', () => {
    const expires = new Date(1_700_000_000_000).toISOString();
    // 预检的到期时间正好等于当前时间。
    const expiringSnapshot = snapshotWith({
      validation: {
        dataRevision: 7,
        templateFingerprint: 'fp-1',
        sourceVersion: 'sv-1',
        ruleVersion: 'rv-1',
        expiresAt: expires,
        issues: [],
      },
    });
    const expiredController = new SurfaceController(new FakeHost(expiringSnapshot), expiringSnapshot, {
      initialData: initialData(),
      now: () => 1_700_000_000_000,
    });
    expect(expiredController.validationFresh).toBe(false);
    expect(expiredController.canSubmit).toBe(false);

    const originless = baseSnapshot();
    delete originless.origin;
    const withoutOrigin = setup({ snapshot: originless });
    expect(withoutOrigin.controller.validationFresh).toBe(false);

    const mismatched = setup({
      snapshot: snapshotWith({
        origin: { templateFingerprint: 'fp-1', sourceVersion: 'sv-别的' },
      }),
    });
    expect(mismatched.controller.validationFresh).toBe(false);
  });

  it('11-只读状态：非 open 的卡片不写宿主', async () => {
    for (const status of ['submitting', 'uncertain', 'submitted', 'partial', 'closed', 'expired'] as const) {
      const { controller, host } = setup({ snapshot: snapshotWith({ status }) });
      const edited = controller.edit('/note', '甲');
      expect(edited.ok).toBe(false);
      expect(edited.reason).toBe('read-only');
      const reset = controller.reset('/note');
      expect(reset.ok).toBe(false);
      const request = controller.requestResetAll();
      const confirmed = await controller.confirmResetAll(request);
      expect(confirmed.ok).toBe(false);
      const flushed = await controller.flush();
      expect(flushed.ok).toBe(false);
      expect(host.saveCalls).toHaveLength(0);
    }
  });

  it('12-隔离与不可变：两个控制器互不影响，传入对象不被修改', async () => {
    const snapshot = deepFreeze(baseSnapshot());
    const initial = deepFreeze(initialData());
    const caps = deepFreeze(structuredClone(CAPS));
    const first = new SurfaceController(new FakeHost(snapshot), snapshot, {
      initialData: initial,
      capabilities: caps,
    });
    const second = new SurfaceController(new FakeHost(snapshot), snapshot, { initialData: initial });

    first.edit('/note', '甲');
    expect(first.data.note).toBe('甲');
    expect(second.data.note).toBe('原始备注');
    expect(second.pending).toEqual([]);
    expect(snapshot.data).toEqual(initialData());
    expect(initial).toEqual(initialData());
    expect(caps.protocolMajors).toEqual(['1']);
  });

  it('13-保护冲突：本地未决的保护修改与远端改同一地址不静默合并', async () => {
    const { controller } = setup();
    controller.edit('/note', '本地值');
    controller.applyRemote(snapshotWith({ revision: 8, data: { ...initialData(), note: '远端值' } }));
    expect(controller.conflict).not.toBeNull();
    expect(controller.conflict?.paths.map((entry) => entry.path)).toEqual(['/note']);
    expect(controller.data.note).toBe('本地值');
  });

  it('13-远端只改非保护路径且本地无未决时正常采纳', () => {
    const { controller } = setup();
    controller.applyRemote(snapshotWith({ revision: 8, data: { ...initialData(), count: 9 } }));
    expect(controller.conflict).toBeNull();
    expect(controller.data.count).toBe(9);
  });

  it('14-终止：宿主撤权后私有内容不可回读，迟到成功不复活', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdSaves = true;
    controller.edit('/note', '甲');
    const flushing = controller.flush();
    const call = await host.waitForSave();
    call.fail({ code: 'ACCESS_DENIED', message: '无权访问' });
    await flushing;
    expect(controller.revoked).toBe(true);
    expect(controller.data).toEqual({});
    expect(controller.pending).toEqual([]);
    expect(controller.humanTouched).toEqual([]);
    expect(controller.issues).toEqual([]);
    expect(controller.conflict).toBeNull();
    expect(controller.composingText).toBeNull();
    expect(controller.snapshot.data).toEqual({});
    expect(controller.snapshot.title).toBe('填单');
    expect(controller.canSubmit).toBe(false);

    const late = await controller.flush();
    expect(late.ok).toBe(false);
  });

  it('14-终止：读操作撤权同样终止，普通临时加载失败保持状态', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdLoads = true;
    const observed = observeState(controller, () => controller.revoked);
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    const read = await host.waitForLoad();
    read.fail({ code: 'SURFACE_EXPIRED', message: '卡片已过期' });
    await observed;
    expect(controller.revoked).toBe(true);

    const temporary = setup();
    temporary.host.holdLoads = true;
    temporary.host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    const temporaryRead = await temporary.host.waitForLoad();
    temporaryRead.fail({ code: 'HOST_UNAVAILABLE', message: '临时不可用' });
    await drain();
    expect(temporary.controller.revoked).toBe(false);
    expect(temporary.controller.data.note).toBe('原始备注');
  });

  it('15-宿主事件：只处理本卡，旧事件被拒，落后快照会再拉一次', async () => {
    const { controller, host } = setup();
    host.holdLoads = true;

    const observed = observeState(controller, () => controller.snapshot.revision === 8);
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    const firstRead = await host.waitForLoad();
    expect(host.loadCalls).toHaveLength(1);
    // 第一次落后：按目标水位补拉一次。
    host.snapshot = snapshotWith({ revision: 7, data: { ...initialData(), note: '落后值' } });
    firstRead.release();
    await drain();
    const secondRead = await host.waitForLoad();
    expect(host.loadCalls).toHaveLength(2);
    host.snapshot = snapshotWith({ revision: 8, data: { ...initialData(), note: '最新值' } });
    secondRead.release();
    await observed;
    expect(controller.data.note).toBe('最新值');

    const before = host.loadCalls.length;
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 6 });
    host.emit({ type: 'ui_updated', surfaceId: 'sf_other', revision: 9 });
    await drain();
    expect(host.loadCalls).toHaveLength(before);
  });

  it('15-宿主事件：操作回执按状态版本更新', async () => {
    const { controller, host } = setup();
    host.nextReceipt = (operationId) => ({
      operationId,
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 5,
      revision: 7,
    });
    host.emit({
      type: 'ui_operation',
      surfaceId: 'sf_1',
      revision: 7,
      operationId: 'op_1',
      statusVersion: 5,
    });
    await host.waitForOperation('op_1');
    expect(host.operationCalls).toEqual(['op_1']);
    expect(controller.snapshot.revision).toBe(7);
  });

  it('16-可编辑性：ai、none、派生表格格位与未授权父路径都被拒', () => {
    const { controller } = setup();
    // 取值类型与字段一致，失败原因只可能来自可编辑性。
    const cases: Array<{ path: string; value: unknown }> = [
      { path: '/form/note', value: '新备注' },
      { path: '/locked', value: '新值' },
      { path: '/rows/r1/amount', value: 6 },
      { path: '/rows', value: { r1: { amount: 6 } } },
    ];
    for (const item of cases) {
      const result = controller.edit(item.path, item.value);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('invalid');
      expect(result.error?.code).toBe('ACCESS_DENIED');
      expect(result.error?.path).toBe(item.path);
    }
    expect(controller.pending).toEqual([]);
  });

  it('16-可编辑性：受保护路径本人可改，队列中的父子重叠被拒', () => {
    const host = new FakeHost(snapshotWith({ protected: ['/note'] }));
    const { controller } = setup({ host });
    const edited = controller.edit('/note', '甲');
    expect(edited.ok).toBe(true);
    expect(edited.changed).toBe(true);

    // 队列里已有 /form/qty：父路径 /form 的新编辑被拒，不做静默折叠。
    expect(controller.edit('/form/qty', 2).ok).toBe(true);
    const parent = controller.edit('/form', { qty: 2 });
    expect(parent.ok).toBe(false);
    expect(parent.reason).toBe('invalid');
    expect(parent.error?.code).toBe('INVALID_FIELD');
    expect(parent.error?.path).toBe('/form');
  });

  it('17-类型两态：integer 现值可以改成小数，空值不能直接改成小数', () => {
    const { controller } = setup();
    const accepted = controller.edit('/form/qty', 1.5);
    expect(accepted.ok).toBe(true);
    expect(accepted.changed).toBe(true);
    expect(controller.validationFresh).toBe(false);

    const nullController = setup({ snapshot: snapshotWith({ data: { ...initialData(), form: { qty: null, amount: 10, note: '初始备注' } } }) });
    const rejected = nullController.controller.edit('/form/qty', 1.5);
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toBe('invalid');
    expect(rejected.error?.code).toBe('INVALID_FIELD');
    expect(nullController.controller.pending).toEqual([]);
  });

  it('17-合批复核：合并成一次 set 后对基线复验失败，整批不发送且状态不变', async () => {
    const { controller, host, clock } = setup({
      snapshot: snapshotWith({
        data: { ...initialData(), form: { qty: null, amount: 10, note: '初始备注' } },
      }),
    });
    expect(controller.edit('/form/qty', 1).ok).toBe(true);
    // 第二次编辑合并成一次 set 后，对基线（null）复验被拒。
    const rejected = controller.edit('/form/qty', 1.5);
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toBe('invalid');
    expect(rejected.error?.code).toBe('INVALID_FIELD');
    // 状态不变：待发差量仍是先前那一次赋值，工作值没有被改写。
    expect(controller.pending).toEqual([{ op: 'set', path: '/form/qty', value: 1 }]);
    expect((controller.data.form as Record<string, unknown>).qty).toBe(1);
    clock.advance(500);
    await host.waitForSave();
    // 被拒的合并批次从未发出。
    const sentValues = host.saveCalls.flatMap((call) =>
      call.changes
        .filter((change): change is { op: 'set'; path: string; value: unknown } => change.op === 'set')
        .map((change) => change.value),
    );
    expect(sentValues).not.toContain(1.5);
  });

  it('18-能力：有受信能力时超预算零发送，没有能力时不伪造更严限制', async () => {
    const limited = setup({
      capabilities: { ...CAPS, limits: { expandedBytes: 200 } },
    });
    limited.controller.edit('/note', '甲');
    const blocked = await limited.controller.flush();
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe('LIMIT_EXCEEDED');
    expect(limited.host.saveCalls).toHaveLength(0);
    expect(limited.controller.unsaved).toBe(true);

    const plain = setup();
    plain.controller.edit('/note', '甲');
    const saved = await plain.controller.flush();
    expect(saved.ok).toBe(true);
    expect(plain.host.saveCalls).toHaveLength(1);
  });

  it('18-能力：有受信能力时发批前复验完整快照', async () => {
    const { controller, host } = setup({ capabilities: CAPS });
    controller.edit('/note', '甲');
    const saved = await controller.flush();
    expect(saved.ok).toBe(true);
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.data.note).toBe('甲');
  });

  it('19-视图与释放：失焦不改变合并节奏，释放后不再产生副作用', async () => {
    const { controller, host, clock } = setup();
    controller.edit('/note', '甲');
    controller.blur('/note');
    clock.advance(500);
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);

    let notified = 0;
    const unsubscribe = controller.subscribe(() => {
      notified += 1;
    });
    controller.edit('/count', 2);
    expect(notified).toBeGreaterThan(0);
    unsubscribe();

    const afterUnsubscribe = notified;
    controller.dispose();
    controller.edit('/note', '乙');
    clock.advance(1000);
    await drain();
    expect(notified).toBe(afterUnsubscribe);
    expect(host.saveCalls).toHaveLength(1);
  });

  it('20-冲突：存在结果不明的在途批次时拒绝重新应用', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;
    controller.edit('/note', '甲');
    const flushing = controller.flush();
    const call = await host.waitForSave();
    call.fail({ code: 'HOST_UNAVAILABLE', message: '结果不明' });
    await flushing;
    controller.applyRemote(snapshotWith({ revision: 30, data: { ...initialData(), note: '远端值' } }));
    expect(controller.conflict).not.toBeNull();

    const before = host.saveCalls.length;
    const reapply = await controller.resolveConflict('reapply');
    expect(reapply.ok).toBe(false);
    expect(reapply.error?.code).toBe('OUTCOME_UNKNOWN');
    expect(host.saveCalls).toHaveLength(before);
    expect(controller.conflict).not.toBeNull();
  });

  it('1-计时归属：显式保存超时后不自动重发，新编辑才触发原包核对', async () => {
    const { controller, host, clock } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);

    host.rejectSave(0, { code: 'TIMEOUT', message: '结果不明' });
    await flushing;
    expect(controller.unsaved).toBe(true);
    expect(controller.inFlight).not.toBeNull();

    // 显式接管后遗留的调度被消费：推进很久也不会再发一笔。
    clock.advance(2000);
    await drain();
    expect(host.saveCalls).toHaveLength(1);

    // 新编辑之后才允许按原包核对。
    controller.edit('/count', 2);
    clock.advance(499);
    await drain();
    expect(host.saveCalls).toHaveLength(1);
    clock.advance(1);
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.mutationId).toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.baseRevision).toBe(host.saveCalls[0]?.baseRevision);
    expect(host.saveCalls[1]?.changes).toEqual(host.saveCalls[0]?.changes);
  });

  it('2-唯一未结批：确认全量时普通写超时，不另起新批也不丢差量', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);

    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    await drain();
    // 确认在等待普通写，还没有第二笔物理写。
    expect(host.saveCalls).toHaveLength(1);

    host.rejectSave(0, { code: 'TIMEOUT', message: '结果不明' });
    await flushing;
    const result = await confirming;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('OUTCOME_UNKNOWN');
    expect(host.saveCalls).toHaveLength(1);
    expect(host.maxConcurrentSaves).toBe(1);
    expect(controller.inFlight).not.toBeNull();
    expect(controller.data.note).toBe('甲');
  });

  it('2-唯一未结批：同 tick 确认全量后外部 flush 抢先，不并发第二笔也不丢待编辑', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    // 同 tick：确认先挂起等待，外部同步的 flush 立刻把待发差量发成一笔物理写。
    const confirming = controller.confirmResetAll(request);
    const flushing = controller.flush();
    await host.waitForSave();
    // 只有外部 flush 那一笔物理写：整卡批不与它并发。
    expect(host.saveCalls).toHaveLength(1);

    // 外部写成功落地：卡片版本前进，待编辑保留在已保存值里。
    host.releaseSave(0);
    const flushed = await flushing;
    expect(flushed.ok).toBe(true);

    const confirmed = await confirming;
    expect(confirmed.ok).toBe(false);
    expect(confirmed.error?.code).toBe('CONFIRMATION_STALE');
    expect(host.saveCalls).toHaveLength(1);
    expect(host.maxConcurrentSaves).toBe(1);
    expect(controller.data.note).toBe('甲');
  });

  it('2-唯一未结批：同 tick 确认全量遇外部 flush 超时，按原号拒绝且不并发', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    const flushing = controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);

    // 外部写结果不明：整卡批按原有结算语义拒绝，不另起新批。
    host.rejectSave(0, { code: 'TIMEOUT', message: '结果不明' });
    await flushing;
    const confirmed = await confirming;
    expect(confirmed.ok).toBe(false);
    expect(confirmed.error?.code).toBe('OUTCOME_UNKNOWN');
    expect(host.saveCalls).toHaveLength(1);
    expect(host.maxConcurrentSaves).toBe(1);
    expect(controller.inFlight).not.toBeNull();
    expect(controller.data.note).toBe('甲');
  });

  it('2-唯一未结批：冲突处置等待中的在途批次超时后不重放也不丢弃', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await host.waitForSave();

    // 在途期间收到更高版本的远端：进入冲突。
    controller.applyRemote(
      snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }),
    );
    expect(controller.conflict).not.toBeNull();

    const resolving = controller.resolveConflict('reapply');
    await drain();
    expect(host.saveCalls).toHaveLength(1);
    host.rejectSave(0, { code: 'TIMEOUT', message: '结果不明' });
    await flushing;
    const result = await resolving;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('OUTCOME_UNKNOWN');
    expect(host.saveCalls).toHaveLength(1);
    expect(host.maxConcurrentSaves).toBe(1);
    expect(controller.inFlight).not.toBeNull();
    expect(controller.conflict).not.toBeNull();
    expect(controller.data.note).toBe('甲');
  });

  it('2-唯一未结批：冲突处置等待中的在途批次超时后不丢弃本地差量', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await host.waitForSave();
    controller.applyRemote(
      snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }),
    );

    const resolving = controller.resolveConflict('discard');
    await drain();
    host.rejectSave(0, { code: 'TIMEOUT', message: '结果不明' });
    await flushing;
    const result = await resolving;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('OUTCOME_UNKNOWN');
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.inFlight).not.toBeNull();
    expect(controller.conflict).not.toBeNull();
    expect(controller.data.note).toBe('甲');
  });

  it('6-错卡响应：不是本卡的确认，保留原批并按原包核对', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);

    // 错卡是违规响应：不走正常处理，也不落账。
    host.replySaveRaw(
      0,
      snapshotWith({
        surfaceId: 'sf_other',
        revision: 8,
        data: { ...initialData(), note: '别卡值' },
      }),
    );
    const result = await flushing;
    expect(result.ok).toBe(false);
    expect(controller.snapshot.revision).toBe(7);
    expect(controller.data.note).toBe('甲');
    expect(controller.unsaved).toBe(true);
    expect(controller.inFlight).not.toBeNull();

    // 下一次显式核对用完整且相同的 Mutation。
    void controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.mutationId).toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.baseRevision).toBe(host.saveCalls[0]?.baseRevision);
    expect(host.saveCalls[1]?.changes).toEqual(host.saveCalls[0]?.changes);
  });

  it('15-重入：在途通知里再 flush 只加入同一次等待', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;
    let reentered: Promise<SaveResult> | null = null;
    let seen = false;
    controller.subscribe(() => {
      if (seen || controller.inFlight === null) {
        return;
      }
      seen = true;
      reentered = controller.flush();
    });

    controller.edit('/note', '甲');
    const first = controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);
    const second = reentered as Promise<SaveResult> | null;
    expect(second).not.toBeNull();

    let firstDone = false;
    let secondDone = false;
    void first.then(() => {
      firstDone = true;
    });
    void (second as Promise<SaveResult>).then(() => {
      secondDone = true;
    });
    await drain();
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);

    // 明确拒绝之后，两个等待看到同一个失败，且只有一笔物理写。
    host.rejectSave(0, { code: 'INVALID_FIELD', message: '不合法' });
    const results = await Promise.all([first, second as Promise<SaveResult>]);
    expect(results[0].ok).toBe(false);
    expect(results[1].ok).toBe(false);
    expect(results[1].error?.code).toBe('INVALID_FIELD');
    expect(host.saveCalls).toHaveLength(1);
  });

  it('15-重入：在途通知里释放控制器则不发出物理写', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;
    controller.subscribe(() => {
      if (controller.inFlight !== null) {
        controller.dispose();
      }
    });

    controller.edit('/note', '甲');
    const result = await controller.flush();
    expect(result.ok).toBe(false);
    expect(host.saveCalls).toHaveLength(0);
  });

  it('12-错误分类：继承属性名不是协议拒绝，未知码保留原包可核对', async () => {
    for (const code of ['constructor', 'toString', '不存在的码']) {
      const local = setup();
      local.host.holdSaves = true;
      local.controller.edit('/note', '甲');
      const flushing = local.controller.flush();
      const call = await local.host.waitForSave();
      call.fail({ code, message: '未知错误' });
      const result = await flushing;
      expect(result.ok).toBe(false);
      expect(local.controller.inFlight).not.toBeNull();
      expect(local.controller.unsaved).toBe(true);
      expect(local.controller.revoked).toBe(false);
    }

    // 对照：明确拒绝的差量回到队列，批次结清。
    const rejected = setup();
    rejected.host.holdSaves = true;
    rejected.controller.edit('/note', '甲');
    const flushing = rejected.controller.flush();
    const call = await rejected.host.waitForSave();
    call.fail({ code: 'INVALID_FIELD', message: '不合法' });
    await flushing;
    expect(rejected.controller.pending).toEqual([{ op: 'set', path: '/note', value: '甲' }]);
    expect(rejected.controller.inFlight).toBeNull();
    expect(rejected.controller.revoked).toBe(false);
  });

  it('14-组合：同路径还原被阻断，其他路径照常保存', async () => {
    const { controller, host, clock } = setup();
    controller.beginComposition('/note');
    const blocked = controller.reset('/note');
    expect(blocked.ok).toBe(true);
    expect(blocked.reason).toBe('composing');
    expect(blocked.changed).toBe(false);
    expect(controller.pending).toEqual([]);
    clock.advance(500);
    await drain();
    expect(host.saveCalls).toHaveLength(0);

    // 其他路径照常保存。
    controller.edit('/count', 3);
    clock.advance(500);
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);
    expect(host.saveCalls[0]?.changes).toEqual([{ op: 'set', path: '/count', value: 3 }]);
  });

  it('14-组合：结束组合即使没有新差量也发布一次清除', () => {
    const { controller } = setup();
    controller.beginComposition('/note');
    controller.updateComposition('/note', '原始备注');
    const seen: Array<string | null> = [];
    controller.subscribe(() => {
      seen.push(controller.composing);
    });

    const result = controller.endComposition('/note', '原始备注');
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(false);
    expect(controller.composing).toBeNull();
    expect(controller.composingText).toBeNull();
    expect(seen).toEqual([null]);
  });

  it('14-组合：冲突中结束组合也发布一次清除', () => {
    const { controller } = setup();
    controller.edit('/note', '甲');
    controller.beginComposition('/note');
    controller.applyRemote(
      snapshotWith({ revision: 8, data: { ...initialData(), note: '远端值' } }),
    );
    expect(controller.conflict).not.toBeNull();
    const seen: Array<string | null> = [];
    controller.subscribe(() => {
      seen.push(controller.composing);
    });

    const result = controller.endComposition('/note', '甲');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('conflict');
    expect(controller.composing).toBeNull();
    expect(controller.composingText).toBeNull();
    expect(seen).toEqual([null]);
  });

  it('14-组合：释放后结束组合不改状态', () => {
    const { controller } = setup();
    controller.beginComposition('/note');
    controller.dispose();
    const result = controller.endComposition('/note', '甲');
    expect(result.ok).toBe(false);
    expect(controller.composing).toBe('/note');
    expect(controller.pending).toEqual([]);
  });

  it('14-终止：撤权后迟到的保存失败不回显私有值也不发新请求', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdSaves = true;
    controller.edit('/note', '机密值');
    const flushing = controller.flush();
    await host.waitForSave();

    host.holdLoads = true;
    const observed = observeState(controller, () => controller.revoked);
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 30 });
    const read = await host.waitForLoad();
    read.fail({ code: 'ACCESS_DENIED', message: '无权访问' });
    await observed;
    expect(controller.revoked).toBe(true);
    const loadsBefore = host.loadCalls.length;

    // 迟到的明确拒绝：带私有载荷。
    host.rejectSave(0, {
      code: 'INVALID_FIELD',
      message: '字段不合法',
      data: { secret: '机密值' },
    });
    const result = await flushing;
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('机密值');
    expect(controller.data).toEqual({});
    expect(controller.snapshot.data).toEqual({});
    expect(controller.pending).toEqual([]);
    expect(host.loadCalls).toHaveLength(loadsBefore);
  });

  it('14-终止：撤权后迟到的冲突失败不重新回源也不恢复私有值', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdSaves = true;
    controller.edit('/note', '机密值');
    const flushing = controller.flush();
    await host.waitForSave();

    host.holdLoads = true;
    const observed = observeState(controller, () => controller.revoked);
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 30 });
    const read = await host.waitForLoad();
    read.fail({ code: 'SURFACE_EXPIRED', message: '卡片已过期' });
    await observed;
    expect(controller.revoked).toBe(true);
    const loadsBefore = host.loadCalls.length;

    host.rejectSave(0, {
      code: 'REVISION_CONFLICT',
      message: '版本落后',
      data: { snapshot: snapshotWith({ revision: 9, data: { ...initialData(), note: '机密值' } }) },
    });
    const result = await flushing;
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('机密值');
    expect(controller.conflict).toBeNull();
    expect(controller.data).toEqual({});
    expect(host.loadCalls).toHaveLength(loadsBefore);
  });

  it('14-终止：读取悬挂时释放，迟到的终止码不改状态', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdLoads = true;
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 30 });
    const read = await host.waitForLoad();

    controller.dispose();
    read.fail({ code: 'SURFACE_EXPIRED', message: '卡片已过期' });
    await read.completed;
    await drain();
    expect(controller.revoked).toBe(false);
    expect(controller.data.note).toBe('原始备注');
  });

  it('4-重放：远端收回写权时保留全部差量与冲突且零发送', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.snapshot = patchComponent(snapshotWith({ revision: 8 }), 'note', { writable: 'ai' });

    controller.edit('/note', '本地值');
    controller.edit('/count', 2);
    await controller.flush();
    expect(controller.conflict).not.toBeNull();

    const before = host.saveCalls.length;
    const reapply = await controller.resolveConflict('reapply');
    expect(reapply.ok).toBe(false);
    expect(reapply.error?.code).toBe('ACCESS_DENIED');
    expect(reapply.error?.path).toBe('/note');
    expect(host.saveCalls).toHaveLength(before);
    expect(controller.pending).toEqual([
      { op: 'set', path: '/note', value: '本地值' },
      { op: 'set', path: '/count', value: 2 },
    ]);
    expect(controller.data.note).toBe('本地值');
    expect(controller.snapshot.revision).toBe(7);
    expect(controller.conflict?.remote?.revision).toBe(8);
    expect(controller.conflict?.errors.length).toBeGreaterThan(0);
  });

  it('4-重放：远端只读时不换基线也不发送', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.snapshot = snapshotWith({ revision: 8, status: 'closed' });

    controller.edit('/note', '本地值');
    await controller.flush();
    expect(controller.conflict).not.toBeNull();

    const before = host.saveCalls.length;
    const reapply = await controller.resolveConflict('reapply');
    expect(reapply.ok).toBe(false);
    expect(reapply.error?.code).toBe('ACCESS_DENIED');
    expect(host.saveCalls).toHaveLength(before);
    expect(controller.snapshot.revision).toBe(7);
    expect(controller.conflict).not.toBeNull();
  });

  it('4-重放：候选超出已知预算时不换基线也不发送', async () => {
    const snapshot = snapshotWith({ revision: 8 });
    const savedBytes = new TextEncoder().encode(canonicalize(snapshot)).length;
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({
      host,
      capabilities: { ...CAPS, limits: { expandedBytes: savedBytes + 64 } },
    });
    host.snapshot = snapshotWith({
      revision: 8,
      data: { ...initialData(), note: '长'.repeat(2000) },
    });

    controller.edit('/count', 2);
    await controller.flush();
    expect(controller.conflict).not.toBeNull();

    const before = host.saveCalls.length;
    const reapply = await controller.resolveConflict('reapply');
    expect(reapply.ok).toBe(false);
    expect(reapply.error?.code).toBe('LIMIT_EXCEEDED');
    expect(host.saveCalls).toHaveLength(before);
    expect(controller.snapshot.revision).toBe(7);
    expect(controller.pending).toEqual([{ op: 'set', path: '/count', value: 2 }]);
  });

  it('4-重放：远端仍然可写时换新编号并以远端为基线', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.snapshot = snapshotWith({ revision: 8 });

    controller.edit('/note', '本地值');
    controller.edit('/count', 2);
    await controller.flush();
    expect(controller.conflict).not.toBeNull();

    const reapply = await controller.resolveConflict('reapply');
    expect(reapply.ok).toBe(true);
    expect(host.saveCalls[1]?.baseRevision).toBe(8);
    expect(host.saveCalls[1]?.mutationId).not.toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.changes).toEqual([
      { op: 'set', path: '/note', value: '本地值' },
      { op: 'set', path: '/count', value: 2 },
    ]);
    expect(controller.conflict).toBeNull();
  });

  it('4-重放：首批成功后后续队列失权则不发后批', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await host.waitForSave();
    controller.edit('/count', 2);

    // 宿主把 /count 收回只读：这是宿主自己的合法改写，仍走账本。
    host.transformApplied = (applied) =>
      patchComponent(applied, 'count', { writable: 'none' });
    host.releaseSave(0);
    const result = await flushing;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('ACCESS_DENIED');
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.pending).toEqual([{ op: 'set', path: '/count', value: 2 }]);
    expect(controller.unsaved).toBe(true);
  });

  it('9-整卡还原：还原候选超出已知预算时零发送且旧状态不变', async () => {
    const longNote = '长'.repeat(2000);
    const initial = { ...initialData(), note: longNote };
    const snapshot = snapshotWith({ data: { ...initialData(), note: '短' } });
    const savedBytes = new TextEncoder().encode(canonicalize(snapshot)).length;
    const host = new FakeHost(snapshot, initial);
    const { controller } = setup({
      host,
      snapshot,
      initialData: initial,
      capabilities: { ...CAPS, limits: { expandedBytes: savedBytes + 64 } },
    });

    controller.edit('/note', '改过的');
    const request = controller.requestResetAll();
    const result = await controller.confirmResetAll(request);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('LIMIT_EXCEEDED');
    expect(host.saveCalls).toHaveLength(0);
    expect(controller.pending).toEqual([{ op: 'set', path: '/note', value: '改过的' }]);
    expect(controller.data.note).toBe('改过的');
    expect(controller.humanTouched).toEqual(['/note']);
  });

  it('10-还原在途：先清保护再接新编辑，只读字段不由客户端伪造还原', async () => {
    const initial = { ...initialData(), locked: '初值锁定' };
    const snapshot = snapshotWith({ data: { ...initialData(), locked: '现值锁定' } });
    // 宿主与控制器共用用例给出的真实初值：整卡还原按它取值。
    const host = new FakeHost(snapshot, initial);
    host.holdSaves = true;
    const clock = new FakeClock();
    const controller = new SurfaceController(host, snapshot, {
      initialData: initial,
      now: clock.now,
      schedule: clock.schedule,
    });

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    await host.waitForSave();

    // 还原在途：获准字段回到初值，只读字段保持基线，人工保护先清空。
    expect(controller.data.note).toBe('原始备注');
    expect(controller.data.locked).toBe('现值锁定');
    expect(controller.humanTouched).toEqual([]);

    // 还原在途时的新编辑照常生效。
    const edited = controller.edit('/note', '甲');
    expect(edited.ok).toBe(true);
    expect(edited.changed).toBe(true);

    host.releaseSave(0);
    await confirming;
    expect(controller.pending).toEqual([{ op: 'set', path: '/note', value: '甲' }]);
    // 宿主的整卡还原按用例给出的真实初值落库，不写死默认初值。
    expect(host.snapshot.data).toEqual(initial);
  });

  it('10-还原在途：明确失败时旧队列在前新队列在后恢复', async () => {
    const host = new FakeHost(baseSnapshot());
    host.holdSaves = true;
    const { controller } = setup({ host });

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    await host.waitForSave();
    controller.edit('/count', 7);

    host.rejectSave(0, { code: 'INVALID_FIELD', message: '整卡还原不被允许' });
    const failed = await confirming;
    expect(failed.ok).toBe(false);
    expect(controller.pending).toEqual([
      { op: 'set', path: '/note', value: '甲' },
      { op: 'set', path: '/count', value: 7 },
    ]);
    expect(controller.unsaved).toBe(true);
  });

  it('10-候选归一化：宿主拒绝后已保存保护不丢，本地按原保护叠加', async () => {
    // 保护基线里有一条视图之外的路径：候选归一化会把它丢掉。
    const host = new FakeHost(snapshotWith({ protected: ['/视图外'] }));
    const { controller } = setup({ host, capabilities: CAPS });
    controller.edit('/count', 5);
    const failed = await controller.flush();
    expect(failed.ok).toBe(false);
    expect(controller.snapshot.protected).toEqual(['/视图外']);
    expect(controller.humanTouched).toEqual(['/视图外', '/count']);
  });

  it('8-令牌：旧申请填当前值仍失效，签发记录才是准据', async () => {
    const { controller, host } = setup();
    const request = controller.requestResetAll();
    controller.edit('/note', '甲');
    const refreshed = {
      ...request,
      revision: controller.snapshot.revision,
      generation: controller.generation,
    };

    const result = await controller.confirmResetAll(refreshed);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CONFIRMATION_STALE');
    expect(host.saveCalls).toHaveLength(0);
    expect(controller.pending).toEqual([{ op: 'set', path: '/note', value: '甲' }]);
  });

  it('8-令牌：等待普通写期间到期则整卡零发', async () => {
    const { controller, host, clock } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const flushing = controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);

    const confirming = controller.confirmResetAll({
      ...request,
      revision: controller.snapshot.revision,
      generation: controller.generation,
    });
    await drain();
    expect(host.saveCalls).toHaveLength(1);

    // 等待期间凭据到期，旧写明确拒绝之后也不发整卡还原。
    clock.advance(5 * 60 * 1000 + 1);
    host.rejectSave(0, { code: 'INVALID_FIELD', message: '不合法' });
    await flushing;
    const result = await confirming;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CONFIRMATION_STALE');
    expect(host.saveCalls).toHaveLength(1);
  });

  it('8-令牌：第一次整卡被拒后同一凭据不能再用', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;
    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    const call = await host.waitForSave();
    call.fail({ code: 'INVALID_FIELD', message: '整卡还原不被允许' });
    const first = await confirming;
    expect(first.ok).toBe(false);
    expect(host.saveCalls).toHaveLength(1);

    const second = await controller.confirmResetAll(request);
    expect(second.ok).toBe(false);
    expect(second.error?.code).toBe('CONFIRMATION_STALE');
    expect(host.saveCalls).toHaveLength(1);
  });

  it('8-令牌：并发双确认只发一笔整卡还原', async () => {
    const { controller, host } = setup();
    const request = controller.requestResetAll();
    const results = await Promise.all([
      controller.confirmResetAll(request),
      controller.confirmResetAll(request),
    ]);
    expect(host.saveCalls).toHaveLength(1);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const failed = results.find((result) => !result.ok);
    expect(failed?.error?.code).toBe('CONFIRMATION_STALE');
  });

  it('8-令牌：签发版本已失效且另有在途写者时立即作废，不被结果不明吞掉', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();

    // 第一笔写成功落地：卡片版本前进，签发记录里的版本已失效。
    const flushing = controller.flush();
    await host.waitForSave();
    host.releaseSave(0);
    await flushing;
    expect(controller.snapshot.revision).toBe(8);

    // 第二笔在途：它若超时会被判成结果不明。
    controller.edit('/count', 2);
    const secondFlush = controller.flush();
    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(2);

    let settled = false;
    const confirming = controller.confirmResetAll(request).then((result) => {
      settled = true;
      return result;
    });
    await drain();
    // 凭据已失效：在途写者还没结算，确认就必须已经作废。
    expect(settled).toBe(true);
    expect(host.saveCalls).toHaveLength(2);

    host.rejectSave(1, { code: 'TIMEOUT', message: '结果不明' });
    await secondFlush;
    const result = await confirming;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CONFIRMATION_STALE');
  });

  it('8-令牌：同版本两张不同令牌同时确认，已是整卡 writer 时后者不再补发第二笔', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;

    const first = controller.requestResetAll();
    const second = controller.requestResetAll();
    const confirmingFirst = controller.confirmResetAll(first);
    const confirmingSecond = controller.confirmResetAll(second);

    await host.waitForSave();
    expect(host.saveCalls).toHaveLength(1);

    // 前一笔明确失败。
    host.rejectSave(0, { code: 'INVALID_FIELD', message: '整卡还原不被允许' });
    const firstResult = await confirmingFirst;
    expect(firstResult.ok).toBe(false);
    expect(firstResult.error?.code).toBe('INVALID_FIELD');

    await drain();
    // 后继不因前一笔确定失败就补发第二笔整卡还原。
    expect(host.saveCalls).toHaveLength(1);
    const secondResult = await confirmingSecond;
    expect(secondResult.ok).toBe(false);
    expect(secondResult.error?.code).toBe('CONFIRMATION_STALE');
  });

  it('8-令牌：同 tick 两张不同令牌，首笔整卡同步抛错时后者不再补发第二笔', async () => {
    const host = new SyncThrowHost(baseSnapshot());
    const { controller } = setup({ host });

    const first = controller.requestResetAll();
    const second = controller.requestResetAll();
    const confirmingFirst = controller.confirmResetAll(first);
    const confirmingSecond = controller.confirmResetAll(second);

    await drain();
    // 首笔同步抛错也不清写槽：后继看到同一笔在途整卡写，不再补发第二笔。
    expect(host.attempts).toBe(1);
    const [firstResult, secondResult] = await Promise.all([confirmingFirst, confirmingSecond]);
    expect(firstResult.ok).toBe(false);
    expect(firstResult.error?.code).toBe('INVALID_FIELD');
    expect(secondResult.ok).toBe(false);
    expect(secondResult.error?.code).toBe('CONFIRMATION_STALE');
  });

  it('8-令牌：凭据不能跨实例使用', async () => {
    const first = setup();
    const second = setup();
    const request = first.controller.requestResetAll();
    const result = await second.controller.confirmResetAll(request);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CONFIRMATION_STALE');
    expect(second.host.saveCalls).toHaveLength(0);
    expect(first.host.saveCalls).toHaveLength(0);
  });

  it('3-冲突锁：错误里只有摘要时先锁后取，未取回前不能写', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdSaves = true;
    host.holdLoads = true;
    host.snapshot = snapshotWith({ revision: 8, data: { ...initialData(), note: '远端值' } });

    controller.edit('/note', '本地值');
    const flushing = controller.flush();
    const call = await host.waitForSave();
    // 宿主只给出标识与版本的摘要，不是完整快照。
    call.fail({
      code: 'REVISION_CONFLICT',
      message: '版本落后',
      data: { snapshot: { surfaceId: 'sf_1', revision: 8 } },
    });
    const result = await flushing;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('REVISION_CONFLICT');
    // 冲突先锁：远端还没有取回。
    expect(controller.conflict).not.toBeNull();
    expect(controller.conflict?.remote).toBeNull();

    // 未取回远端之前不写宿主，也不丢本地差量。
    const before = host.saveCalls.length;
    const flushed = await controller.flush();
    expect(flushed.ok).toBe(false);
    expect(flushed.error?.code).toBe('REVISION_CONFLICT');
    const discarded = await controller.resolveConflict('discard');
    expect(discarded.ok).toBe(false);
    expect(discarded.error?.code).toBe('REVISION_CONFLICT');
    expect(host.saveCalls).toHaveLength(before);
    expect(controller.pending).toEqual([{ op: 'set', path: '/note', value: '本地值' }]);
    expect(controller.data.note).toBe('本地值');
  });

  it('3-冲突锁：迟到的旧远端不覆盖已见的新远端', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdSaves = true;
    host.holdLoads = true;
    host.snapshot = snapshotWith({ revision: 8, data: { ...initialData(), note: '迟到值' } });

    controller.edit('/note', '本地值');
    const flushing = controller.flush();
    const call = await host.waitForSave();
    call.fail({ code: 'REVISION_CONFLICT', message: '版本落后' });
    await flushing;
    expect(controller.conflict?.remote).toBeNull();

    // 先注入更高版本的远端。
    controller.applyRemote(
      snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }),
    );
    expect(controller.conflict?.remote?.revision).toBe(9);

    // 旧回源随后才回：落后版本不采用，已有远端不被盖掉。
    const read = await host.waitForLoad();
    read.release();
    await read.completed;
    await drain();
    expect(controller.conflict?.remote?.revision).toBe(9);
    expect(controller.conflict?.remote?.data.note).toBe('远端值');
  });

  it('3-冲突锁：别卡与同版本快照都不解除冲突', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdSaves = true;
    host.holdLoads = true;
    host.snapshot = snapshotWith({ revision: 8, data: { ...initialData(), note: '远端值' } });

    controller.edit('/note', '本地值');
    const flushing = controller.flush();
    const call = await host.waitForSave();
    call.fail({ code: 'REVISION_CONFLICT', message: '版本落后' });
    await flushing;
    expect(controller.conflict).not.toBeNull();

    controller.applyRemote(snapshotWith({ surfaceId: 'sf_other', revision: 9 }));
    expect(controller.conflict?.remote).toBeNull();
    controller.applyRemote(snapshotWith({ revision: 7, data: { ...initialData(), note: '同版本' } }));
    expect(controller.conflict?.remote).toBeNull();
    expect(controller.conflict).not.toBeNull();
    expect(controller.data.note).toBe('本地值');
  });

  it('13-合并读取：突发通知只拉一条链，落后只补拉一次', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdLoads = true;

    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    const firstRead = await host.waitForLoad();
    expect(host.loadCalls).toHaveLength(1);

    // 突发通知只抬高目标，不再并发拉取。
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 9 });
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 10 });
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 10 });
    await drain();
    expect(host.loadCalls).toHaveLength(1);
    expect(controller.data.note).toBe('原始备注');

    // 落后的返回只补拉一次，拿到最高版本才更新。
    const observed = observeState(controller, () => controller.snapshot.revision === 10);
    host.snapshot = snapshotWith({ revision: 8, data: { ...initialData(), note: '落后值' } });
    firstRead.release();
    const secondRead = await host.waitForLoad();
    expect(host.loadCalls).toHaveLength(2);
    host.snapshot = snapshotWith({ revision: 10, data: { ...initialData(), note: '最新值' } });
    secondRead.release();
    await observed;
    expect(controller.data.note).toBe('最新值');
    expect(controller.snapshot.revision).toBe(10);
  });

  it('13-合并读取：补拉失败保留本地数据与已有冲突', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    controller.edit('/note', '本地值');
    controller.applyRemote(
      snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }),
    );
    expect(controller.conflict).not.toBeNull();

    host.holdLoads = true;
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 12 });
    const read = await host.waitForLoad();
    read.fail({ code: 'HOST_UNAVAILABLE', message: '临时不可用' });
    await read.completed;
    await drain();
    expect(controller.data.note).toBe('本地值');
    expect(controller.conflict).not.toBeNull();
    expect(controller.conflict?.remote?.revision).toBe(9);
    expect(controller.revoked).toBe(false);
  });

  it('11-预检：同版坏预检不能挤掉有效结果，合法结果可以替换', () => {
    const { controller } = setup({
      snapshot: snapshotWith({
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          issues: [{ severity: 'warning', path: '/note', message: '原结果' }],
        },
      }),
      currentRuleVersion: 'rv-1',
    });
    expect(controller.validationFresh).toBe(true);
    expect(controller.issues).toHaveLength(1);

    const badCandidates: SurfaceSnapshot[] = [
      // 自洽但来源版本与当前基线不符。
      snapshotWith({
        revision: 7,
        origin: { templateFingerprint: 'fp-别的', sourceVersion: 'sv-1' },
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-别的',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          issues: [{ severity: 'warning', path: '/note', message: '错误来源' }],
        },
      }),
      // 规则版本不符。
      snapshotWith({
        revision: 7,
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-别的',
          issues: [],
        },
      }),
      // 到期时间不可解析。
      snapshotWith({
        revision: 7,
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          expiresAt: '不是日期',
          issues: [],
        },
      }),
      // 到期时刻正好等于现在。
      snapshotWith({
        revision: 7,
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          expiresAt: new Date(1_700_000_000_000).toISOString(),
          issues: [],
        },
      }),
      // 已经过期。
      snapshotWith({
        revision: 7,
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          expiresAt: new Date(1_699_999_999_999).toISOString(),
          issues: [],
        },
      }),
    ];
    for (const candidate of badCandidates) {
      controller.applyRemote(candidate);
      expect(controller.validationFresh).toBe(true);
      expect(controller.issues).toHaveLength(1);
      expect(controller.issues[0]?.message).toBe('原结果');
    }

    // 合法的新结果可以替换。
    controller.applyRemote(
      snapshotWith({
        revision: 7,
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          issues: [{ severity: 'warning', path: '/count', message: '新结果' }],
        },
      }),
    );
    expect(controller.validationFresh).toBe(true);
    expect(controller.issues[0]?.message).toBe('新结果');
  });

  it('11-预检：舍弃到自带新鲜预检的远端后立即恢复新鲜', async () => {
    const { controller, host } = setup();
    host.snapshot = snapshotWith({
      revision: 8,
      validation: {
        dataRevision: 8,
        templateFingerprint: 'fp-1',
        sourceVersion: 'sv-1',
        ruleVersion: 'rv-1',
        issues: [{ severity: 'warning', path: '/note', message: '远端结果' }],
      },
    });

    controller.edit('/note', '本地值');
    await controller.flush();
    expect(controller.conflict).not.toBeNull();
    expect(controller.validationFresh).toBe(false);

    const discarded = await controller.resolveConflict('discard');
    expect(discarded.ok).toBe(true);
    expect(controller.validationFresh).toBe(true);
    expect(controller.issues[0]?.message).toBe('远端结果');
  });

  it('12-回执：公开快照投影合并后的回执且状态版本不回退', async () => {
    const { controller, host } = setup();
    host.nextReceipt = (operationId) => ({
      operationId,
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 5,
      revision: 7,
      receipt: { detail: '终态' },
    });

    controller.applyRemote(
      snapshotWith({
        revision: 7,
        receipts: [
          {
            operationId: 'op_1',
            actionId: 'analyze',
            status: 'pending',
            statusVersion: 2,
            revision: 7,
          },
        ],
      }),
    );
    expect(controller.snapshot.receipts).toEqual([
      {
        operationId: 'op_1',
        actionId: 'analyze',
        status: 'pending',
        statusVersion: 2,
        revision: 7,
      },
    ]);

    // 事件触发的查询拿到终态：公开快照立即可读。
    host.emit({
      type: 'ui_operation',
      surfaceId: 'sf_1',
      revision: 7,
      operationId: 'op_1',
      statusVersion: 5,
    });
    await drain();
    const receipts = controller.snapshot.receipts ?? [];
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.statusVersion).toBe(5);
    expect(receipts[0]?.status).toBe('succeeded');
    expect(receipts[0]?.receipt).toEqual({ detail: '终态' });

    // 更高版本快照带来的低状态版本不回退，重复状态也不改。
    controller.applyRemote(
      snapshotWith({
        revision: 8,
        receipts: [
          {
            operationId: 'op_1',
            actionId: 'analyze',
            status: 'pending',
            statusVersion: 3,
            revision: 8,
          },
        ],
      }),
    );
    expect(controller.snapshot.receipts?.[0]?.statusVersion).toBe(5);
    controller.applyRemote(
      snapshotWith({
        revision: 8,
        receipts: [
          {
            operationId: 'op_1',
            actionId: 'analyze',
            status: 'succeeded',
            statusVersion: 5,
            revision: 8,
          },
        ],
      }),
    );
    expect(controller.snapshot.receipts?.[0]?.statusVersion).toBe(5);
    expect(controller.snapshot.receipts).toHaveLength(1);
  });

  it('12-回执：查询返回错号时不入表', async () => {
    const { controller, host } = setup();
    host.holdOperations = true;
    host.emit({
      type: 'ui_operation',
      surfaceId: 'sf_1',
      revision: 7,
      operationId: 'op_1',
      statusVersion: 9,
    });
    // 错号是违规响应：走 replyRaw，不走正常读取结果。
    const call = await host.waitForOperation('op_1');
    call.replyRaw({
      operationId: 'op_别的',
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 9,
      revision: 7,
    });
    await call.completed;
    await drain();
    expect(controller.snapshot.receipts ?? []).toEqual([]);
  });

  it('12-回执：applyReceipt 按状态版本合并且不改数据与版本', () => {
    const { controller } = setup();
    controller.applyReceipt({
      operationId: 'op_1',
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 4,
      revision: 7,
    });
    expect(controller.snapshot.receipts).toEqual([
      {
        operationId: 'op_1',
        actionId: 'analyze',
        status: 'succeeded',
        statusVersion: 4,
        revision: 7,
      },
    ]);

    // 低版本不回退。
    controller.applyReceipt({
      operationId: 'op_1',
      actionId: 'analyze',
      status: 'pending',
      statusVersion: 3,
      revision: 7,
    });
    expect(controller.snapshot.receipts?.[0]?.statusVersion).toBe(4);
    expect(controller.snapshot.revision).toBe(7);
    expect(controller.data.note).toBe('原始备注');
  });

  it('11-宿主错误：终止码撤权，冲突码进入冲突，其他错误不改状态', async () => {
    const { controller, host } = setup();
    host.snapshot = snapshotWith({
      revision: 8,
      data: { ...initialData(), note: '远端值' },
    });

    controller.handleHostError({ code: 'HOST_UNAVAILABLE', message: '临时不可用' });
    expect(controller.revoked).toBe(false);
    expect(controller.conflict).toBeNull();
    expect(controller.data.note).toBe('原始备注');
    expect(host.saveCalls).toHaveLength(0);

    const observed = observeState(controller, () => controller.conflict?.remote?.revision === 8);
    controller.handleHostError({ code: 'REVISION_CONFLICT', message: '版本落后' });
    expect(controller.conflict).not.toBeNull();
    await observed;
    expect(controller.conflict?.remote?.revision).toBe(8);
    expect(host.saveCalls).toHaveLength(0);

    controller.handleHostError({ code: 'ACCESS_DENIED', message: '无权访问' });
    expect(controller.revoked).toBe(true);
    expect(controller.data).toEqual({});
  });

  it('16-验收：同包已落库但首回包丢失时按原号核对且不增版本', async () => {
    const { controller, host } = setup();
    host.loseNextResponse = true;

    controller.edit('/note', '甲');
    await controller.flush();
    expect(host.saveCalls).toHaveLength(1);
    // 宿主已落库，只是回包丢了。
    expect(host.snapshot.revision).toBe(8);
    expect(controller.unsaved).toBe(true);
    expect(controller.inFlight).not.toBeNull();

    // 原号核对：宿主返回同一结果，不再增版本。
    await controller.flush();
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.mutationId).toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.baseRevision).toBe(host.saveCalls[0]?.baseRevision);
    expect(host.saveCalls[1]?.changes).toEqual(host.saveCalls[0]?.changes);
    expect(host.snapshot.revision).toBe(8);
    expect(controller.snapshot.revision).toBe(8);
    expect(controller.unsaved).toBe(false);

    // 新批以 v8 为基线升到 v9。
    controller.edit('/count', 2);
    await controller.flush();
    expect(host.saveCalls).toHaveLength(3);
    expect(host.saveCalls[2]?.baseRevision).toBe(8);
    expect(host.snapshot.revision).toBe(9);
  });

  it('16-验收：新编号带过时基线时被宿主按条件写拒绝', async () => {
    const { controller, host } = setup();
    controller.edit('/note', '甲');
    await controller.flush();
    expect(host.snapshot.revision).toBe(8);

    // 停在 v7 的控制器发出的新编号请求，宿主按条件写拒绝。
    const stale = new SurfaceController(host, baseSnapshot(), { initialData: initialData() });
    stale.edit('/note', '乙');
    const result = await stale.flush();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('REVISION_CONFLICT');
    expect(host.snapshot.revision).toBe(8);
  });

  it('16-验收：单项还原明确发 reset，必填错误随新版本生效', async () => {
    const { controller, host } = setup();
    host.nextValidation = {
      dataRevision: 8,
      templateFingerprint: 'fp-1',
      sourceVersion: 'sv-1',
      ruleVersion: 'rv-1',
      issues: [{ severity: 'error', path: '/form/qty', message: '数量必填' }],
    };

    controller.edit('/form/qty', 5);
    await controller.flush();
    expect(host.saveCalls[0]?.changes).toEqual([{ op: 'set', path: '/form/qty', value: 5 }]);

    // 保存之后预检按新版本生效：路径正确且不可提交。
    expect(controller.validationFresh).toBe(true);
    expect(controller.issues[0]?.path).toBe('/form/qty');
    expect(controller.canSubmit).toBe(false);

    const reopened = new SurfaceController(host, host.snapshot, { initialData: initialData() });
    expect(reopened.validationFresh).toBe(true);
    expect(reopened.issues[0]?.path).toBe('/form/qty');
    expect(reopened.canSubmit).toBe(false);

    // 单项还原明确发 reset。
    controller.reset('/form/qty');
    await controller.flush();
    expect(host.saveCalls[1]?.changes).toEqual([{ op: 'reset', path: '/form/qty' }]);
  });

  it('16-验收：同形合法对照没有必填错误时可以提交', async () => {
    const { controller, host } = setup();
    host.nextValidation = {
      dataRevision: 8,
      templateFingerprint: 'fp-1',
      sourceVersion: 'sv-1',
      ruleVersion: 'rv-1',
      issues: [],
    };

    const edited = controller.edit('/form/qty', null);
    expect(edited.ok).toBe(true);
    await controller.flush();
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.validationFresh).toBe(true);
    expect(controller.issues).toEqual([]);
    expect(controller.canSubmit).toBe(true);
  });

  it('16-验收：零值与假值都真实保存并能重开', async () => {
    const { controller, host } = setup();

    expect(controller.edit('/count', 0).ok).toBe(true);
    expect(controller.edit('/form/flag', false).ok).toBe(true);
    await controller.flush();
    expect(host.saveCalls[0]?.changes).toEqual([
      { op: 'set', path: '/count', value: 0 },
      { op: 'set', path: '/form/flag', value: false },
    ]);
    expect(host.snapshot.data.count).toBe(0);

    const reopened = new SurfaceController(host, host.snapshot, { initialData: initialData() });
    expect(reopened.data.count).toBe(0);
    expect(asRecord(reopened.data.form).flag).toBe(false);
  });

  it('16-验收：受信能力缺必要根与动作时本地拒，不传能力时交给宿主', async () => {
    const limited = setup({
      capabilities: { ...CAPS, components: ['TextInput'] },
    });
    limited.controller.edit('/note', '甲');
    const blocked = await limited.controller.flush();
    expect(blocked.ok).toBe(false);
    // 本地拒：能力缺必要根与动作时整批不发。
    expect(blocked.error?.code).toBe('INVALID_FIELD');
    expect(limited.host.saveCalls).toHaveLength(0);
    expect(limited.controller.unsaved).toBe(true);

    const plain = setup();
    plain.controller.edit('/note', '甲');
    const saved = await plain.controller.flush();
    expect(saved.ok).toBe(true);
    expect(plain.host.saveCalls).toHaveLength(1);
  });

  it('16-验收：失焦时问题、计数与保护都不变', () => {
    const { controller, host, clock } = setup({
      snapshot: snapshotWith({
        validation: {
          dataRevision: 7,
          templateFingerprint: 'fp-1',
          sourceVersion: 'sv-1',
          ruleVersion: 'rv-1',
          issues: [{ severity: 'warning', path: '/note', message: '提示仍在' }],
        },
      }),
    });
    const before = controller.issues;
    expect(before).toHaveLength(1);
    const result = controller.edit('/note', '原始备注');
    expect(result.changed).toBe(false);
    controller.blur('/note');
    clock.advance(1000);
    expect(host.saveCalls).toHaveLength(0);
    expect(controller.issues).toEqual(before);
    expect(controller.editedCount).toBe(0);
    expect(controller.humanTouched).toEqual([]);
  });

  it('7-值所有权：入队值与公开 getter 不共享可变引用', () => {
    const { controller } = setup();
    const original = { tag: '甲', nested: { deep: 1 } };
    const edited = controller.edit('/form/meta', original);
    expect(edited.ok).toBe(true);
    expect(edited.changed).toBe(true);

    // 调用方事后改自己的对象：已入队的差量不受影响。
    original.tag = '调用方改';
    original.nested.deep = 99;
    expect(controller.pending).toEqual([
      { op: 'set', path: '/form/meta', value: { tag: '甲', nested: { deep: 1 } } },
    ]);

    // 公开 getter 交付的副本被外部改写：内部状态不受影响。
    const form = asRecord(controller.data.form);
    asRecord(form.meta).tag = '外部改';
    const pendingChange = controller.pending[0];
    if (pendingChange === undefined || pendingChange.op !== 'set') {
      throw new Error('期望一条 set 差量');
    }
    const pendingValue = asRecord(pendingChange.value);
    pendingValue.tag = '外部改二';
    asRecord(pendingValue.nested).deep = 42;

    expect(controller.pending).toEqual([
      { op: 'set', path: '/form/meta', value: { tag: '甲', nested: { deep: 1 } } },
    ]);
    expect(asRecord(controller.data.form).meta).toEqual({
      tag: '甲',
      nested: { deep: 1 },
    });
    expect(controller.generation).toBe(1);
  });

  it('7-值所有权：端口改收到的请求体不改变原号核对载荷', async () => {
    const { controller, host } = setup();
    host.holdSaves = true;
    // 端口改收到的请求体：只观察实际收到的入参。
    host.onSaveReceived = (mutation) => {
      const change = mutation.changes[0];
      if (change !== undefined && change.op === 'set') {
        const value = asRecord(change.value);
        value.tag = '端口改';
        asRecord(value.nested).deep = 77;
      }
    };

    controller.edit('/form/meta', { tag: '甲', nested: { deep: 1 } });
    const flushing = controller.flush();
    const first = await host.waitForSave();
    first.fail({ code: 'TIMEOUT', message: '结果不明' });
    const firstResult = await flushing;
    expect(firstResult.ok).toBe(false);
    expect(controller.inFlight).not.toBeNull();

    const checking = controller.flush();
    const second = await host.waitForSave();
    second.release();
    await checking;
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.mutationId).toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.baseRevision).toBe(host.saveCalls[0]?.baseRevision);
    expect(host.saveCalls[1]?.changes).toEqual([
      { op: 'set', path: '/form/meta', value: { tag: '甲', nested: { deep: 1 } } },
    ]);
  });

  it('21-终止：撤权后迟到的保存成功不复活控制器', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.holdSaves = true;
    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await host.waitForSave();
    host.holdLoads = true;
    const observed = observeState(controller, () => controller.revoked);
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 30 });
    const read = await host.waitForLoad();
    read.fail({ code: 'ACCESS_DENIED', message: '无权访问' });
    await observed;
    expect(controller.revoked).toBe(true);

    host.releaseSave();
    await flushing;
    expect(controller.revoked).toBe(true);
    expect(controller.data).toEqual({});
    expect(controller.snapshot.data).toEqual({});
  });
});