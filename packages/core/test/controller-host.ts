/**
 * 可控的宿主替身与闸门。
 *
 * 物理调用在入口计数，返回或异常时减计数，并记录最高并发；
 * 卡片读取与每个操作号各有自己的队列与计数器。
 *
 * 同卡同号先看完整原包与历史结果；新号才检查 CAS、一次应用并记账；
 * 最后才允许「已落库但丢响应」。放行、普通自动返回与定制初值走同一条处理路径。
 */
import type {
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

/** 深拷贝：只用于测试数据，不参与被测实现。 */
export function deepCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 同卡获准的不可变初值。 */
export function initialData(): Record<string, unknown> {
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

/** 测试用的合法基线快照。 */
export function baseSnapshot(): SurfaceSnapshot {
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

/** 仅违规响应允许交付未校验的形状；正常响应都走宿主逻辑。 */
type GateDecision = { kind: 'release' } | { kind: 'raw'; value: unknown };

export interface CallGate<Args> {
  readonly seq: number;
  readonly args: Args;
  /** 端口已返回或异常退出；不代表控制器已处理结果。 */
  readonly completed: Promise<void>;
  release(): void;
  fail(reason: unknown): void;
  replyRaw(value: unknown): void;
}

type SaveCall = CallGate<{ surfaceId: SurfaceId; mutation: Mutation }> & { readonly mutation: Mutation };
type LoadCall = CallGate<{ surfaceId: SurfaceId }> & { readonly surfaceId: SurfaceId };
type OperationCall = CallGate<{ surfaceId: SurfaceId; operationId: string }> & { readonly operationId: string };

class RequestChannel<Args, Reply> {
  private readonly calls: CallGate<Args>[] = [];
  private readonly waiters = new Map<number, (call: CallGate<Args>) => void>();
  private cursor = 0;
  active = 0;
  peak = 0;

  /** 调用前订阅或调用后取记录，都会观测到同一次物理进入。 */
  entered(): Promise<CallGate<Args>> {
    const index = this.cursor++;
    const call = this.calls[index];
    if (call !== undefined) return Promise.resolve(call);
    const { promise, resolve } = Promise.withResolvers<CallGate<Args>>();
    this.waiters.set(index, resolve);
    return promise;
  }

  at(index: number): CallGate<Args> {
    const gate = this.calls[index];
    if (gate === undefined) throw new Error('这笔请求尚未进入物理端口');
    return gate;
  }

  async run(
    args: Args,
    hold: boolean,
    normal: () => Reply | Promise<Reply>,
    onEnter?: () => void,
  ): Promise<Reply> {
    const decision = Promise.withResolvers<GateDecision>();
    const completed = Promise.withResolvers<void>();
    const index = this.calls.length;
    const gate: CallGate<Args> = {
      seq: index + 1,
      args,
      completed: completed.promise,
      release: () => decision.resolve({ kind: 'release' }),
      fail: decision.reject,
      replyRaw: (value) => decision.resolve({ kind: 'raw', value }),
    };
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    this.calls.push(gate);
    this.waiters.get(index)?.(gate);
    this.waiters.delete(index);
    try {
      // 钩子在物理入口内执行：已进入、已计数，异常也会被 finally 收尾。
      onEnter?.();
      // 自动调用也有进入与完成信号，只是不等待放行。
      if (hold) {
        const result = await decision.promise;
        if (result.kind === 'raw') return result.value as Reply;
      } else {
        gate.release();
      }
      return await normal();
    } finally {
      this.active -= 1;
      completed.resolve();
    }
  }
}

/** 宿主替身：所有正常保存共用条件写和去重账本。 */
export class FakeHost implements HostPort {
  readonly saveCalls: Mutation[] = [];
  readonly loadCalls: SurfaceId[] = [];
  readonly operationCalls: string[] = [];
  private readonly saves = new RequestChannel<SaveCall['args'], SurfaceSnapshot>();
  private readonly loads = new RequestChannel<LoadCall['args'], SurfaceSnapshot>();
  private readonly operations = new Map<string, RequestChannel<OperationCall['args'], Receipt>>();
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private readonly byMutationId = new Map<string, { mutation: Mutation; snapshot: SurfaceSnapshot }>();
  readonly initial: Record<string, unknown>;
  holdSaves = false;
  holdLoads = false;
  holdOperations = false;
  loseNextResponse = false;
  nextValidation: ValidationState | null = null;
  transformApplied: ((snapshot: SurfaceSnapshot) => SurfaceSnapshot) | null = null;
  /** 读端口的脚本化结果：只影响读取，不参与保存账本。 */
  nextReceipt: ((operationId: string) => Receipt) | null = null;
  /** 端口收到请求时的观察钩子：拿到实际入参，可改写但不影响账本判定。 */
  onSaveReceived: ((mutation: Mutation) => void) | null = null;

  constructor(public snapshot: SurfaceSnapshot, initial = initialData()) {
    this.initial = deepCopy(initial);
  }

  get activeSaves(): number { return this.saves.active; }
  get maxConcurrentSaves(): number { return this.saves.peak; }
  get activeLoads(): number { return this.loads.active; }
  get maxConcurrentLoads(): number { return this.loads.peak; }

  operationCounts(operationId: string): { active: number; peak: number } {
    const channel = this.operations.get(operationId);
    return { active: channel?.active ?? 0, peak: channel?.peak ?? 0 };
  }

  save(surfaceId: SurfaceId, mutation: Mutation): Promise<SurfaceSnapshot> {
    const recorded = deepCopy(mutation);
    this.saveCalls.push(deepCopy(recorded));
    return this.saves.run(
      { surfaceId, mutation: deepCopy(recorded) },
      this.holdSaves,
      () => {
        if (surfaceId !== this.snapshot.surfaceId) {
          throw { code: 'INVALID_FIELD', message: '不是本卡的保存' };
        }
        // 正常保存固定进入私有账本：条件写、一次应用并记账。
        return this.applyLedger(recorded);
      },
      // 观察钩子拿到实际收到的入参；账本捕获的原请求不受影响。
      () => this.onSaveReceived?.(mutation),
    );
  }

  load(surfaceId: SurfaceId): Promise<SurfaceSnapshot> {
    this.loadCalls.push(surfaceId);
    return this.loads.run({ surfaceId }, this.holdLoads, () => deepCopy(this.snapshot));
  }

  getOperation(surfaceId: SurfaceId, operationId: string): Promise<Receipt> {
    this.operationCalls.push(operationId);
    return this.operationChannel(operationId).run({ surfaceId, operationId }, this.holdOperations, () =>
      this.nextReceipt?.(operationId) ?? {
        operationId, actionId: 'analyze', status: 'succeeded', statusVersion: 1, revision: this.snapshot.revision,
      });
  }

  private operationChannel(operationId: string): RequestChannel<OperationCall['args'], Receipt> {
    let channel = this.operations.get(operationId);
    if (channel === undefined) {
      channel = new RequestChannel();
      this.operations.set(operationId, channel);
    }
    return channel;
  }

  async waitForSave(): Promise<SaveCall> {
    const gate = await this.saves.entered();
    return { ...gate, mutation: gate.args.mutation };
  }

  async waitForLoad(): Promise<LoadCall> {
    const gate = await this.loads.entered();
    return { ...gate, surfaceId: gate.args.surfaceId };
  }

  async waitForOperation(operationId: string): Promise<OperationCall> {
    const gate = await this.operationChannel(operationId).entered();
    return { ...gate, operationId: gate.args.operationId };
  }

  releaseSave(index = 0): void { this.saves.at(index).release(); }
  rejectSave(index: number, reason: unknown): void { this.saves.at(index).fail(reason); }
  replySaveRaw(index: number, snapshot: unknown): void { this.saves.at(index).replyRaw(snapshot); }

  async dispatch(_id: SurfaceId, _intent: DispatchIntent): Promise<Confirmation | Receipt> {
    throw new Error('未使用的派发入口');
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async pickFile(): Promise<FileRef[]> { return []; }
  async openFile(_ref: FileRef): Promise<void> {}

  emit(event: HostEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  /** 私有账本：同号同包返回历史结果；新号检查 CAS、一次应用并记账。 */
  private applyLedger(mutation: Mutation): SurfaceSnapshot {
    const key = JSON.stringify([this.snapshot.surfaceId, mutation.mutationId]);
    const known = this.byMutationId.get(key);
    if (known !== undefined) {
      if (JSON.stringify(known.mutation) !== JSON.stringify(mutation)) {
        throw { code: 'REVISION_CONFLICT', message: '同一编号的请求体不同' };
      }
      return deepCopy(known.snapshot);
    }
    if (mutation.baseRevision !== this.snapshot.revision) {
      throw { code: 'REVISION_CONFLICT', message: '基线版本落后' };
    }
    const protectedPaths = new Set(this.snapshot.protected ?? []);
    for (const change of mutation.changes) {
      if (change.op === 'resetAll') protectedPaths.clear();
      else if (change.op === 'set') protectedPaths.add(change.path);
      else protectedPaths.delete(change.path);
    }
    const next: SurfaceSnapshot = {
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      data: applyHostChanges(this.snapshot.data, mutation.changes, this.initial),
      protected: [...protectedPaths],
    };
    if (this.nextValidation !== null) {
      next.validation = { ...this.nextValidation, dataRevision: next.revision };
      this.nextValidation = null;
    }
    this.snapshot = this.transformApplied?.(next) ?? next;
    this.byMutationId.set(key, { mutation: deepCopy(mutation), snapshot: deepCopy(this.snapshot) });
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw { code: 'TIMEOUT', message: '回包丢失' };
    }
    return deepCopy(this.snapshot);
  }
}

/** 宿主侧的差量应用：独立于被测实现，避免用被测代码生成期望。 */
export function applyHostChanges(
  data: Record<string, unknown>,
  changes: readonly Change[],
  initial: Record<string, unknown>,
): Record<string, unknown> {
  let result = deepCopy(data);
  for (const change of changes) {
    if (change.op === 'resetAll') {
      result = deepCopy(initial);
      continue;
    }
    if (change.op === 'reset') {
      setPath(result, change.path, getPath(initial, change.path) ?? null);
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
export class FakeClock {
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

/**
 * 排空当前的微任务队列。
 *
 * JavaScript 保证在下一个宏任务之前微任务队列会被清空，
 * 因此一次宏任务切换就是确定的同步点，不依赖固定轮数或真实时间。
 */
export function drain(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}
