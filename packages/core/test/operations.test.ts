/**
 * P03a 动作绑定、确认与操作状态机的行为用例。
 *
 * 覆盖简报的 10 组行为：登记、授权、本地动作、agent 投影、准备、执行门禁、成功路径、
 * 状态机、不可变、幂等键。提供方与时钟都是内存替身；假提供方只在本地门禁全过后才被调用。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, canonicalize, sha256Hex } from '@iui/protocol';
import type {
  ActionDescriptor,
  DispatchIntent,
  IUIErrorCode,
  IUIError,
  Issue,
  OperationStatus,
  Result,
  Scope,
  SurfaceSnapshot,
  SurfaceStatus,
  ValidationState,
} from '@iui/protocol';
import {
  LOCAL_ACTION_IDS,
  agentProjection,
  buildDispatchIntent,
  createProviderRegistry,
  isLocalActionAllowed,
  nextOperationStatus,
  nextSurfaceStatus,
  operationKey,
  prepareOperation,
  requestDigest,
  summarizeItems,
  validateExecute,
  warningId,
  type ActionBinding,
  type ConfirmationRecord,
  type ExecutionApproval,
  type PreparedOperation,
  type PrepareOperationArgs,
  type ProviderContext,
  type ProviderPort,
  type ProviderResult,
} from '../src/index.js';

const SCOPE: Scope = { tenantId: 'tenant-1', actorId: 'actor-1', sessionId: 'session-1' };
const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const CONFIRM_REF = 'confirm_0123456789abcdef01234567';
const OPERATION_ID = 'op_000000000000000000000001';
const INPUT = { selection: ['r1'] };

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function descriptor(overrides: Partial<ActionDescriptor> = {}): ActionDescriptor {
  return { id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true, ...overrides };
}

function explainDescriptor(): ActionDescriptor {
  return { id: 'explain', kind: 'agent', prepare: 'none', executable: true, terminal: false };
}

/** 终结型写操作：读订货金额与备注，脱敏买家电话，输入选区与备注。 */
function commitBinding(overrides: Partial<ActionBinding> = {}): ActionBinding {
  return {
    actionId: 'commit',
    kind: 'tool',
    providerId: 'erp',
    operation: 'commitOrder',
    readPaths: ['/order/amount', '/order/buyer/phone', '/order/id', '/note', '/missing'],
    redactPaths: ['/order/buyer/phone'],
    inputSchema: {
      type: 'object',
      properties: { selection: { type: 'array' }, comment: { type: 'string' } },
    },
    sideEffect: 'write',
    terminal: true,
    prepare: 'required',
    idempotent: true,
    reconcilable: true,
    bindingVersion: 'commit-b1',
    ...overrides,
  };
}

/** 普通对话动作：无副作用、不终结、无需确认。 */
function explainBinding(overrides: Partial<ActionBinding> = {}): ActionBinding {
  return {
    actionId: 'explain',
    kind: 'agent',
    providerId: '',
    operation: '',
    readPaths: ['/order/amount', '/note', '/missing'],
    redactPaths: ['/order/buyer/phone'],
    sideEffect: 'none',
    terminal: false,
    prepare: 'none',
    idempotent: false,
    reconcilable: false,
    bindingVersion: 'explain-b1',
    ...overrides,
  };
}

function issue(severity: Issue['severity'], message: string, extra: Partial<Issue> = {}): Issue {
  return { severity, message, path: '/note', ruleVersion: 'rule-1', source: 'provider', ...extra };
}

const WARNING_NOTE = issue('warning', '备注为空');
const WARNING_AMOUNT = issue('warning', '金额接近上限', { path: '/order/amount' });

function validationFor(overrides: Partial<ValidationState> = {}): ValidationState {
  return {
    dataRevision: 7,
    templateFingerprint: 'tfp-1',
    sourceVersion: 'src-1',
    ruleVersion: 'rule-1',
    issues: [],
    ...overrides,
  };
}

type SnapshotData = {
  order: { id: string; amount: number; buyer: { name: string; phone: string } };
  note: string;
  rows: Array<{ id: string }>;
};

function baseData(): SnapshotData {
  return {
    order: { id: 'o-1', amount: 100, buyer: { name: '张三', phone: '13800000000' } },
    note: '加急',
    rows: [{ id: 'r1' }, { id: 'r2' }],
  };
}

function snapshot(overrides: Partial<SurfaceSnapshot> = {}): SurfaceSnapshot {
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'sf-1',
    revision: 7,
    status: 'open',
    title: '订货单',
    summary: '提交订货单',
    view: {
      modes: ['inline', 'fullscreen'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['go'] },
        { id: 'go', type: 'Button', actionId: 'commit' },
      ],
      actions: [{ id: 'commit', kind: 'tool' }],
    },
    data: baseData(),
    actions: [descriptor()],
    validation: validationFor(),
    origin: { templateFingerprint: 'tfp-1', sourceVersion: 'src-1' },
    protected: ['/order/id'],
    receipts: [
      { operationId: 'op_old', actionId: 'commit', status: 'succeeded', statusVersion: 1, revision: 6 },
    ],
    ...overrides,
  };
}

/** 不带预检的快照（exactOptionalPropertyTypes 下不能直接写 undefined）。 */
function withoutValidation(overrides: Partial<SurfaceSnapshot> = {}): SurfaceSnapshot {
  const current = snapshot(overrides);
  delete current.validation;
  return current;
}

/** 不带来源信息的快照。 */
function withoutOrigin(): SurfaceSnapshot {
  const current = snapshot();
  delete current.origin;
  return current;
}

function descriptorOf(current: SurfaceSnapshot, actionId = 'commit'): ActionDescriptor {
  const found = current.actions.find((action) => action.id === actionId);
  if (found === undefined) {
    throw new Error(`夹具缺少动作描述符：${actionId}`);
  }
  return found;
}

interface FakeProvider {
  port: ProviderPort;
  executeCalls: ProviderContext[];
  reconcileCalls: ProviderContext[];
}

/** 内存假提供方：记录每次调用的上下文，返回固定结果。 */
function fakeProvider(result: ProviderResult = { status: 'succeeded' }): FakeProvider {
  const executeCalls: ProviderContext[] = [];
  const reconcileCalls: ProviderContext[] = [];
  return {
    executeCalls,
    reconcileCalls,
    port: {
      execute: (ctx) => {
        executeCalls.push(ctx);
        return Promise.resolve(result);
      },
      reconcile: (ctx) => {
        reconcileCalls.push(ctx);
        return Promise.resolve(result);
      },
    },
  };
}

function prepare(overrides: Partial<PrepareOperationArgs> = {}): Result<PreparedOperation> {
  const current = overrides.snapshot ?? snapshot();
  const binding = overrides.binding ?? commitBinding();
  return prepareOperation({
    scope: SCOPE,
    snapshot: current,
    binding,
    descriptor: descriptorOf(current, binding.actionId),
    input: INPUT,
    validation: current.validation,
    now: NOW,
    confirmationRef: CONFIRM_REF,
    ...overrides,
  });
}

function recordOf(prepared: Result<PreparedOperation>, overrides: Partial<ConfirmationRecord> = {}): ConfirmationRecord {
  if (!prepared.ok) {
    throw new Error(prepared.error.message);
  }
  return { ...prepared.value, consumed: false, ...overrides };
}

function executeRequest(overrides: Partial<DispatchIntent> = {}): DispatchIntent {
  return {
    phase: 'execute',
    actionId: 'commit',
    baseRevision: 7,
    operationId: OPERATION_ID,
    input: INPUT,
    confirmationRef: CONFIRM_REF,
    acknowledgedWarningIds: [],
    ...overrides,
  };
}

interface AcceptOptions {
  snapshot?: SurfaceSnapshot;
  record?: ConfirmationRecord;
  request?: DispatchIntent;
  binding?: ActionBinding;
  scope?: Scope;
  now?: number;
}

/** 模拟宿主受理：执行门禁通过才把冻结参数交给提供方。 */
function acceptThrough(options: AcceptOptions = {}): {
  gate: Result<ExecutionApproval>;
  provider: FakeProvider;
} {
  const provider = fakeProvider();
  const current = options.snapshot ?? snapshot();
  const binding = options.binding ?? commitBinding();
  const record = options.record ?? recordOf(prepare());
  const request = options.request ?? executeRequest();
  const scope = options.scope ?? SCOPE;
  const gate = validateExecute({
    scope,
    snapshot: current,
    binding,
    descriptor: descriptorOf(current, binding.actionId),
    prepared: record,
    request,
    validation: current.validation,
    now: options.now ?? NOW,
  });
  if (gate.ok) {
    void provider.port.execute({
      scope,
      surfaceId: current.surfaceId,
      operationId: request.operationId ?? OPERATION_ID,
      revision: record.revision,
      params: gate.value.params,
      downstreamRequestId: request.operationId ?? OPERATION_ID,
    });
  }
  return { gate, provider };
}

/** 模拟宿主流程：准备失败就到此为止，准备成功才进入执行门禁。 */
function prepareThenAccept(
  overrides: Partial<PrepareOperationArgs> = {},
): { prepared: Result<PreparedOperation>; provider: FakeProvider } {
  const prepared = prepare(overrides);
  if (!prepared.ok) {
    return { prepared, provider: fakeProvider() };
  }
  const options: AcceptOptions = { record: recordOf(prepared) };
  if (overrides.snapshot !== undefined) {
    options.snapshot = overrides.snapshot;
  }
  const { provider } = acceptThrough(options);
  return { prepared, provider };
}

/** 模拟宿主受理并断言被拒：返回错误，且提供方一次都没被调用。 */
function expectRejected(options: AcceptOptions, code: IUIErrorCode, path?: string): IUIError {
  const { gate, provider } = acceptThrough(options);
  const error = expectCode(gate, code, path);
  expect(provider.executeCalls).toHaveLength(0);
  expect(provider.reconcileCalls).toHaveLength(0);
  return error;
}

/** 无需确认的 explain 动作的准备记录、请求与绑定。 */
function explainFixture(): { record: ConfirmationRecord; request: DispatchIntent; binding: ActionBinding } {
  const prepared = prepare({
    snapshot: snapshot({ actions: [explainDescriptor()] }),
    binding: explainBinding(),
    input: {},
  });
  return {
    record: recordOf(prepared),
    request: {
      phase: 'execute',
      actionId: 'explain',
      baseRevision: 7,
      operationId: OPERATION_ID,
      input: {},
    },
    binding: explainBinding(),
  };
}

function explainAccept(
  options: { request?: Partial<DispatchIntent>; snapshot?: SurfaceSnapshot } = {},
): { gate: Result<ExecutionApproval>; provider: FakeProvider } {
  const fixture = explainFixture();
  const request: DispatchIntent = { ...fixture.request, ...options.request };
  const accept: AcceptOptions = {
    record: fixture.record,
    request,
    binding: fixture.binding,
    snapshot: options.snapshot ?? snapshot({ actions: [explainDescriptor()] }),
  };
  return acceptThrough(accept);
}

function expectCode(result: Result<unknown>, code: IUIErrorCode, path?: string): IUIError {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error('应当失败');
  }
  expect(result.error.code).toBe(code);
  if (path !== undefined) {
    expect(result.error.path).toBe(path);
  }
  return result.error;
}

const PARAMS = {
  fields: { '/order/amount': 100, '/order/id': 'o-1', '/note': '加急' },
  input: INPUT,
  bindingVersion: 'commit-b1',
  sourceVersion: 'src-1',
};

const READ_ONLY_STATUSES: SurfaceStatus[] = [
  'submitting',
  'uncertain',
  'submitted',
  'partial',
  'closed',
  'expired',
];

describe('登记', () => {
  it('重复的 actionId 不能登记', () => {
    const registry = createProviderRegistry();
    registry.register(explainBinding());
    expect(() => registry.register(explainBinding({ operation: '另一个操作' }))).toThrow(/重复/);
    expect(registry.list()).toHaveLength(1);
  });

  it('tool 绑定没有提供方不能登记', () => {
    const registry = createProviderRegistry();
    expect(() => registry.register(commitBinding())).toThrow(/提供方/);
    expect(registry.get('commit')).toBeUndefined();
  });

  it('tool 绑定缺少提供方 ID 或操作名不能登记', () => {
    const registry = createProviderRegistry();
    const provider = fakeProvider().port;
    expect(() => registry.register(commitBinding({ providerId: '' }), provider)).toThrow(/提供方/);
    expect(() => registry.register(commitBinding({ operation: '' }), provider)).toThrow(/操作/);
    expect(registry.list()).toHaveLength(0);
  });

  it('终结型动作不能幂等或不能对账时不能登记', () => {
    const registry = createProviderRegistry();
    const provider = fakeProvider().port;
    expect(() => registry.register(commitBinding({ idempotent: false }), provider)).toThrow(/幂等/);
    expect(() => registry.register(commitBinding({ reconcilable: false }), provider)).toThrow(/对账/);
    expect(registry.list()).toHaveLength(0);
  });

  it('写副作用却无需准备的绑定不能登记', () => {
    const registry = createProviderRegistry();
    expect(() =>
      registry.register(commitBinding({ prepare: 'none', terminal: false }), fakeProvider().port),
    ).toThrow(/准备/);
  });

  it('inputSchema 形状不对不能登记', () => {
    const registry = createProviderRegistry();
    const provider = fakeProvider().port;
    for (const inputSchema of [{ type: 'string' }, { type: 'object' }, { type: 'object', properties: [] }, 'object']) {
      expect(() => registry.register(commitBinding({ inputSchema }), provider)).toThrow(/inputSchema/);
    }
    expect(() =>
      registry.register(
        commitBinding({ inputSchema: { type: 'object', properties: { constructor: { type: 'string' } } } }),
        provider,
      ),
    ).toThrow(/inputSchema/);
    expect(registry.list()).toHaveLength(0);
  });

  it('读路径或脱敏路径不是受限指针或含禁段不能登记', () => {
    const registry = createProviderRegistry();
    const provider = fakeProvider().port;
    for (const pointer of ['order', '/order~1', '/__proto__/x', '/constructor', '', '/a//b', '/order/', '/prototype']) {
      expect(() => registry.register(commitBinding({ readPaths: [pointer] }), provider)).toThrow(/指针/);
      expect(() => registry.register(commitBinding({ redactPaths: [pointer] }), provider)).toThrow(/指针/);
    }
    expect(registry.list()).toHaveLength(0);
  });

  it('形状不合法的绑定不能登记', () => {
    const registry = createProviderRegistry();
    const provider = fakeProvider().port;
    // 故意喂入形状不合法的绑定，模拟来自配置文件的原始对象。
    const malformed = (overrides: Record<string, unknown>): ActionBinding =>
      ({ ...commitBinding(), ...overrides }) as ActionBinding;
    expect(() => registry.register(malformed({ actionId: '' }), provider)).toThrow(/actionId/);
    expect(() => registry.register(malformed({ actionId: 7 }), provider)).toThrow(/actionId/);
    expect(() => registry.register(malformed({ kind: 'script' }), provider)).toThrow(/类别/);
    expect(() => registry.register(malformed({ providerId: 7 }), provider)).toThrow(/providerId/);
    expect(() => registry.register(malformed({ operation: null }), provider)).toThrow(/operation/);
    expect(() => registry.register(malformed({ readPaths: '/order' }), provider)).toThrow(/指针/);
    expect(() => registry.register(malformed({ readPaths: [7] }), provider)).toThrow(/指针/);
    expect(() => registry.register(malformed({ sideEffect: 'write!' }), provider)).toThrow(/副作用/);
    expect(() => registry.register(malformed({ terminal: 'yes' }), provider)).toThrow(/布尔/);
    expect(() => registry.register(malformed({ idempotent: 1 }), provider)).toThrow(/布尔/);
    expect(() => registry.register(malformed({ reconcilable: null }), provider)).toThrow(/布尔/);
    expect(() => registry.register(malformed({ prepare: 'maybe' }), provider)).toThrow(/准备/);
    expect(() => registry.register(malformed({ bindingVersion: '' }), provider)).toThrow(/bindingVersion/);
    expect(() => registry.register(malformed({ validationTtlMs: 0 }), provider)).toThrow(/validationTtlMs/);
    expect(() => registry.register(malformed({ validationTtlMs: -1 }), provider)).toThrow(/validationTtlMs/);
    expect(() => registry.register(malformed({ validationTtlMs: Number.NaN }), provider)).toThrow(/validationTtlMs/);
    expect(registry.list()).toHaveLength(0);
  });

  it('合法绑定可以登记并按 ID 读取与列举', () => {
    const registry = createProviderRegistry();
    registry.register(commitBinding(), fakeProvider().port);
    registry.register(explainBinding());
    expect(registry.get('commit')).toEqual(commitBinding());
    expect(registry.get('explain')).toEqual(explainBinding());
    expect(registry.get('unknown')).toBeUndefined();
    expect(registry.list().map((binding) => binding.actionId)).toEqual(['commit', 'explain']);
  });

  it('登记后修改原绑定不影响已登记内容', () => {
    const registry = createProviderRegistry();
    const original = commitBinding();
    registry.register(original, fakeProvider().port);
    original.readPaths.push('/order/buyer/phone');
    expect(registry.get('commit')).toEqual(commitBinding());
    expect(Object.isFrozen(registry.get('commit'))).toBe(true);
    expect(Object.isFrozen(registry.get('commit')?.readPaths)).toBe(true);
  });

  it('登记不冻结也不修改调用方的绑定', () => {
    const registry = createProviderRegistry();
    const original = commitBinding();
    registry.register(original, fakeProvider().port);
    expect(Object.isFrozen(original)).toBe(false);
    expect(original).toEqual(commitBinding());
  });

  it('两个登记表互不影响', () => {
    const left = createProviderRegistry();
    const right = createProviderRegistry();
    left.register(commitBinding(), fakeProvider().port);
    expect(right.get('commit')).toBeUndefined();
    expect(right.list()).toHaveLength(0);
    right.register(commitBinding({ bindingVersion: 'commit-b2' }), fakeProvider().port);
    expect(left.get('commit')).toEqual(commitBinding());
    expect(right.get('commit')).toEqual(commitBinding({ bindingVersion: 'commit-b2' }));
  });
});

describe('授权', () => {
  function registryWith(binding: ActionBinding = commitBinding()) {
    const registry = createProviderRegistry();
    registry.register(binding, fakeProvider().port);
    return registry;
  }

  it('未登记的动作返回 ACTION_UNAVAILABLE', () => {
    const error = expectCode(
      registryWith().authorize(SCOPE, snapshot(), 'unknown', {}),
      'ACTION_UNAVAILABLE',
      '/actionId',
    );
    expect(error.message).toContain('unknown');
  });

  it('卡片未声明的动作返回 ACTION_UNAVAILABLE', () => {
    const current = snapshot({ actions: [explainDescriptor()] });
    expectCode(registryWith().authorize(SCOPE, current, 'commit', {}), 'ACTION_UNAVAILABLE', '/actionId');
  });

  it('描述符不可执行返回 ACTION_UNAVAILABLE', () => {
    const registry = registryWith();
    const first = snapshot({ actions: [descriptor({ executable: false })] });
    expectCode(registry.authorize(SCOPE, first, 'commit', {}), 'ACTION_UNAVAILABLE', '/actions/0/id');
    const second = snapshot({ actions: [explainDescriptor(), descriptor({ executable: false })] });
    expectCode(registry.authorize(SCOPE, second, 'commit', {}), 'ACTION_UNAVAILABLE', '/actions/1/id');
  });

  it('描述符类别与绑定不一致返回 ACTION_UNAVAILABLE', () => {
    const current = snapshot({ actions: [descriptor({ kind: 'agent' })] });
    expectCode(registryWith().authorize(SCOPE, current, 'commit', {}), 'ACTION_UNAVAILABLE', '/actions/0/id');
  });

  it('描述符终结标记与绑定不一致返回 ACTION_UNAVAILABLE', () => {
    const current = snapshot({ actions: [descriptor({ terminal: false })] });
    expectCode(registryWith().authorize(SCOPE, current, 'commit', {}), 'ACTION_UNAVAILABLE', '/actions/0/id');
  });

  it('绑定要求确认而描述符不要求时返回 ACTION_UNAVAILABLE', () => {
    const current = snapshot({ actions: [descriptor({ prepare: 'none' })] });
    expectCode(registryWith().authorize(SCOPE, current, 'commit', {}), 'ACTION_UNAVAILABLE', '/actions/0/id');
  });

  it('绑定不要求而描述符要求确认时通过（只能更严）', () => {
    const current = snapshot({ actions: [explainDescriptor(), descriptor({ prepare: 'none' })] });
    const authorized = registryWith(explainBinding()).authorize(SCOPE, current, 'explain', {});
    expect(authorized).toEqual({
      ok: true,
      value: { binding: explainBinding(), descriptor: explainDescriptor() },
    });
  });

  it('范围缺少任一字段返回 ACCESS_DENIED', () => {
    const registry = registryWith();
    for (const scope of [
      { tenantId: '', actorId: 'actor-1', sessionId: 'session-1' },
      { tenantId: 'tenant-1', actorId: '', sessionId: 'session-1' },
      { tenantId: 'tenant-1', actorId: 'actor-1', sessionId: '' },
    ]) {
      expectCode(registry.authorize(scope, snapshot(), 'commit', {}), 'ACCESS_DENIED');
    }
    // 故意缺一个字段，模拟未经校验的范围对象。
    const missing = { tenantId: 'tenant-1', actorId: 'actor-1' } as unknown as Scope;
    expectCode(registry.authorize(missing, snapshot(), 'commit', {}), 'ACCESS_DENIED');
  });

  it('输入带白名单外的键返回 INVALID_FIELD', () => {
    expectCode(
      registryWith().authorize(SCOPE, snapshot(), 'commit', { selection: [], extra: 1 }),
      'INVALID_FIELD',
      '/input/extra',
    );
  });

  it('输入带禁段键返回 INVALID_FIELD', () => {
    const registry = registryWith();
    // JSON 解析出的对象才有 own 的 __proto__ 键。
    const protoInput = JSON.parse('{"__proto__": {"x": 1}}');
    expectCode(registry.authorize(SCOPE, snapshot(), 'commit', protoInput), 'INVALID_FIELD', '/input/__proto__');
    expectCode(
      registry.authorize(SCOPE, snapshot(), 'commit', { constructor: 'x' }),
      'INVALID_FIELD',
      '/input/constructor',
    );
    expectCode(
      registry.authorize(SCOPE, snapshot(), 'commit', { prototype: 'x' }),
      'INVALID_FIELD',
      '/input/prototype',
    );
  });

  it('输入不是普通对象返回 INVALID_FIELD', () => {
    const registry = registryWith();
    for (const input of [null, [], 'x', undefined, 3]) {
      expectCode(registry.authorize(SCOPE, snapshot(), 'commit', input), 'INVALID_FIELD', '/input');
    }
  });

  it('没有 inputSchema 时输入必须为空对象', () => {
    const registry = registryWith(explainBinding());
    const current = snapshot({ actions: [explainDescriptor()] });
    expect(registry.authorize(SCOPE, current, 'explain', {}).ok).toBe(true);
    expectCode(
      registry.authorize(SCOPE, current, 'explain', { selection: [] }),
      'INVALID_FIELD',
      '/input/selection',
    );
  });

  it('合法输入通过并返回登记的绑定与卡片描述符', () => {
    const registry = registryWith();
    const current = snapshot();
    const authorized = registry.authorize(SCOPE, current, 'commit', { selection: ['r1'], comment: '尽快' });
    expect(authorized).toEqual({
      ok: true,
      value: { binding: commitBinding(), descriptor: descriptor() },
    });
    if (authorized.ok) {
      expect(authorized.value.binding).toBe(registry.get('commit'));
      expect(authorized.value.descriptor).toBe(current.actions[0]);
    }
  });

  it('授权不修改传入的快照与输入', () => {
    const registry = registryWith();
    const current = deepFreeze(snapshot());
    const input = deepFreeze({ selection: ['r1'] });
    const before = canonicalize({ current, input });
    expect(registry.authorize(deepFreeze({ ...SCOPE }), current, 'commit', input).ok).toBe(true);
    expect(canonicalize({ current, input })).toBe(before);
  });
});

describe('本地动作', () => {
  it('本地动作白名单固定为六项', () => {
    expect([...LOCAL_ACTION_IDS].sort()).toEqual(['collapse', 'expand', 'locate', 'page', 'reset', 'sort']);
    for (const actionId of LOCAL_ACTION_IDS) {
      expect(isLocalActionAllowed(actionId)).toBe(true);
    }
    expect(isLocalActionAllowed('runScript')).toBe(false);
    expect(isLocalActionAllowed('Sort')).toBe(false);
  });

  it('白名单外的本地动作返回 ACTION_UNAVAILABLE', () => {
    const current = snapshot({
      actions: [descriptor({ id: 'runScript', kind: 'local', prepare: 'none', terminal: false })],
    });
    expectCode(buildDispatchIntent('execute', current, 'runScript', {}), 'ACTION_UNAVAILABLE', '/actionId');
  });

  it('卡片未声明的动作返回 ACTION_UNAVAILABLE', () => {
    expectCode(buildDispatchIntent('prepare', snapshot(), 'sort', {}), 'ACTION_UNAVAILABLE', '/actionId');
  });

  it('baseRevision 取快照版本且 input 不被修改', () => {
    const current = deepFreeze(snapshot({ revision: 12 }));
    const input = deepFreeze({ selection: ['r1'], comment: '加急' });
    const intent = buildDispatchIntent('execute', current, 'commit', input);
    expect(intent).toEqual({
      ok: true,
      value: { phase: 'execute', actionId: 'commit', baseRevision: 12, input },
    });
    if (intent.ok) {
      expect(intent.value.input).toBe(input);
      expect(intent.value.baseRevision).toBe(current.revision);
    }
    expect(input).toEqual({ selection: ['r1'], comment: '加急' });
  });

  it('附加的操作号、确认引用与警告确认原样带入', () => {
    const intent = buildDispatchIntent('prepare', snapshot(), 'commit', {}, {
      operationId: OPERATION_ID,
      confirmationRef: CONFIRM_REF,
      acknowledgedWarningIds: ['warn_a'],
    });
    expect(intent).toEqual({
      ok: true,
      value: {
        phase: 'prepare',
        actionId: 'commit',
        baseRevision: 7,
        input: {},
        operationId: OPERATION_ID,
        confirmationRef: CONFIRM_REF,
        acknowledgedWarningIds: ['warn_a'],
      },
    });
  });

  it('白名单内的本地动作与 agent、tool 动作都能构造意图', () => {
    const current = snapshot({
      actions: [
        descriptor({ id: 'sort', kind: 'local', prepare: 'none', terminal: false }),
        explainDescriptor(),
        descriptor(),
      ],
    });
    for (const actionId of ['sort', 'explain', 'commit']) {
      expect(buildDispatchIntent('execute', current, actionId, {}).ok).toBe(true);
    }
  });
});

describe('agent 投影', () => {
  it('只包含读白名单里实际存在的路径', () => {
    expect(agentProjection(snapshot(), explainBinding())).toEqual({
      ok: true,
      value: { '/order/amount': 100, '/note': '加急' },
    });
  });

  it('脱敏路径被省略', () => {
    const binding = explainBinding({ readPaths: ['/order/buyer/phone', '/order/buyer/name', '/note'] });
    expect(agentProjection(snapshot(), binding)).toEqual({
      ok: true,
      value: { '/order/buyer/name': '张三', '/note': '加急' },
    });
  });

  it('读路径是脱敏路径的祖先或后代时整条省略，兄弟路径不受影响', () => {
    const current = snapshot();
    expect(agentProjection(current, explainBinding({ readPaths: ['/order'] }))).toEqual({ ok: true, value: {} });
    expect(agentProjection(current, explainBinding({ readPaths: ['/order/buyer'] }))).toEqual({ ok: true, value: {} });
    expect(agentProjection(current, explainBinding({ readPaths: ['/order/buyer/phone'] }))).toEqual({
      ok: true,
      value: {},
    });
    expect(
      agentProjection(current, explainBinding({ readPaths: ['/order/buyer/phone'], redactPaths: ['/order/buyer'] })),
    ).toEqual({ ok: true, value: {} });
    expect(agentProjection(current, explainBinding({ readPaths: ['/order/buyer/name'] }))).toEqual({
      ok: true,
      value: { '/order/buyer/name': '张三' },
    });
  });

  it('数组下标路径按位置取值', () => {
    const binding = explainBinding({ readPaths: ['/rows/1/id', '/rows/5/id', '/rows/x/id'] });
    expect(agentProjection(snapshot(), binding)).toEqual({ ok: true, value: { '/rows/1/id': 'r2' } });
  });

  it('不包含保护列表与回执，且是与快照数据无关的新对象', () => {
    const current = snapshot();
    const projection = agentProjection(
      current,
      explainBinding({ readPaths: ['/order/buyer/name', '/rows', '/protected', '/receipts'] }),
    );
    expect(projection.ok).toBe(true);
    if (!projection.ok) {
      return;
    }
    expect(Object.keys(projection.value)).toEqual(['/order/buyer/name', '/rows']);
    expect(JSON.stringify(projection.value)).not.toContain('o-1');
    expect(JSON.stringify(projection.value)).not.toContain('op_old');
    expect(projection.value['/rows']).toEqual(current.data.rows);
    expect(projection.value['/rows']).not.toBe(current.data.rows);
    expect(projection.value).not.toBe(current.data);
    expect(Object.isFrozen(projection.value)).toBe(true);
    expect(Object.isFrozen(projection.value['/rows'])).toBe(true);
  });

  it('tool 绑定调用投影返回 ACTION_UNAVAILABLE', () => {
    expectCode(agentProjection(snapshot(), commitBinding()), 'ACTION_UNAVAILABLE');
  });

  it('非法指针被跳过', () => {
    const parsed = JSON.parse('{"__proto__": {"secret": 1}, "note": "加急"}');
    const current: SurfaceSnapshot = { ...snapshot(), data: parsed };
    const binding = explainBinding({ readPaths: ['/__proto__/secret', '/constructor', 'note', '/note'] });
    expect(agentProjection(current, binding)).toEqual({ ok: true, value: { '/note': '加急' } });
  });
});

describe('准备', () => {
  it('预检缺失时返回 VALIDATION_BLOCKED 且提供方调用 0 次', () => {
    const { prepared, provider } = prepareThenAccept({ snapshot: withoutValidation() });
    const error = expectCode(prepared, 'VALIDATION_BLOCKED');
    expect(error.data).toEqual({ issues: [] });
    expect(provider.executeCalls).toHaveLength(0);
  });

  it('预检到期（等于到期时刻即失效）返回 VALIDATION_BLOCKED', () => {
    for (const expiresAt of [NOW, NOW - 1]) {
      const { prepared, provider } = prepareThenAccept({
        validation: validationFor({ expiresAt: new Date(expiresAt).toISOString() }),
      });
      expectCode(prepared, 'VALIDATION_BLOCKED');
      expect(provider.executeCalls).toHaveLength(0);
    }
    const fresh = prepare({ validation: validationFor({ expiresAt: new Date(NOW + 1).toISOString() }) });
    expect(fresh.ok).toBe(true);
  });

  it('预检到期时间不可解析时返回 VALIDATION_BLOCKED', () => {
    expectCode(prepare({ validation: validationFor({ expiresAt: '明天' }) }), 'VALIDATION_BLOCKED');
  });

  it('三版本不匹配时返回 VALIDATION_BLOCKED', () => {
    const cases: Array<[string, SurfaceSnapshot]> = [
      ['快照版本与预检的数据版本不同', snapshot({ revision: 8 })],
      ['模板指纹不符', snapshot({ origin: { templateFingerprint: 'tfp-2', sourceVersion: 'src-1' } })],
      ['来源版本不符', snapshot({ origin: { templateFingerprint: 'tfp-1', sourceVersion: 'src-2' } })],
      ['没有来源信息', withoutOrigin()],
      ['来源缺来源版本', snapshot({ origin: { templateFingerprint: 'tfp-1' } })],
      ['来源缺模板指纹', snapshot({ origin: { sourceVersion: 'src-1' } })],
    ];
    for (const [label, current] of cases) {
      const { prepared, provider } = prepareThenAccept({ snapshot: current });
      expect(prepared.ok, label).toBe(false);
      expectCode(prepared, 'VALIDATION_BLOCKED');
      expect(provider.executeCalls, label).toHaveLength(0);
    }
    expectCode(prepare({ validation: validationFor({ templateFingerprint: '' }) }), 'VALIDATION_BLOCKED');
    expectCode(prepare({ validation: validationFor({ sourceVersion: '' }) }), 'VALIDATION_BLOCKED');
  });

  it('预检含 error 时返回 VALIDATION_BLOCKED 并带问题列表', () => {
    const errors = [issue('error', '金额必须大于零'), WARNING_NOTE, issue('error', '缺少买家', { path: '/order/buyer' })];
    const { prepared, provider } = prepareThenAccept({ validation: validationFor({ issues: errors }) });
    const error = expectCode(prepared, 'VALIDATION_BLOCKED');
    expect(error.data).toEqual({ issues: errors });
    expect(provider.executeCalls).toHaveLength(0);
  });

  it('卡片不在 open 状态时返回 SURFACE_EXPIRED', () => {
    for (const status of READ_ONLY_STATUSES) {
      expectCode(prepare({ snapshot: snapshot({ status }) }), 'SURFACE_EXPIRED');
    }
  });

  it('范围不完整时返回 ACCESS_DENIED', () => {
    expectCode(
      prepare({ scope: { tenantId: 'tenant-1', actorId: '', sessionId: 'session-1' } }),
      'ACCESS_DENIED',
    );
  });

  it('描述符不可执行或与绑定不一致时返回 ACTION_UNAVAILABLE', () => {
    const notExecutable = snapshot({ actions: [descriptor({ executable: false })] });
    expectCode(prepare({ snapshot: notExecutable }), 'ACTION_UNAVAILABLE', '/actions/0/id');
    const otherKind = snapshot({ actions: [descriptor({ kind: 'agent' })] });
    expectCode(prepare({ snapshot: otherKind }), 'ACTION_UNAVAILABLE', '/actions/0/id');
    const foreign = snapshot({ actions: [explainDescriptor()] });
    expectCode(
      prepareOperation({
        scope: SCOPE,
        snapshot: foreign,
        binding: commitBinding(),
        descriptor: explainDescriptor(),
        input: INPUT,
        validation: foreign.validation,
        now: NOW,
      }),
      'ACTION_UNAVAILABLE',
      '/actionId',
    );
  });

  it('输入带白名单外或禁段的键返回 INVALID_FIELD', () => {
    expectCode(prepare({ input: { selection: [], extra: 1 } }), 'INVALID_FIELD', '/input/extra');
    const protoInput = JSON.parse('{"selection": [], "__proto__": {"x": 1}}');
    expectCode(prepare({ input: protoInput }), 'INVALID_FIELD', '/input/__proto__');
    // 故意喂入非对象，模拟未经校验的输入。
    const notAnObject = null as unknown as Record<string, unknown>;
    expectCode(prepare({ input: notAnObject }), 'INVALID_FIELD', '/input');
  });

  it('预检新鲜且无 error 时产出冻结参数、摘要、警告与确认', () => {
    const warnings = [WARNING_NOTE, WARNING_AMOUNT, issue('info', '提示')];
    const prepared = prepare({ validation: validationFor({ issues: warnings }) });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      return;
    }
    const value = prepared.value;
    const warningIds = [warningId(WARNING_NOTE), warningId(WARNING_AMOUNT)].sort();
    expect(value).toEqual({
      scope: SCOPE,
      surfaceId: 'sf-1',
      actionId: 'commit',
      revision: 7,
      params: PARAMS,
      paramsDigest: sha256Hex(canonicalize(PARAMS)),
      requiredWarningIds: warningIds,
      warningsDigest: sha256Hex(canonicalize(warningIds)),
      ruleVersion: 'rule-1',
      confirmationRef: CONFIRM_REF,
      confirmationExpiresAt: new Date(NOW + DEFAULT_LIMITS.confirmationTtlMs).toISOString(),
      bindingVersion: 'commit-b1',
      sourceVersion: 'src-1',
    });
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.scope)).toBe(true);
    expect(Object.isFrozen(value.requiredWarningIds)).toBe(true);
    expect(Object.isFrozen(value.params)).toBe(true);
    expect(Object.isFrozen(value.params.fields)).toBe(true);
    expect(Object.isFrozen(value.params.input)).toBe(true);
    const input = value.params.input;
    if (typeof input === 'object' && input !== null && 'selection' in input) {
      expect(Object.isFrozen(input.selection)).toBe(true);
    } else {
      throw new Error('参数里应当有冻结的 selection');
    }
  });

  it('警告 ID 排序去重，与预检里的顺序和重复无关', () => {
    const prepared = prepare({
      validation: validationFor({ issues: [WARNING_NOTE, WARNING_AMOUNT, WARNING_NOTE] }),
    });
    expect(prepared.ok && prepared.value.requiredWarningIds).toEqual(
      [warningId(WARNING_NOTE), warningId(WARNING_AMOUNT)].sort(),
    );
  });

  it('没有警告时警告集合为空但摘要仍是定值', () => {
    const prepared = prepare();
    expect(prepared.ok && prepared.value.requiredWarningIds).toEqual([]);
    expect(prepared.ok && prepared.value.warningsDigest).toBe(sha256Hex('[]'));
  });

  it('未给确认引用时生成 confirm_ 前缀的 24 位小写十六进制', () => {
    const current = snapshot();
    const args = {
      scope: SCOPE,
      snapshot: current,
      binding: commitBinding(),
      descriptor: descriptorOf(current),
      input: INPUT,
      validation: current.validation,
      now: NOW,
    };
    const first = prepareOperation(args);
    const second = prepareOperation(args);
    expect(first.ok && first.value.confirmationRef).toMatch(/^confirm_[0-9a-f]{24}$/);
    expect(second.ok && second.value.confirmationRef).toMatch(/^confirm_[0-9a-f]{24}$/);
    if (first.ok && second.ok) {
      expect(first.value.confirmationRef).not.toBe(second.value.confirmationRef);
    }
  });

  it('确认有效期用宿主给的时长且不超过默认上限', () => {
    const short = prepare({ confirmationTtlMs: 60_000 });
    expect(short.ok && short.value.confirmationExpiresAt).toBe(new Date(NOW + 60_000).toISOString());
    const capped = prepare({ confirmationTtlMs: DEFAULT_LIMITS.confirmationTtlMs * 2 });
    expect(capped.ok && capped.value.confirmationExpiresAt).toBe(
      new Date(NOW + DEFAULT_LIMITS.confirmationTtlMs).toISOString(),
    );
  });

  it('非法的确认有效期返回 INVALID_FIELD', () => {
    for (const confirmationTtlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectCode(prepare({ confirmationTtlMs }), 'INVALID_FIELD', '/confirmationTtlMs');
    }
  });

  it('脱敏路径的值不进入参数', () => {
    const prepared = prepare();
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(JSON.stringify(prepared.value.params)).not.toContain('13800000000');
      expect(JSON.stringify(prepared.value.params)).not.toContain('buyer');
    }
  });

  it('参数里的值是快照数据的副本', () => {
    const data = baseData();
    const prepared = prepare({
      snapshot: snapshot({ data }),
      binding: commitBinding({ readPaths: ['/rows', '/note'] }),
    });
    if (!prepared.ok) {
      throw new Error(prepared.error.message);
    }
    const rows = [{ id: 'r1' }, { id: 'r2' }];
    expect(prepared.value.params.fields).toEqual({ '/rows': rows, '/note': '加急' });
    data.rows.push({ id: 'r3' });
    expect(prepared.value.params.fields).toEqual({ '/rows': rows, '/note': '加急' });
  });

  it('prepare 为 none 时确认引用与到期都为空', () => {
    const current = snapshot({ actions: [explainDescriptor()] });
    const prepared = prepare({ snapshot: current, binding: explainBinding(), input: {} });
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.value.confirmationRef).toBeNull();
      expect(prepared.value.confirmationExpiresAt).toBeNull();
      expect(prepared.value.requiredWarningIds).toEqual([]);
      expect(prepared.value.params).toEqual({
        fields: { '/order/amount': 100, '/note': '加急' },
        input: {},
        bindingVersion: 'explain-b1',
        sourceVersion: 'src-1',
      });
    }
  });

  it('warningId 取路径、级别、文案、规则版本与来源的摘要前 12 位', () => {
    expect(warningId(WARNING_NOTE)).toBe(
      `warn_${sha256Hex(
        canonicalize({ severity: 'warning', message: '备注为空', path: '/note', ruleVersion: 'rule-1', source: 'provider' }),
      ).slice(0, 12)}`,
    );
    expect(warningId(WARNING_NOTE)).toHaveLength(17);
    expect(warningId(issue('error', '备注为空'))).not.toBe(warningId(WARNING_NOTE));
    expect(warningId(issue('warning', '备注为空', { ruleVersion: 'rule-2' }))).not.toBe(warningId(WARNING_NOTE));
    expect(warningId(issue('warning', '备注为空', { source: 'schema' }))).not.toBe(warningId(WARNING_NOTE));
    expect(warningId(issue('warning', '备注为空', { path: '/other' }))).not.toBe(warningId(WARNING_NOTE));
    expect(warningId({ severity: 'warning', message: '备注为空' })).toBe(
      `warn_${sha256Hex(canonicalize({ severity: 'warning', message: '备注为空' })).slice(0, 12)}`,
    );
  });
});

describe('执行门禁', () => {
  it('prepare 阶段的意图不能执行', () => {
    expectRejected({ request: executeRequest({ phase: 'prepare' }) }, 'REVISION_CONFLICT');
  });

  it('请求的动作与绑定不一致返回 REVISION_CONFLICT', () => {
    expectRejected({ request: executeRequest({ actionId: 'explain' }) }, 'REVISION_CONFLICT');
  });

  it('准备记录属于另一个动作时返回 REVISION_CONFLICT', () => {
    expectRejected({ record: recordOf(prepare(), { actionId: 'explain' }) }, 'REVISION_CONFLICT');
  });

  it('请求版本落后返回 REVISION_CONFLICT', () => {
    expectRejected({ request: executeRequest({ baseRevision: 6 }) }, 'REVISION_CONFLICT');
  });

  it('快照版本已前进返回 REVISION_CONFLICT', () => {
    expectRejected({ snapshot: snapshot({ revision: 8 }) }, 'REVISION_CONFLICT');
  });

  it('准备记录的版本与快照不一致返回 REVISION_CONFLICT', () => {
    expectRejected({ record: recordOf(prepare(), { revision: 6 }) }, 'REVISION_CONFLICT');
  });

  it('卡片不在 open 状态返回 SURFACE_EXPIRED', () => {
    for (const status of READ_ONLY_STATUSES) {
      expectRejected({ snapshot: snapshot({ status }) }, 'SURFACE_EXPIRED');
    }
  });

  it('换租户、主体或会话返回 ACCESS_DENIED', () => {
    for (const scope of [
      { ...SCOPE, tenantId: 'tenant-2' },
      { ...SCOPE, actorId: 'actor-2' },
      { ...SCOPE, sessionId: 'session-2' },
      { tenantId: 'tenant-1', actorId: '', sessionId: 'session-1' },
    ]) {
      expectRejected({ scope }, 'ACCESS_DENIED');
    }
  });

  it('换卡片返回 ACCESS_DENIED', () => {
    expectRejected({ snapshot: snapshot({ surfaceId: 'sf-2' }) }, 'ACCESS_DENIED');
  });

  it('描述符已不可执行返回 ACTION_UNAVAILABLE', () => {
    expectRejected(
      { snapshot: snapshot({ actions: [descriptor({ executable: false })] }) },
      'ACTION_UNAVAILABLE',
      '/actions/0/id',
    );
  });

  it('额外输入变化返回 CONFIRMATION_STALE', () => {
    expectRejected({ request: executeRequest({ input: { selection: ['r2'] } }) }, 'CONFIRMATION_STALE');
    expectRejected(
      { request: executeRequest({ input: { selection: ['r1'], comment: '加急' } }) },
      'CONFIRMATION_STALE',
    );
  });

  it('执行输入不合规返回 INVALID_FIELD', () => {
    expectRejected({ request: executeRequest({ input: { selection: [], extra: 1 } }) }, 'INVALID_FIELD', '/input/extra');
  });

  it('已保存字段在同版本下变化返回 CONFIRMATION_STALE', () => {
    const changed = snapshot({ data: { ...baseData(), order: { ...baseData().order, amount: 101 } } });
    expectRejected({ snapshot: changed }, 'CONFIRMATION_STALE');
  });

  it('来源版本变化返回 CONFIRMATION_STALE', () => {
    const current = snapshot({
      origin: { templateFingerprint: 'tfp-1', sourceVersion: 'src-2' },
      validation: validationFor({ sourceVersion: 'src-2' }),
    });
    expectRejected({ snapshot: current }, 'CONFIRMATION_STALE');
  });

  it('绑定版本变化返回 CONFIRMATION_STALE', () => {
    expectRejected({ binding: commitBinding({ bindingVersion: 'commit-b2' }) }, 'CONFIRMATION_STALE');
  });

  it('确认已被使用返回 CONFIRMATION_STALE', () => {
    expectRejected({ record: recordOf(prepare(), { consumed: true }) }, 'CONFIRMATION_STALE');
  });

  it('确认引用缺失或不符返回 CONFIRMATION_STALE', () => {
    const missing = executeRequest();
    delete missing.confirmationRef;
    expectRejected({ request: missing }, 'CONFIRMATION_STALE');
    expectRejected(
      { request: executeRequest({ confirmationRef: 'confirm_ffffffffffffffffffffffff' }) },
      'CONFIRMATION_STALE',
    );
    expectRejected({ record: recordOf(prepare(), { confirmationRef: null }) }, 'CONFIRMATION_STALE');
  });

  it('确认到期（等于到期时刻即失效）返回 CONFIRMATION_STALE', () => {
    const record = recordOf(prepare());
    const expiresAt = Date.parse(record.confirmationExpiresAt ?? '');
    expectRejected({ record, now: expiresAt }, 'CONFIRMATION_STALE');
    expectRejected({ record, now: expiresAt + 1 }, 'CONFIRMATION_STALE');
    expect(acceptThrough({ record, now: expiresAt - 1 }).gate.ok).toBe(true);
  });

  it('确认到期时间不可解析返回 CONFIRMATION_STALE', () => {
    expectRejected({ record: recordOf(prepare(), { confirmationExpiresAt: 'not-a-date' }) }, 'CONFIRMATION_STALE');
    expectRejected({ record: recordOf(prepare(), { confirmationExpiresAt: null }) }, 'CONFIRMATION_STALE');
  });

  it('规则版本变化返回 VALIDATION_BLOCKED', () => {
    const current = snapshot({ validation: validationFor({ ruleVersion: 'rule-2' }) });
    expectRejected({ snapshot: current }, 'VALIDATION_BLOCKED');
  });

  it('预检缺失、到期或版本不符返回 VALIDATION_BLOCKED', () => {
    expectRejected({ snapshot: withoutValidation() }, 'VALIDATION_BLOCKED');
    const stale: Array<[string, ValidationState]> = [
      ['预检到期', validationFor({ expiresAt: new Date(NOW).toISOString() })],
      ['预检的数据版本不符', validationFor({ dataRevision: 6 })],
      ['预检的模板指纹不符', validationFor({ templateFingerprint: 'tfp-2' })],
      ['预检的来源版本不符', validationFor({ sourceVersion: 'src-2' })],
      ['预检没有来源信息', validationFor({ sourceVersion: '' })],
    ];
    for (const [label, validation] of stale) {
      const current = snapshot({ validation });
      const { gate, provider } = acceptThrough({ snapshot: current });
      expectCode(gate, 'VALIDATION_BLOCKED');
      expect(provider.executeCalls, label).toHaveLength(0);
    }
  });

  it('预检含 error 返回 VALIDATION_BLOCKED 并带问题列表', () => {
    const errors = [issue('error', '金额必须大于零')];
    const error = expectRejected(
      { snapshot: snapshot({ validation: validationFor({ issues: errors }) }) },
      'VALIDATION_BLOCKED',
    );
    expect(error.data).toEqual({ issues: errors });
  });

  it('缺少警告确认返回 CONFIRMATION_STALE', () => {
    const record = recordOf(prepare({ validation: validationFor({ issues: [WARNING_NOTE, WARNING_AMOUNT] }) }));
    const current = snapshot({ validation: validationFor({ issues: [WARNING_NOTE, WARNING_AMOUNT] }) });
    expectRejected(
      { record, snapshot: current, request: executeRequest({ acknowledgedWarningIds: [warningId(WARNING_NOTE)] }) },
      'CONFIRMATION_STALE',
    );
    expectRejected({ record, snapshot: current }, 'CONFIRMATION_STALE');
    const missing = executeRequest();
    delete missing.acknowledgedWarningIds;
    expectRejected({ record, snapshot: current, request: missing }, 'CONFIRMATION_STALE');
  });

  it('多出警告确认返回 CONFIRMATION_STALE', () => {
    const record = recordOf(prepare({ validation: validationFor({ issues: [WARNING_NOTE] }) }));
    const current = snapshot({ validation: validationFor({ issues: [WARNING_NOTE] }) });
    expectRejected(
      {
        record,
        snapshot: current,
        request: executeRequest({ acknowledgedWarningIds: [warningId(WARNING_NOTE), warningId(WARNING_AMOUNT)] }),
      },
      'CONFIRMATION_STALE',
    );
    expectRejected({ request: executeRequest({ acknowledgedWarningIds: ['warn_extra'] }) }, 'CONFIRMATION_STALE');
  });

  it('警告确认与顺序和重复无关', () => {
    const current = snapshot({ validation: validationFor({ issues: [WARNING_NOTE, WARNING_AMOUNT] }) });
    const record = recordOf(prepare({ snapshot: current }));
    const { gate, provider } = acceptThrough({
      record,
      snapshot: current,
      request: executeRequest({
        acknowledgedWarningIds: [warningId(WARNING_AMOUNT), warningId(WARNING_NOTE), warningId(WARNING_NOTE)],
      }),
    });
    expect(gate.ok).toBe(true);
    expect(provider.executeCalls).toHaveLength(1);
  });

  it('当前预检的警告集合变化返回 CONFIRMATION_STALE', () => {
    const record = recordOf(prepare({ validation: validationFor({ issues: [WARNING_NOTE] }) }));
    const grown = snapshot({ validation: validationFor({ issues: [WARNING_NOTE, WARNING_AMOUNT] }) });
    const request = executeRequest({ acknowledgedWarningIds: [warningId(WARNING_NOTE)] });
    expectRejected({ record, snapshot: grown, request }, 'CONFIRMATION_STALE');
    const cleared = snapshot();
    expectRejected({ record, snapshot: cleared, request }, 'CONFIRMATION_STALE');
  });

  it('无需确认的动作不带确认即可通过', () => {
    const { gate, provider } = explainAccept();
    expect(gate.ok).toBe(true);
    expect(provider.executeCalls).toHaveLength(1);
  });

  it('无需确认的动作带了确认引用或警告确认返回 INVALID_FIELD', () => {
    const withRef = explainAccept({ request: { confirmationRef: CONFIRM_REF } });
    expectCode(withRef.gate, 'INVALID_FIELD', '/confirmationRef');
    expect(withRef.provider.executeCalls).toHaveLength(0);
    const withAcks = explainAccept({ request: { acknowledgedWarningIds: ['warn_0123456789ab'] } });
    expectCode(withAcks.gate, 'INVALID_FIELD', '/acknowledgedWarningIds');
    expect(withAcks.provider.executeCalls).toHaveLength(0);
    expect(explainAccept({ request: { acknowledgedWarningIds: [] } }).provider.executeCalls).toHaveLength(1);
  });

  it('无需确认的动作执行时不要求预检新鲜', () => {
    const current = withoutValidation({ actions: [explainDescriptor()] });
    const { gate } = explainAccept({ snapshot: current });
    expect(gate.ok).toBe(true);
  });

  it('无需确认的动作保存字段变化同样返回 CONFIRMATION_STALE', () => {
    const changed = snapshot({ actions: [explainDescriptor()], data: { ...baseData(), note: '不急' } });
    const { gate, provider } = explainAccept({ snapshot: changed });
    expectCode(gate, 'CONFIRMATION_STALE');
    expect(provider.executeCalls).toHaveLength(0);
  });
});

describe('成功路径', () => {
  it('门禁全过时返回冻结参数与必需警告', () => {
    const current = snapshot({ validation: validationFor({ issues: [WARNING_NOTE] }) });
    const record = recordOf(prepare({ snapshot: current }));
    const { gate, provider } = acceptThrough({
      record,
      snapshot: current,
      request: executeRequest({ acknowledgedWarningIds: [warningId(WARNING_NOTE)] }),
    });
    expect(gate.ok).toBe(true);
    if (!gate.ok) {
      return;
    }
    expect(gate.value.params).toEqual(PARAMS);
    expect(gate.value.params).toBe(record.params);
    expect(Object.isFrozen(gate.value.params)).toBe(true);
    expect(gate.value.requiredWarningIds).toEqual([warningId(WARNING_NOTE)]);
    expect(provider.executeCalls).toHaveLength(1);
    expect(provider.executeCalls[0]?.params).toBe(record.params);
    expect(provider.executeCalls[0]?.downstreamRequestId).toBe(OPERATION_ID);
  });

  it('执行门禁不消费确认', () => {
    const record = recordOf(prepare());
    expect(acceptThrough({ record }).gate.ok).toBe(true);
    expect(record.consumed).toBe(false);
  });

  it('同一操作号同内容的请求摘要相等', () => {
    const first = executeRequest();
    const second = executeRequest({ input: { selection: ['r1'] }, acknowledgedWarningIds: [] });
    expect(requestDigest(first)).toBe(requestDigest(second));
    expect(requestDigest(first)).toMatch(/^[0-9a-f]{64}$/);
    const reordered: DispatchIntent = {
      acknowledgedWarningIds: [],
      input: { selection: ['r1'] },
      confirmationRef: CONFIRM_REF,
      operationId: OPERATION_ID,
      baseRevision: 7,
      actionId: 'commit',
      phase: 'execute',
    };
    expect(requestDigest(reordered)).toBe(requestDigest(first));
  });

  it('显式 undefined 的可选字段视同缺省', () => {
    const absent = executeRequest();
    delete absent.input;
    delete absent.confirmationRef;
    // 模拟 JS 调用方显式带上 undefined。
    const explicit = { ...absent, input: undefined, confirmationRef: undefined } as unknown as DispatchIntent;
    expect(requestDigest(explicit)).toBe(requestDigest(absent));
  });

  it('同号不同内容的请求摘要不等', () => {
    const base = requestDigest(executeRequest());
    const variants: DispatchIntent[] = [
      executeRequest({ phase: 'prepare' }),
      executeRequest({ actionId: 'explain' }),
      executeRequest({ baseRevision: 8 }),
      executeRequest({ operationId: 'op_000000000000000000000002' }),
      executeRequest({ input: { selection: ['r2'] } }),
      executeRequest({ input: { selection: ['r1', 'r1'] } }),
      executeRequest({ confirmationRef: 'confirm_ffffffffffffffffffffffff' }),
      executeRequest({ acknowledgedWarningIds: ['warn_0123456789ab'] }),
    ];
    for (const variant of variants) {
      expect(requestDigest(variant)).not.toBe(base);
    }
    expect(new Set(variants.map((variant) => requestDigest(variant))).size).toBe(variants.length);
  });

  it('requestDigest 不修改请求', () => {
    const request = deepFreeze(executeRequest());
    const before = canonicalize(request);
    requestDigest(request);
    expect(canonicalize(request)).toBe(before);
  });
});

describe('状态机', () => {
  const SURFACE_EDGES: Array<[SurfaceStatus, Record<string, SurfaceStatus>]> = [
    [
      'open',
      { save: 'open', submit: 'submitting', close: 'closed', expire: 'expired' },
    ],
    [
      'submitting',
      {
        confirmed: 'submitted',
        rejected: 'open',
        uncertain: 'uncertain',
        reconcile_ok: 'submitted',
        reconcile_partial: 'partial',
        reconcile_none: 'open',
      },
    ],
    ['uncertain', { reconcile_ok: 'submitted', reconcile_partial: 'partial', reconcile_none: 'open' }],
    ['submitted', {}],
    ['partial', {}],
    ['closed', {}],
    ['expired', {}],
  ];
  const SURFACE_EVENTS = [
    'save',
    'submit',
    'confirmed',
    'rejected',
    'uncertain',
    'reconcile_ok',
    'reconcile_partial',
    'reconcile_none',
    'close',
    'expire',
  ] as const;

  const OPERATION_EDGES: Array<[OperationStatus | 'none', Record<string, OperationStatus>]> = [
    ['none', { accept: 'pending' }],
    ['pending', { succeeded: 'succeeded', partial: 'partial', failed: 'failed', unknown: 'unknown' }],
    ['unknown', { reconcile_ok: 'succeeded', reconcile_partial: 'partial', reconcile_none: 'failed' }],
    ['succeeded', {}],
    ['partial', {}],
    ['failed', {}],
  ];
  const OPERATION_EVENTS = [
    'accept',
    'succeeded',
    'partial',
    'failed',
    'unknown',
    'reconcile_ok',
    'reconcile_partial',
    'reconcile_none',
  ] as const;

  describe.each(SURFACE_EDGES)('卡片状态 %s', (state, edges) => {
    it.each(SURFACE_EVENTS)('事件 %s', (event) => {
      const result = nextSurfaceStatus(state, event);
      const expected = edges[event];
      if (expected === undefined) {
        const error = expectCode(result, 'INVALID_FIELD');
        expect(error.detail).toContain(`当前状态 ${state}`);
        expect(error.detail).toContain(`事件 ${event}`);
      } else {
        expect(result).toEqual({ ok: true, value: expected });
      }
    });
  });

  describe.each(OPERATION_EDGES)('操作状态 %s', (state, edges) => {
    it.each(OPERATION_EVENTS)('事件 %s', (event) => {
      const result = nextOperationStatus(state, event);
      const expected = edges[event];
      if (expected === undefined) {
        const error = expectCode(result, 'INVALID_FIELD');
        expect(error.detail).toContain(`当前状态 ${state}`);
        expect(error.detail).toContain(`事件 ${event}`);
      } else {
        expect(result).toEqual({ ok: true, value: expected });
      }
    });
  });

  it('summarizeItems 五种组合', () => {
    expect(summarizeItems([{ status: 'succeeded' }, { status: 'failed' }, { status: 'unknown' }])).toBe('unknown');
    expect(summarizeItems([{ status: 'succeeded' }, { status: 'succeeded' }])).toBe('succeeded');
    expect(summarizeItems([{ status: 'failed' }, { status: 'failed' }])).toBe('failed');
    expect(summarizeItems([{ status: 'succeeded' }, { status: 'failed' }])).toBe('partial');
    expect(summarizeItems([])).toBe('failed');
  });
});

describe('不可变', () => {
  it('准备不修改传入的快照、绑定、描述符、输入、范围与预检', () => {
    const current = deepFreeze(snapshot({ validation: validationFor({ issues: [WARNING_NOTE] }) }));
    const binding = deepFreeze(commitBinding());
    const scope = deepFreeze({ ...SCOPE });
    const input = deepFreeze({ selection: ['r1'] });
    const before = canonicalize({ current, binding, scope, input });
    const prepared = prepareOperation({
      scope,
      snapshot: current,
      binding,
      descriptor: descriptorOf(current),
      input,
      validation: current.validation,
      now: NOW,
    });
    expect(prepared.ok).toBe(true);
    expect(canonicalize({ current, binding, scope, input })).toBe(before);
  });

  it('执行门禁不修改传入的快照、绑定、预检、请求与准备记录', () => {
    const current = deepFreeze(snapshot({ validation: validationFor({ issues: [WARNING_NOTE] }) }));
    const binding = deepFreeze(commitBinding());
    const record = deepFreeze(recordOf(prepare({ snapshot: current })));
    const request = deepFreeze(executeRequest({ acknowledgedWarningIds: [warningId(WARNING_NOTE)] }));
    const scope = deepFreeze({ ...SCOPE });
    const before = canonicalize({ current, binding, record, request, scope });
    const gate = validateExecute({
      scope,
      snapshot: current,
      binding,
      descriptor: descriptorOf(current),
      prepared: record,
      request,
      validation: current.validation,
      now: NOW,
    });
    expect(gate.ok).toBe(true);
    expect(canonicalize({ current, binding, record, request, scope })).toBe(before);
    expect(record.consumed).toBe(false);
  });

  it('投影不修改快照与绑定', () => {
    const current = deepFreeze(snapshot());
    const binding = deepFreeze(explainBinding());
    const before = canonicalize({ current, binding });
    expect(agentProjection(current, binding).ok).toBe(true);
    expect(canonicalize({ current, binding })).toBe(before);
  });
});

describe('幂等键', () => {
  it('不同范围、卡片或操作号的键互不相同', () => {
    const keys = new Set([
      operationKey(SCOPE, 'sf-1', 'op_1'),
      operationKey({ ...SCOPE, tenantId: 'tenant-2' }, 'sf-1', 'op_1'),
      operationKey({ ...SCOPE, actorId: 'actor-2' }, 'sf-1', 'op_1'),
      operationKey({ ...SCOPE, sessionId: 'session-2' }, 'sf-1', 'op_1'),
      operationKey(SCOPE, 'sf-2', 'op_1'),
      operationKey(SCOPE, 'sf-1', 'op_2'),
    ]);
    expect(keys.size).toBe(6);
  });

  it('键稳定且不受分隔符歧义影响', () => {
    expect(operationKey(SCOPE, 'sf-1', 'op_1')).toBe(operationKey({ ...SCOPE }, 'sf-1', 'op_1'));
    expect(operationKey({ tenantId: 'a/b', actorId: 'c', sessionId: 'd' }, 'e', 'f')).not.toBe(
      operationKey({ tenantId: 'a', actorId: 'b/c', sessionId: 'd' }, 'e', 'f'),
    );
  });
});
