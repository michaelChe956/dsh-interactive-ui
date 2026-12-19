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
import { canonicalize } from '@iui/protocol';
import type {
  Capabilities,
  Change,
  Confirmation,
  DispatchIntent,
  FileRef,
  HostEvent,
  HostPort,
  Mutation,
  Receipt,
  SurfaceId,
  SurfaceSnapshot,
  ValidationState,
} from '@iui/protocol';

import { SurfaceController, type ControllerOptions, type SaveResult } from '../src/index.js';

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

function deepCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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
function initialData(): Record<string, unknown> {
  return {
    form: {
      qty: 1,
      amount: 10,
      note: '初始备注',
      meta: { tag: '初值', nested: { deep: 1 } },
      tags: ['初始'],
      flag: true,
    },
    note: '原始备注',
    count: 1,
    period: null,
    locked: '锁定',
    rows: { r1: { amount: 5 } },
  };
}

function baseSnapshot(): SurfaceSnapshot {
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'sf_1',
    revision: 7,
    status: 'open',
    title: '填单',
    summary: '摘要',
    view: {
      modes: ['inline', 'fullscreen'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['form', 'note', 'count', 'period', 'locked', 'rows', 'go'] },
        {
          id: 'form',
          type: 'Form',
          bind: '/form',
          writable: 'user',
          schema: {
            type: 'object',
            properties: {
              qty: { type: 'integer' },
              amount: { type: 'number' },
              note: { type: 'string' },
              meta: { type: 'object' },
              tags: { type: 'array' },
              flag: { type: 'boolean' },
            },
          },
          fieldMeta: [{ path: '/form/note', label: '表单备注', writable: 'ai' }],
        },
        { id: 'note', type: 'TextInput', bind: '/note', writable: 'user' },
        { id: 'count', type: 'NumberInput', bind: '/count', writable: 'both' },
        {
          id: 'period',
          type: 'Choice',
          bind: '/period',
          writable: 'ai',
          options: [{ value: '2026', label: '2026' }],
        },
        { id: 'locked', type: 'TextInput', bind: '/locked', writable: 'none' },
        { id: 'rows', type: 'Table', bind: '/rows', columns: ['amount'] },
        { id: 'go', type: 'Button', actionId: 'analyze' },
      ],
      actions: [{ id: 'analyze', kind: 'agent', read: ['/note'] }],
    },
    data: initialData(),
    actions: [{ id: 'analyze', kind: 'agent', prepare: 'none', executable: true, terminal: false }],
    origin: { templateFingerprint: 'fp-1', sourceVersion: 'sv-1' },
    validation: {
      dataRevision: 7,
      templateFingerprint: 'fp-1',
      sourceVersion: 'sv-1',
      ruleVersion: 'rv-1',
      issues: [],
    },
  };
}

function snapshotWith(overrides: Partial<SurfaceSnapshot>): SurfaceSnapshot {
  return Object.assign(baseSnapshot(), overrides);
}

/** 宿主替身：可注入延迟、失败、冲突与事件。 */
class FakeHost implements HostPort {
  readonly saveCalls: Mutation[] = [];
  readonly loadCalls: SurfaceId[] = [];
  readonly operationCalls: string[] = [];
  /** 同时在途的物理写数量与历史峰值：用来断言同一时刻只有一笔写。 */
  activeSaves = 0;
  maxConcurrentSaves = 0;
  snapshot: SurfaceSnapshot;
  manualSave = false;
  /** 落库成功但回包丢失一次：模拟宿主已受理而响应丢了。 */
  loseNextResponse = false;
  /** 落库后随快照给出的预检。 */
  nextValidation: ValidationState | null = null;
  /** 同一编号只受理一次：重发同一编号时返回同一结果。 */
  private readonly byMutationId = new Map<
    string,
    { mutation: Mutation; snapshot: SurfaceSnapshot }
  >();
  saveHandler: ((mutation: Mutation) => Promise<SurfaceSnapshot>) | null = null;
  loadHandler: ((id: SurfaceId) => Promise<SurfaceSnapshot>) | null = null;
  operationHandler: ((id: SurfaceId, operationId: string) => Promise<Receipt>) | null = null;
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private readonly manualSaves: Array<{
    mutation: Mutation;
    resolve: (snapshot: SurfaceSnapshot) => void;
    reject: (reason: unknown) => void;
  }> = [];

  constructor(snapshot: SurfaceSnapshot) {
    this.snapshot = snapshot;
  }

  async save(id: SurfaceId, mutation: Mutation): Promise<SurfaceSnapshot> {
    // 每次调用立即记录独立深副本：端口之后改收到的对象不会改掉记录。
    this.saveCalls.push(deepCopy(mutation));
    this.activeSaves += 1;
    this.maxConcurrentSaves = Math.max(this.maxConcurrentSaves, this.activeSaves);
    try {
      if (this.saveHandler !== null) {
        return await this.saveHandler(mutation);
      }
      if (this.manualSave) {
        const { promise, resolve, reject } = Promise.withResolvers<SurfaceSnapshot>();
        this.manualSaves.push({ mutation, resolve, reject });
        return await promise;
      }
      const known = this.byMutationId.get(mutation.mutationId);
      if (known !== undefined) {
        // 同号同包：返回同一结果，不再增版本；同号异包按冲突拒绝。
        if (JSON.stringify(known.mutation) === JSON.stringify(mutation)) {
          return known.snapshot;
        }
        throw { code: 'REVISION_CONFLICT', message: '同一编号的请求体不同' };
      }
      // 条件写：基线版本必须与当前版本一致。
      if (mutation.baseRevision !== this.snapshot.revision) {
        throw { code: 'REVISION_CONFLICT', message: '基线版本落后' };
      }
      const next = this.apply(mutation);
      this.byMutationId.set(mutation.mutationId, {
        mutation: deepCopy(mutation),
        snapshot: next,
      });
      if (this.loseNextResponse) {
        this.loseNextResponse = false;
        throw { code: 'TIMEOUT', message: '回包丢失' };
      }
      return next;
    } finally {
      this.activeSaves -= 1;
    }
  }

  async load(id: SurfaceId): Promise<SurfaceSnapshot> {
    this.loadCalls.push(id);
    if (this.loadHandler !== null) {
      return this.loadHandler(id);
    }
    return this.snapshot;
  }

  async dispatch(_id: SurfaceId, _intent: DispatchIntent): Promise<Confirmation | Receipt> {
    throw new Error('未使用的派发入口');
  }

  async getOperation(id: SurfaceId, operationId: string): Promise<Receipt> {
    this.operationCalls.push(operationId);
    if (this.operationHandler !== null) {
      return this.operationHandler(id, operationId);
    }
    return {
      operationId,
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 1,
      revision: this.snapshot.revision,
    };
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async pickFile(): Promise<FileRef[]> {
    return [];
  }

  async openFile(_ref: FileRef): Promise<void> {
    // 测试替身不需要真实文件。
  }

  emit(event: HostEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  /** 结清一笔手动保存。 */
  releaseSave(index = 0, snapshot?: SurfaceSnapshot): void {
    const pending = this.manualSaves[index];
    if (pending === undefined) {
      throw new Error('没有待结清的在途保存');
    }
    this.manualSaves.splice(index, 1);
    pending.resolve(snapshot ?? this.apply(pending.mutation));
  }

  /** 让一笔手动保存失败。 */
  rejectSave(index = 0, reason: unknown): void {
    const pending = this.manualSaves[index];
    if (pending === undefined) {
      throw new Error('没有待结清的在途保存');
    }
    this.manualSaves.splice(index, 1);
    pending.reject(reason);
  }

  /** 宿主侧的落库：应用差量、更新版本、登记人工保护。 */
  apply(mutation: Mutation): SurfaceSnapshot {
    const data = applyHostChanges(this.snapshot.data, mutation.changes);
    const protectedPaths = new Set(this.snapshot.protected ?? []);
    let resetAll = false;
    for (const change of mutation.changes) {
      if (change.op === 'resetAll') {
        resetAll = true;
        continue;
      }
      if (change.op === 'set') {
        protectedPaths.add(change.path);
        continue;
      }
      protectedPaths.delete(change.path);
    }
    if (resetAll) {
      protectedPaths.clear();
    }
    const next: SurfaceSnapshot = {
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      data,
      protected: [...protectedPaths],
    };
    if (this.nextValidation !== null) {
      next.validation = { ...this.nextValidation, dataRevision: next.revision };
      this.nextValidation = null;
    }
    this.snapshot = next;
    return this.snapshot;
  }
}

/** 宿主侧的差量应用：独立于被测实现，避免用被测代码生成预期。 */
function applyHostChanges(
  data: Record<string, unknown>,
  changes: readonly Change[],
): Record<string, unknown> {
  let result = deepCopy(data);
  for (const change of changes) {
    if (change.op === 'resetAll') {
      result = deepCopy(initialData());
      continue;
    }
    if (change.op === 'reset') {
      setPath(result, change.path, getPath(initialData(), change.path) ?? null);
      continue;
    }
    setPath(result, change.path, change.value);
  }
  return result;
}

function getPath(data: unknown, path: string): unknown {
  let current: unknown = data;
  for (const segment of path.slice(1).split('/')) {
    if (Array.isArray(current)) {
      current = current[Number(segment)];
      continue;
    }
    if (typeof current === 'object' && current !== null) {
      current = (current as Record<string, unknown>)[segment];
      continue;
    }
    return undefined;
  }
  return current;
}

function setPath(data: unknown, path: string, value: unknown): void {
  const segments = path.slice(1).split('/');
  let current: unknown = data;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] as string;
    if (typeof current !== 'object' || current === null) {
      return;
    }
    const holder = current as Record<string, unknown>;
    if (holder[segment] === undefined || holder[segment] === null) {
      holder[segment] = {};
    }
    current = holder[segment];
  }
  const last = segments[segments.length - 1] as string;
  if (typeof current === 'object' && current !== null) {
    (current as Record<string, unknown>)[last] = value;
  }
}

/** 可控时钟与调度器。 */
class FakeClock {
  private current = 1_700_000_000_000;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  readonly now = (): number => this.current;

  readonly schedule = (fn: () => void, ms: number): (() => void) => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { at: this.current + ms, fn });
    return () => {
      this.timers.delete(id);
    };
  };

  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      let picked: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (picked === null || timer.at < picked.at)) {
          picked = { id, at: timer.at, fn: timer.fn };
        }
      }
      if (picked === null) {
        break;
      }
      this.timers.delete(picked.id);
      this.current = picked.at;
      picked.fn();
    }
    this.current = target;
  }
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
  const host = params.host ?? new FakeHost(baseSnapshot());
  const options: ControllerOptions = {
    initialData: params.initialData ?? initialData(),
    now: clock.now,
    schedule: clock.schedule,
  };
  if (params.capabilities !== undefined) {
    options.capabilities = params.capabilities;
  }
  if (params.currentRuleVersion !== undefined) {
    options.currentRuleVersion = params.currentRuleVersion;
  }
  const controller = new SurfaceController(host, params.snapshot ?? host.snapshot, options);
  return { controller, host, clock };
}

/** 让已排队的微任务与宿主回调跑完。 */
async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

describe('草稿控制器', () => {
  it('1-合并保存：连续编辑只发一批，flush 立即发，在途期间的编辑进入下一批', async () => {
    const { controller, host, clock } = setup();
    host.manualSave = true;

    controller.edit('/note', '一');
    controller.edit('/note', '二');
    controller.edit('/note', '三');
    clock.advance(500);
    await settle();
    expect(host.saveCalls).toHaveLength(1);
    expect(host.saveCalls[0]?.changes).toEqual([{ op: 'set', path: '/note', value: '三' }]);
    expect(host.saveCalls[0]?.baseRevision).toBe(7);
    expect(host.saveCalls[0]?.mutationId).toMatch(/^mut_[0-9a-f]{24}$/);

    // 在途期间再编辑：并入下一批，不混进在途请求。
    controller.edit('/count', 2);
    clock.advance(500);
    await settle();
    expect(host.saveCalls).toHaveLength(1);

    host.releaseSave();
    await settle();
    clock.advance(500);
    await settle();
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.baseRevision).toBe(8);
    expect(host.saveCalls[1]?.changes).toEqual([{ op: 'set', path: '/count', value: 2 }]);
  });

  it('1-合并保存：flush 立即发送，并发 flush 共享同一在途', async () => {
    const { controller, host } = setup();
    host.manualSave = true;

    controller.edit('/note', '甲');
    const first = controller.flush();
    const second = controller.flush();
    await settle();
    expect(host.saveCalls).toHaveLength(1);
    host.releaseSave();
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(host.saveCalls).toHaveLength(1);
  });

  it('2-结果不明：不自动重试不换号，flush 用原号原包核对后才发下一批', async () => {
    const { controller, host, clock } = setup();
    let calls = 0;
    host.saveHandler = async (mutation) => {
      calls += 1;
      if (calls === 1) {
        throw { code: 'TIMEOUT', message: '结果不明' };
      }
      return host.apply(mutation);
    };

    controller.edit('/note', '甲');
    clock.advance(500);
    await settle();
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.unsaved).toBe(true);
    expect(controller.canSubmit).toBe(false);
    expect(controller.inFlight).not.toBeNull();

    // 又编辑：不自动重试，也不把新编辑混进未决请求。
    controller.edit('/count', 2);
    await settle();
    expect(host.saveCalls).toHaveLength(1);
    expect(controller.pending).toEqual([{ op: 'set', path: '/count', value: 2 }]);

    // 显式 flush：用原编号与原请求体核对。
    await controller.flush();
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.mutationId).toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.changes).toEqual(host.saveCalls[0]?.changes);

    // 前批结论明确后才发下一批，且换新编号。
    clock.advance(500);
    await settle();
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

    let bCalls = 0;
    hostB.saveHandler = async (mutation) => {
      bCalls += 1;
      if (bCalls === 1) {
        throw { code: 'REVISION_CONFLICT', message: '版本落后' };
      }
      return hostB.apply(mutation);
    };
    hostB.snapshot = hostA.snapshot;

    controllerB.edit('/note', '乙');
    const result = await controllerB.flush();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('REVISION_CONFLICT');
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
    host.saveHandler = async () => {
      throw { code: 'REVISION_CONFLICT', message: '版本落后' };
    };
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
    host.saveHandler = async () => {
      throw { code: 'REVISION_CONFLICT', message: '版本落后' };
    };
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
    host.manualSave = true;
    controller.edit('/note', '本地值');
    const flushing = controller.flush();
    await settle();
    controller.applyRemote(snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }));
    expect(controller.conflict).not.toBeNull();

    host.releaseSave(0, snapshotWith({ revision: 8, data: { ...initialData(), note: '晚到值' } }));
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
    host.saveHandler = async () => {
      throw { code: 'INVALID_FIELD', message: '整卡还原不被允许' };
    };
    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const failed = await controller.confirmResetAll(request);
    expect(failed.ok).toBe(false);
    expect(controller.pending).toEqual([{ op: 'set', path: '/note', value: '甲' }]);
    expect(controller.unsaved).toBe(true);

    const kept = setup();
    kept.host.manualSave = true;
    kept.controller.edit('/note', '甲');
    const keptRequest = kept.controller.requestResetAll();
    const flushing = kept.controller.confirmResetAll(keptRequest);
    await settle();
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
    await settle();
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
    await settle();
    expect(host.saveCalls).toHaveLength(0);
    expect(controller.composing).toBe('/note');
    expect(controller.composingText).toBe('拼音');

    const result = controller.endComposition('/note', '拼音');
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(controller.composing).toBeNull();
    clock.advance(500);
    await settle();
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
    await settle();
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
    host.saveHandler = async () => {
      throw { code: 'ACCESS_DENIED', message: '无权访问' };
    };
    controller.edit('/note', '甲');
    await controller.flush();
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
    host.loadHandler = async () => {
      throw { code: 'SURFACE_EXPIRED', message: '卡片已过期' };
    };
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    await settle();
    expect(controller.revoked).toBe(true);

    const temporary = setup();
    temporary.host.loadHandler = async () => {
      throw { code: 'HOST_UNAVAILABLE', message: '临时不可用' };
    };
    temporary.host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    await settle();
    expect(temporary.controller.revoked).toBe(false);
    expect(temporary.controller.data.note).toBe('原始备注');
  });

  it('15-宿主事件：只处理本卡，旧事件被拒，落后快照会再拉一次', async () => {
    const { controller, host } = setup();
    let loads = 0;
    host.loadHandler = async () => {
      loads += 1;
      if (loads === 1) {
        return snapshotWith({ revision: 7, data: { ...initialData(), note: '落后值' } });
      }
      return snapshotWith({ revision: 8, data: { ...initialData(), note: '最新值' } });
    };

    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    await settle();
    expect(loads).toBe(2);
    expect(controller.data.note).toBe('最新值');

    const before = loads;
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 6 });
    host.emit({ type: 'ui_updated', surfaceId: 'sf_other', revision: 9 });
    await settle();
    expect(loads).toBe(before);
  });

  it('15-宿主事件：操作回执按状态版本更新', async () => {
    const { controller, host } = setup();
    host.operationHandler = async (_id, operationId) => ({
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
    await settle();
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
    await settle();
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
    await settle();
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
    await settle();
    expect(notified).toBe(afterUnsubscribe);
    expect(host.saveCalls).toHaveLength(1);
  });

  it('20-冲突：存在结果不明的在途批次时拒绝重新应用', async () => {
    const { controller, host } = setup();
    host.saveHandler = async () => {
      throw { code: 'HOST_UNAVAILABLE', message: '结果不明' };
    };
    controller.edit('/note', '甲');
    await controller.flush();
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
    host.manualSave = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await settle();
    expect(host.saveCalls).toHaveLength(1);

    host.rejectSave(0, { code: 'TIMEOUT', message: '结果不明' });
    await flushing;
    expect(controller.unsaved).toBe(true);
    expect(controller.inFlight).not.toBeNull();

    // 显式接管后遗留的调度被消费：推进很久也不会再发一笔。
    clock.advance(2000);
    await settle();
    expect(host.saveCalls).toHaveLength(1);

    // 新编辑之后才允许按原包核对。
    controller.edit('/count', 2);
    clock.advance(499);
    await settle();
    expect(host.saveCalls).toHaveLength(1);
    clock.advance(1);
    await settle();
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.mutationId).toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.baseRevision).toBe(host.saveCalls[0]?.baseRevision);
    expect(host.saveCalls[1]?.changes).toEqual(host.saveCalls[0]?.changes);
  });

  it('2-唯一未结批：确认全量时普通写超时，不另起新批也不丢差量', async () => {
    const { controller, host } = setup();
    host.manualSave = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await settle();
    expect(host.saveCalls).toHaveLength(1);

    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    await settle();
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

  it('2-唯一未结批：冲突处置等待中的在途批次超时后不重放也不丢弃', async () => {
    const { controller, host } = setup();
    host.manualSave = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await settle();

    // 在途期间收到更高版本的远端：进入冲突。
    controller.applyRemote(
      snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }),
    );
    expect(controller.conflict).not.toBeNull();

    const resolving = controller.resolveConflict('reapply');
    await settle();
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
    host.manualSave = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await settle();
    controller.applyRemote(
      snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }),
    );

    const resolving = controller.resolveConflict('discard');
    await settle();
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
    host.manualSave = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await settle();
    expect(host.saveCalls).toHaveLength(1);

    host.releaseSave(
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
    await settle();
    expect(host.saveCalls).toHaveLength(2);
    expect(host.saveCalls[1]?.mutationId).toBe(host.saveCalls[0]?.mutationId);
    expect(host.saveCalls[1]?.baseRevision).toBe(host.saveCalls[0]?.baseRevision);
    expect(host.saveCalls[1]?.changes).toEqual(host.saveCalls[0]?.changes);
  });

  it('15-重入：在途通知里再 flush 只加入同一次等待', async () => {
    const { controller, host } = setup();
    host.manualSave = true;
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
    await settle();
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
    await settle();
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
    host.manualSave = true;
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
      local.host.saveHandler = async () => {
        throw { code, message: '未知错误' };
      };
      local.controller.edit('/note', '甲');
      const result = await local.controller.flush();
      expect(result.ok).toBe(false);
      expect(local.controller.inFlight).not.toBeNull();
      expect(local.controller.unsaved).toBe(true);
      expect(local.controller.revoked).toBe(false);
    }

    // 对照：明确拒绝的差量回到队列，批次结清。
    const rejected = setup();
    rejected.host.saveHandler = async () => {
      throw { code: 'INVALID_FIELD', message: '不合法' };
    };
    rejected.controller.edit('/note', '甲');
    await rejected.controller.flush();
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
    await settle();
    expect(host.saveCalls).toHaveLength(0);

    // 其他路径照常保存。
    controller.edit('/count', 3);
    clock.advance(500);
    await settle();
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
    host.manualSave = true;
    controller.edit('/note', '机密值');
    const flushing = controller.flush();
    await settle();

    host.loadHandler = async () => {
      throw { code: 'ACCESS_DENIED', message: '无权访问' };
    };
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 30 });
    await settle();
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
    host.manualSave = true;
    controller.edit('/note', '机密值');
    const flushing = controller.flush();
    await settle();

    host.loadHandler = async () => {
      throw { code: 'SURFACE_EXPIRED', message: '卡片已过期' };
    };
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 30 });
    await settle();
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
    const gate = Promise.withResolvers<void>();
    host.loadHandler = async () => {
      await gate.promise;
      throw { code: 'SURFACE_EXPIRED', message: '卡片已过期' };
    };
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 30 });
    await settle();

    controller.dispose();
    gate.resolve();
    await settle();
    expect(controller.revoked).toBe(false);
    expect(controller.data.note).toBe('原始备注');
  });

  it('4-重放：远端收回写权时保留全部差量与冲突且零发送', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    host.saveHandler = async () => {
      throw { code: 'REVISION_CONFLICT', message: '版本落后' };
    };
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
    host.saveHandler = async () => {
      throw { code: 'REVISION_CONFLICT', message: '版本落后' };
    };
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
    host.saveHandler = async () => {
      throw { code: 'REVISION_CONFLICT', message: '版本落后' };
    };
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
    host.saveHandler = async (mutation) => {
      if (host.saveCalls.length === 1) {
        throw { code: 'REVISION_CONFLICT', message: '版本落后' };
      }
      return host.apply(mutation);
    };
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
    host.manualSave = true;

    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await settle();
    controller.edit('/count', 2);

    host.releaseSave(0, patchComponent(snapshotWith({ revision: 8 }), 'count', { writable: 'none' }));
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
    const host = new FakeHost(snapshot);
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
    const host = new FakeHost(snapshot);
    host.manualSave = true;
    const clock = new FakeClock();
    const controller = new SurfaceController(host, snapshot, {
      initialData: initial,
      now: clock.now,
      schedule: clock.schedule,
    });

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    await settle();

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
  });

  it('10-还原在途：明确失败时旧队列在前新队列在后恢复', async () => {
    const host = new FakeHost(baseSnapshot());
    host.manualSave = true;
    const { controller } = setup({ host });

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const confirming = controller.confirmResetAll(request);
    await settle();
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
    host.saveHandler = async () => {
      throw { code: 'INVALID_FIELD', message: '不合法' };
    };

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
    host.manualSave = true;

    controller.edit('/note', '甲');
    const request = controller.requestResetAll();
    const flushing = controller.flush();
    await settle();
    expect(host.saveCalls).toHaveLength(1);

    const confirming = controller.confirmResetAll({
      ...request,
      revision: controller.snapshot.revision,
      generation: controller.generation,
    });
    await settle();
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
    host.saveHandler = async () => {
      throw { code: 'INVALID_FIELD', message: '整卡还原不被允许' };
    };
    const request = controller.requestResetAll();
    const first = await controller.confirmResetAll(request);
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
    const gate = Promise.withResolvers<SurfaceSnapshot>();
    host.saveHandler = async () => {
      // 宿主只给出标识与版本的摘要，不是完整快照。
      throw {
        code: 'REVISION_CONFLICT',
        message: '版本落后',
        data: { snapshot: { surfaceId: 'sf_1', revision: 8 } },
      };
    };
    host.loadHandler = async () => gate.promise;

    controller.edit('/note', '本地值');
    const result = await controller.flush();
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
    const gate = Promise.withResolvers<SurfaceSnapshot>();
    host.saveHandler = async () => {
      throw { code: 'REVISION_CONFLICT', message: '版本落后' };
    };
    host.loadHandler = async () => gate.promise;

    controller.edit('/note', '本地值');
    await controller.flush();
    expect(controller.conflict?.remote).toBeNull();

    // 先注入更高版本的远端。
    controller.applyRemote(
      snapshotWith({ revision: 9, data: { ...initialData(), note: '远端值' } }),
    );
    expect(controller.conflict?.remote?.revision).toBe(9);

    // 旧回源随后才回：落后版本不采用，已有远端不被盖掉。
    gate.resolve(snapshotWith({ revision: 8, data: { ...initialData(), note: '迟到值' } }));
    await settle();
    expect(controller.conflict?.remote?.revision).toBe(9);
    expect(controller.conflict?.remote?.data.note).toBe('远端值');
  });

  it('3-冲突锁：别卡与同版本快照都不解除冲突', async () => {
    const host = new FakeHost(baseSnapshot());
    const { controller } = setup({ host });
    const gate = Promise.withResolvers<SurfaceSnapshot>();
    host.saveHandler = async () => {
      throw { code: 'REVISION_CONFLICT', message: '版本落后' };
    };
    host.loadHandler = async () => gate.promise;

    controller.edit('/note', '本地值');
    await controller.flush();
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
    const gate = Promise.withResolvers<SurfaceSnapshot>();
    let loads = 0;
    host.loadHandler = async () => {
      loads += 1;
      if (loads === 1) {
        return gate.promise;
      }
      return snapshotWith({ revision: 10, data: { ...initialData(), note: '最新值' } });
    };

    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 8 });
    await settle();
    expect(loads).toBe(1);

    // 突发通知只抬高目标，不再并发拉取。
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 9 });
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 10 });
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 10 });
    await settle();
    expect(loads).toBe(1);
    expect(controller.data.note).toBe('原始备注');

    // 落后的返回只补拉一次，拿到最高版本才更新。
    gate.resolve(snapshotWith({ revision: 8, data: { ...initialData(), note: '落后值' } }));
    await settle();
    expect(loads).toBe(2);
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

    host.loadHandler = async () => {
      throw { code: 'HOST_UNAVAILABLE', message: '临时不可用' };
    };
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 12 });
    await settle();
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
    host.saveHandler = async () => {
      throw { code: 'REVISION_CONFLICT', message: '版本落后' };
    };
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
    host.operationHandler = async (_id, operationId) => ({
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
    await settle();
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
    host.operationHandler = async () => ({
      operationId: 'op_别的',
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 9,
      revision: 7,
    });
    host.emit({
      type: 'ui_operation',
      surfaceId: 'sf_1',
      revision: 7,
      operationId: 'op_1',
      statusVersion: 9,
    });
    await settle();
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

    controller.handleHostError({ code: 'REVISION_CONFLICT', message: '版本落后' });
    expect(controller.conflict).not.toBeNull();
    await settle();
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
    host.saveHandler = async (mutation) => {
      const change = mutation.changes[0];
      if (change !== undefined && change.op === 'set') {
        const value = asRecord(change.value);
        value.tag = '端口改';
        asRecord(value.nested).deep = 77;
      }
      throw { code: 'TIMEOUT', message: '结果不明' };
    };

    controller.edit('/form/meta', { tag: '甲', nested: { deep: 1 } });
    const first = await controller.flush();
    expect(first.ok).toBe(false);
    expect(controller.inFlight).not.toBeNull();

    await controller.flush();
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
    host.manualSave = true;
    controller.edit('/note', '甲');
    const flushing = controller.flush();
    await settle();
    host.loadHandler = async () => {
      throw { code: 'ACCESS_DENIED', message: '无权访问' };
    };
    host.emit({ type: 'ui_updated', surfaceId: 'sf_1', revision: 30 });
    await settle();
    expect(controller.revoked).toBe(true);

    host.releaseSave();
    await flushing;
    expect(controller.revoked).toBe(true);
    expect(controller.data).toEqual({});
    expect(controller.snapshot.data).toEqual({});
  });
});