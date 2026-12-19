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

/** 一次物理调用的闸门。 */
export interface CallGate<TValue> {
  /** 调用序号：按进入顺序，从 1 开始。 */
  readonly seq: number;
  /** 是否已经结清。 */
  settled: boolean;
  /** 放行这一笔：继续正常处理。 */
  release(): void;
  /** 让这一笔以指定错误结束。 */
  fail(reason: unknown): void;
  /** 让这一笔直接给出指定响应：违规响应不走正常处理，也不落账。 */
  replyRaw(value: TValue): void;
}

/** 一次物理保存调用的闸门。 */
export interface SaveCall extends CallGate<SurfaceSnapshot> {
  /** 请求体的独立副本。 */
  readonly mutation: Mutation;
}

/** 一次卡片读取调用的闸门。 */
export interface LoadCall extends CallGate<SurfaceSnapshot> {
  readonly surfaceId: SurfaceId;
}

/** 一次操作回执读取调用的闸门。 */
export interface OperationCall extends CallGate<Receipt> {
  readonly operationId: string;
}

/** 闸门的结局。 */
type GateOutcome<TValue> =
  | { kind: 'release' }
  | { kind: 'fail'; reason: unknown }
  | { kind: 'raw'; value: TValue };

/** 宿主替身：可注入延迟、失败、违规响应与事件。 */
export class FakeHost implements HostPort {
  /** 物理保存的调用记录：每次进入立即记录独立副本。 */
  readonly saveCalls: Mutation[] = [];
  /** 卡片读取的调用记录。 */
  readonly loadCalls: SurfaceId[] = [];
  /** 操作回执读取的调用记录。 */
  readonly operationCalls: string[] = [];
  /** 物理保存的闸门队列，按进入顺序。 */
  readonly saveGates: SaveCall[] = [];
  /** 卡片读取的闸门队列。 */
  readonly loadGates: LoadCall[] = [];
  /** 每个操作号一条闸门队列。 */
  readonly operationGates = new Map<string, OperationCall[]>();

  /** 同时在途的物理写数量与历史峰值。 */
  activeSaves = 0;
  maxConcurrentSaves = 0;
  /** 同时在途的卡片读取数量与历史峰值。 */
  activeLoads = 0;
  maxConcurrentLoads = 0;
  /** 每个操作号各自的在途数量与历史峰值。 */
  readonly activeOperations = new Map<string, number>();
  readonly maxConcurrentOperations = new Map<string, number>();

  snapshot: SurfaceSnapshot;
  /** 本宿主的初值：整卡还原与单项还原按它取值。 */
  readonly initial: Record<string, unknown>;

  /** 挂起物理保存，等放行、失败或违规响应决定结局。 */
  holdSaves = false;
  /** 挂起卡片读取。 */
  holdLoads = false;
  /** 挂起操作回执读取。 */
  holdOperations = false;
  /** 落库成功但回包丢失一次：模拟宿主已受理而响应丢了。 */
  loseNextResponse = false;
  /** 落库后随快照给出的预检。 */
  nextValidation: ValidationState | null = null;
  /** 落库成功后对返回快照的合法改写：宿主自己的变化，仍走账本。 */
  transformApplied: ((snapshot: SurfaceSnapshot) => SurfaceSnapshot) | null = null;

  saveHandler: ((mutation: Mutation) => Promise<SurfaceSnapshot>) | null = null;
  loadHandler: ((id: SurfaceId) => Promise<SurfaceSnapshot>) | null = null;
  operationHandler: ((id: SurfaceId, operationId: string) => Promise<Receipt>) | null = null;

  /** 同一编号只受理一次：重发同一编号时返回同一结果。 */
  private readonly byMutationId = new Map<
    string,
    { mutation: Mutation; snapshot: SurfaceSnapshot }
  >();
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private saveSeq = 0;
  private loadSeq = 0;
  private operationSeq = 0;
  private saveCursor = 0;
  private loadCursor = 0;
  private readonly operationCursors = new Map<string, number>();
  private readonly saveWaiters: Array<(call: SaveCall) => void> = [];
  private readonly loadWaiters: Array<(call: LoadCall) => void> = [];
  private readonly operationWaiters = new Map<string, Array<(call: OperationCall) => void>>();

  constructor(snapshot: SurfaceSnapshot, initial?: Record<string, unknown>) {
    this.snapshot = snapshot;
    this.initial = initial === undefined ? deepCopy(initialData()) : deepCopy(initial);
  }

  async save(id: SurfaceId, mutation: Mutation): Promise<SurfaceSnapshot> {
    // 物理调用入口：立即记录独立副本并计数。
    this.saveCalls.push(deepCopy(mutation));
    this.activeSaves += 1;
    this.maxConcurrentSaves = Math.max(this.maxConcurrentSaves, this.activeSaves);
    try {
      if (this.saveHandler !== null) {
        return await this.saveHandler(mutation);
      }
      if (!this.holdSaves) {
        return this.processSave(mutation);
      }
      const outcome = await this.createSaveGate(mutation).promise;
      if (outcome.kind === 'fail') {
        throw outcome.reason;
      }
      if (outcome.kind === 'raw') {
        // 违规响应：不走正常处理，也不落账。
        return outcome.value;
      }
      return this.processSave(mutation);
    } finally {
      this.activeSaves -= 1;
    }
  }

  async load(id: SurfaceId): Promise<SurfaceSnapshot> {
    this.loadCalls.push(id);
    this.activeLoads += 1;
    this.maxConcurrentLoads = Math.max(this.maxConcurrentLoads, this.activeLoads);
    try {
      if (this.loadHandler !== null) {
        return await this.loadHandler(id);
      }
      if (!this.holdLoads) {
        return this.snapshot;
      }
      const outcome = await this.createLoadGate(id).promise;
      if (outcome.kind === 'fail') {
        throw outcome.reason;
      }
      if (outcome.kind === 'raw') {
        return outcome.value;
      }
      return this.snapshot;
    } finally {
      this.activeLoads -= 1;
    }
  }

  async dispatch(_id: SurfaceId, _intent: DispatchIntent): Promise<Confirmation | Receipt> {
    throw new Error('未使用的派发入口');
  }

  async getOperation(id: SurfaceId, operationId: string): Promise<Receipt> {
    this.operationCalls.push(operationId);
    // 每个操作号各自计数。
    const active = (this.activeOperations.get(operationId) ?? 0) + 1;
    this.activeOperations.set(operationId, active);
    this.maxConcurrentOperations.set(
      operationId,
      Math.max(this.maxConcurrentOperations.get(operationId) ?? 0, active),
    );
    try {
      if (this.operationHandler !== null) {
        return await this.operationHandler(id, operationId);
      }
      if (!this.holdOperations) {
        return this.defaultReceipt(operationId);
      }
      const outcome = await this.createOperationGate(operationId).promise;
      if (outcome.kind === 'fail') {
        throw outcome.reason;
      }
      if (outcome.kind === 'raw') {
        return outcome.value;
      }
      return this.defaultReceipt(operationId);
    } finally {
      this.activeOperations.set(operationId, (this.activeOperations.get(operationId) ?? 1) - 1);
    }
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

  /** 等待下一次物理保存进入；已经进入的立即返回。 */
  waitForSave(): Promise<SaveCall> {
    const gate = this.saveGates[this.saveCursor];
    if (gate !== undefined) {
      this.saveCursor += 1;
      return Promise.resolve(gate);
    }
    return new Promise<SaveCall>((resolve) => {
      this.saveWaiters.push(resolve);
    });
  }

  /** 等待下一次卡片读取进入；已经进入的立即返回。 */
  waitForLoad(): Promise<LoadCall> {
    const gate = this.loadGates[this.loadCursor];
    if (gate !== undefined) {
      this.loadCursor += 1;
      return Promise.resolve(gate);
    }
    return new Promise<LoadCall>((resolve) => {
      this.loadWaiters.push(resolve);
    });
  }

  /** 等待某个操作号的下一次读取进入；已经进入的立即返回。 */
  waitForOperation(operationId: string): Promise<OperationCall> {
    const queue = this.operationGates.get(operationId) ?? [];
    const cursor = this.operationCursors.get(operationId) ?? 0;
    const gate = queue[cursor];
    if (gate !== undefined) {
      this.operationCursors.set(operationId, cursor + 1);
      return Promise.resolve(gate);
    }
    return new Promise<OperationCall>((resolve) => {
      const waiters = this.operationWaiters.get(operationId) ?? [];
      waiters.push(resolve);
      this.operationWaiters.set(operationId, waiters);
    });
  }

  /** 放行一笔挂起的保存：继续走正常处理并记账。 */
  releaseSave(index = 0): void {
    const gate = this.saveGates[index];
    if (gate === undefined) {
      throw new Error('没有待结清的在途保存');
    }
    gate.release();
  }

  /** 让一笔挂起的保存以指定错误结束。 */
  rejectSave(index = 0, reason: unknown): void {
    const gate = this.saveGates[index];
    if (gate === undefined) {
      throw new Error('没有待结清的在途保存');
    }
    gate.fail(reason);
  }

  /** 让一笔挂起的保存直接给出违规响应：不落账。 */
  replySaveRaw(index: number, snapshot: SurfaceSnapshot): void {
    const gate = this.saveGates[index];
    if (gate === undefined) {
      throw new Error('没有待结清的在途保存');
    }
    gate.replyRaw(snapshot);
  }

  /** 放行一笔挂起的卡片读取。 */
  releaseLoad(index = 0): void {
    const gate = this.loadGates[index];
    if (gate === undefined) {
      throw new Error('没有待结清的在途读取');
    }
    gate.release();
  }

  /** 让一笔挂起的卡片读取以指定错误结束。 */
  rejectLoad(index = 0, reason: unknown): void {
    const gate = this.loadGates[index];
    if (gate === undefined) {
      throw new Error('没有待结清的在途读取');
    }
    gate.fail(reason);
  }

  /** 宿主侧的落库：应用差量、更新版本、登记人工保护。 */
  apply(mutation: Mutation): SurfaceSnapshot {
    const data = applyHostChanges(this.snapshot.data, mutation.changes, this.initial);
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

  /** 正常处理：同号同包返回历史结果；新号检查 CAS、一次应用并记账。 */
  private processSave(mutation: Mutation): SurfaceSnapshot {
    const known = this.byMutationId.get(mutation.mutationId);
    if (known !== undefined) {
      if (JSON.stringify(known.mutation) === JSON.stringify(mutation)) {
        // 同号同包：返回同一结果，不再增版本。
        return known.snapshot;
      }
      throw { code: 'REVISION_CONFLICT', message: '同一编号的请求体不同' };
    }
    if (mutation.baseRevision !== this.snapshot.revision) {
      // 条件写：基线版本必须与当前版本一致。
      throw { code: 'REVISION_CONFLICT', message: '基线版本落后' };
    }
    const applied = this.apply(mutation);
    const response = this.transformApplied === null ? applied : this.transformApplied(applied);
    this.byMutationId.set(mutation.mutationId, {
      mutation: deepCopy(mutation),
      snapshot: response,
    });
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw { code: 'TIMEOUT', message: '回包丢失' };
    }
    return response;
  }

  private defaultReceipt(operationId: string): Receipt {
    return {
      operationId,
      actionId: 'analyze',
      status: 'succeeded',
      statusVersion: 1,
      revision: this.snapshot.revision,
    };
  }

  private createSaveGate(mutation: Mutation): SaveCall & { promise: Promise<GateOutcome<SurfaceSnapshot>> } {
    const seq = ++this.saveSeq;
    let settle: (outcome: GateOutcome<SurfaceSnapshot>) => void = () => undefined;
    const promise = new Promise<GateOutcome<SurfaceSnapshot>>((resolve) => {
      settle = resolve;
    });
    const gate: SaveCall & { promise: Promise<GateOutcome<SurfaceSnapshot>> } = {
      seq,
      settled: false,
      mutation: deepCopy(mutation),
      promise,
      release: () => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'release' });
      },
      fail: (reason: unknown) => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'fail', reason });
      },
      replyRaw: (value: SurfaceSnapshot) => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'raw', value });
      },
    };
    this.saveGates.push(gate);
    const waiter = this.saveWaiters.shift();
    if (waiter !== undefined) {
      this.saveCursor += 1;
      waiter(gate);
    }
    return gate;
  }

  private createLoadGate(id: SurfaceId): LoadCall & { promise: Promise<GateOutcome<SurfaceSnapshot>> } {
    const seq = ++this.loadSeq;
    let settle: (outcome: GateOutcome<SurfaceSnapshot>) => void = () => undefined;
    const promise = new Promise<GateOutcome<SurfaceSnapshot>>((resolve) => {
      settle = resolve;
    });
    const gate: LoadCall & { promise: Promise<GateOutcome<SurfaceSnapshot>> } = {
      seq,
      settled: false,
      surfaceId: id,
      promise,
      release: () => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'release' });
      },
      fail: (reason: unknown) => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'fail', reason });
      },
      replyRaw: (value: SurfaceSnapshot) => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'raw', value });
      },
    };
    this.loadGates.push(gate);
    const waiter = this.loadWaiters.shift();
    if (waiter !== undefined) {
      this.loadCursor += 1;
      waiter(gate);
    }
    return gate;
  }

  private createOperationGate(
    operationId: string,
  ): OperationCall & { promise: Promise<GateOutcome<Receipt>> } {
    const seq = ++this.operationSeq;
    let settle: (outcome: GateOutcome<Receipt>) => void = () => undefined;
    const promise = new Promise<GateOutcome<Receipt>>((resolve) => {
      settle = resolve;
    });
    const gate: OperationCall & { promise: Promise<GateOutcome<Receipt>> } = {
      seq,
      settled: false,
      operationId,
      promise,
      release: () => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'release' });
      },
      fail: (reason: unknown) => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'fail', reason });
      },
      replyRaw: (value: Receipt) => {
        if (gate.settled) {
          return;
        }
        gate.settled = true;
        settle({ kind: 'raw', value });
      },
    };
    const queue = this.operationGates.get(operationId) ?? [];
    queue.push(gate);
    this.operationGates.set(operationId, queue);
    const waiters = this.operationWaiters.get(operationId) ?? [];
    const waiter = waiters.shift();
    if (waiter !== undefined) {
      this.operationCursors.set(operationId, (this.operationCursors.get(operationId) ?? 0) + 1);
      waiter(gate);
    }
    return gate;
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
