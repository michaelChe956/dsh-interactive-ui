/**
 * P03a 动作绑定、确认与操作状态机的行为用例。
 *
 * 覆盖登记、授权、本地动作、agent 投影、准备、执行门禁、成功路径、状态机、不可变、幂等键。
 * 本地证据是「返回错误 / 没有执行许可」；真实提供方的调用次数与下游请求号留给宿主集成断言。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CanonicalizationError, DEFAULT_LIMITS, canonicalize, parseStrictJSON, sha256Hex } from '@iui/protocol';
/** 构建后的包入口（dist）：P1a 新增的摘要回归必须走它，core 的导出或 dist 陈旧时这些断言才会红。 */
import { requestDigest as builtRequestDigest } from '@iui/core';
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
  type ProviderPort,
} from '../src/index.js';

const SCOPE: Scope = { tenantId: 'tenant-1', actorId: 'actor-1', sessionId: 'session-1' };
const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const CONFIRM_REF = 'confirm_0123456789abcdef01234567';
const OPERATION_ID = 'op_000000000000000000000001';
const INPUT = { selection: ['r1'] };
/** 夹具预检的期限：十分钟，晚于确认引用的默认五分钟。 */
const VALIDATION_EXPIRY = new Date(NOW + 10 * 60_000).toISOString();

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

/** 本地动作的描述符。 */
function localDescriptor(actionId: string): ActionDescriptor {
  return { id: actionId, kind: 'local', prepare: 'none', executable: true, terminal: false };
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

/** 本地动作绑定：无提供方、无副作用、无需确认。 */
function localBinding(actionId: string, overrides: Partial<ActionBinding> = {}): ActionBinding {
  return {
    actionId,
    kind: 'local',
    providerId: '',
    operation: '',
    readPaths: [],
    sideEffect: 'none',
    terminal: false,
    prepare: 'none',
    idempotent: false,
    reconcilable: false,
    bindingVersion: `${actionId}-b1`,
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
    expiresAt: VALIDATION_EXPIRY,
    issues: [],
    ...overrides,
  };
}

/** 去掉预检期限（exactOptionalPropertyTypes 下不能直接写 undefined）。 */
function withoutExpiry(validation: ValidationState): ValidationState {
  const copy = { ...validation };
  delete copy.expiresAt;
  return copy;
}

type SnapshotData = {
  order: { id: string; amount: number; buyer: { name: string; phone: string } };
  note: string;
  rows: Array<{ id: string; phone?: string }>;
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

/** 不带预检的快照。 */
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

/** tool 绑定登记所需的提供方；P03a 的纯逻辑不会调用它。 */
function toolProvider(): ProviderPort {
  return { execute: () => Promise.resolve({ status: 'succeeded' }) };
}

/** 模拟从存储读回的记录：JSON 往返后不再冻结，也不再是原对象。 */
function reload(record: ConfirmationRecord): ConfirmationRecord {
  return JSON.parse(JSON.stringify(record)) as ConfirmationRecord;
}

/** 用 Node 自带的 sha256 独立复算规范文本的摘要，不经过被测的 sha256Hex。 */
function nodeDigest(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

/** 按 JSON Pointer 规则还原路径里从第 from 段开始的键。 */
function decodeSegments(path: string, from: number): string[] {
  return path.split('/').slice(from).map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** 孤立的 UTF-16 代理项：只能留在进程内的 JS 值里；文本形式在解析阶段就被拒绝，规范化对值同样拒绝。 */
const LONE_HIGH = '\ud83d';
const LONE_LOW = '\ude00';

/** 动作摘要向量（P1a 的唯一动作摘要源）：期望值不由被测实现生成，这里只读取。 */
interface ActionDigestCase {
  name: string;
  input?: string;
  sha256?: string;
  digest?: string;
}
const ACTION_DIGEST_VECTOR = (
  JSON.parse(readFileSync(new URL('../../../conformance/vectors/agent-action-digest.json', import.meta.url), 'utf8')) as {
    cases: ActionDigestCase[];
  }
).cases;

/** 按名称前缀取向量用例的原始文本并严格解析成执行请求；前缀必须唯一命中。 */
function vectorRequest(prefix: string): { name: string; request: DispatchIntent; sha256: string | undefined } {
  const matches = ACTION_DIGEST_VECTOR.filter((testCase) => testCase.name.startsWith(prefix));
  expect(matches, prefix).toHaveLength(1);
  const testCase = matches[0];
  if (testCase === undefined) throw new Error(`向量里没有「${prefix}」`);
  const parsed = parseStrictJSON(testCase.input ?? '');
  expect(parsed.ok, testCase.name).toBe(true);
  if (!parsed.ok) throw new Error(`向量用例解析失败：${testCase.name}`);
  return { name: testCase.name, request: parsed.value as DispatchIntent, sha256: testCase.sha256 };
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

/** 本地动作的执行请求。 */
function localRequest(actionId: string): DispatchIntent {
  return { phase: 'execute', actionId, baseRevision: 7, operationId: OPERATION_ID, input: {} };
}

interface AcceptOptions {
  snapshot?: SurfaceSnapshot;
  record?: ConfirmationRecord;
  request?: DispatchIntent;
  binding?: ActionBinding;
  scope?: Scope;
  now?: number;
}

/** 直接待入执行门禁：结果就是有没有执行许可。 */
function accept(options: AcceptOptions = {}): Result<ExecutionApproval> {
  const current = options.snapshot ?? snapshot();
  const binding = options.binding ?? commitBinding();
  const record = options.record ?? recordOf(prepare());
  const request = options.request ?? executeRequest();
  return validateExecute({
    scope: options.scope ?? SCOPE,
    snapshot: current,
    binding,
    descriptor: descriptorOf(current, binding.actionId),
    prepared: record,
    request,
    validation: current.validation,
    now: options.now ?? NOW,
  });
}

/** 断言受理被拒：返回指定错误码，也就是没有执行许可。 */
function expectRejected(options: AcceptOptions, code: IUIErrorCode, path?: string): IUIError {
  return expectCode(accept(options), code, path);
}

/** 无需确认的 explain 动作的准备记录、请求与绑定；描述符的确认要求可以加严。 */
function explainPrepared(descriptorPrepare: 'required' | 'none' = 'none'): {
  record: ConfirmationRecord;
  binding: ActionBinding;
  snapshot: SurfaceSnapshot;
} {
  const binding = explainBinding();
  const current = snapshot({ actions: [{ ...explainDescriptor(), prepare: descriptorPrepare }] });
  const prepared = prepare({ snapshot: current, binding, input: {} });
  return { record: recordOf(prepared), binding, snapshot: current };
}

function explainRequest(overrides: Partial<DispatchIntent> = {}): DispatchIntent {
  return { phase: 'execute', actionId: 'explain', baseRevision: 7, operationId: OPERATION_ID, input: {}, ...overrides };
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

const CLOSED_STATUSES: SurfaceStatus[] = ['closed', 'expired'];
const UNAVAILABLE_STATUSES: SurfaceStatus[] = ['submitting', 'uncertain', 'submitted', 'partial'];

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
    expect(() => registry.register(commitBinding({ providerId: '' }), toolProvider())).toThrow(/提供方/);
    expect(() => registry.register(commitBinding({ operation: '' }), toolProvider())).toThrow(/操作/);
    expect(registry.list()).toHaveLength(0);
  });

  it('终结型动作不能幂等或不能对账时不能登记', () => {
    const registry = createProviderRegistry();
    expect(() => registry.register(commitBinding({ idempotent: false }), toolProvider())).toThrow(/幂等/);
    expect(() => registry.register(commitBinding({ reconcilable: false }), toolProvider())).toThrow(/对账/);
    expect(registry.list()).toHaveLength(0);
  });

  it('写副作用却无需准备的绑定不能登记', () => {
    const registry = createProviderRegistry();
    expect(() =>
      registry.register(commitBinding({ prepare: 'none', terminal: false }), toolProvider()),
    ).toThrow(/准备/);
  });

  it('inputSchema 形状不对不能登记', () => {
    const registry = createProviderRegistry();
    for (const inputSchema of [{ type: 'string' }, { type: 'object' }, { type: 'object', properties: [] }, 'object']) {
      expect(() => registry.register(commitBinding({ inputSchema }), toolProvider())).toThrow(/inputSchema/);
    }
    expect(() =>
      registry.register(
        commitBinding({ inputSchema: { type: 'object', properties: { constructor: { type: 'string' } } } }),
        toolProvider(),
      ),
    ).toThrow(/inputSchema/);
    expect(registry.list()).toHaveLength(0);
  });

  it('读路径或脱敏路径不是受限指针或含禁段不能登记', () => {
    const registry = createProviderRegistry();
    for (const pointer of ['order', '/order~1', '/__proto__/x', '/constructor', '', '/a//b', '/order/', '/prototype']) {
      expect(() => registry.register(commitBinding({ readPaths: [pointer] }), toolProvider())).toThrow(/指针/);
      expect(() => registry.register(commitBinding({ redactPaths: [pointer] }), toolProvider())).toThrow(/指针/);
    }
    expect(registry.list()).toHaveLength(0);
  });

  it('形状不合法的绑定不能登记', () => {
    const registry = createProviderRegistry();
    // 故意喂入形状不合法的绑定，模拟来自配置文件的原始对象。
    const malformed = (overrides: Record<string, unknown>): ActionBinding =>
      ({ ...commitBinding(), ...overrides }) as ActionBinding;
    expect(() => registry.register(malformed({ actionId: '' }), toolProvider())).toThrow(/actionId/);
    expect(() => registry.register(malformed({ actionId: 7 }), toolProvider())).toThrow(/actionId/);
    expect(() => registry.register(malformed({ kind: 'script' }), toolProvider())).toThrow(/类别/);
    expect(() => registry.register(malformed({ providerId: 7 }), toolProvider())).toThrow(/providerId/);
    expect(() => registry.register(malformed({ operation: null }), toolProvider())).toThrow(/operation/);
    expect(() => registry.register(malformed({ readPaths: '/order' }), toolProvider())).toThrow(/指针/);
    expect(() => registry.register(malformed({ readPaths: [7] }), toolProvider())).toThrow(/指针/);
    expect(() => registry.register(malformed({ sideEffect: 'write!' }), toolProvider())).toThrow(/副作用/);
    expect(() => registry.register(malformed({ terminal: 'yes' }), toolProvider())).toThrow(/布尔/);
    expect(() => registry.register(malformed({ idempotent: 1 }), toolProvider())).toThrow(/布尔/);
    expect(() => registry.register(malformed({ reconcilable: null }), toolProvider())).toThrow(/布尔/);
    expect(() => registry.register(malformed({ prepare: 'maybe' }), toolProvider())).toThrow(/准备/);
    expect(() => registry.register(malformed({ bindingVersion: '' }), toolProvider())).toThrow(/bindingVersion/);
    expect(() => registry.register(malformed({ validationTtlMs: 0 }), toolProvider())).toThrow(/validationTtlMs/);
    expect(() => registry.register(malformed({ validationTtlMs: -1 }), toolProvider())).toThrow(/validationTtlMs/);
    expect(() => registry.register(malformed({ validationTtlMs: Number.NaN }), toolProvider())).toThrow(/validationTtlMs/);
    expect(() => registry.register(malformed({ bindingVersion: 'b\ud83d' }), toolProvider())).toThrow(/bindingVersion/);
    expect(() => registry.register(malformed({ actionId: 'a\ud83d' }), toolProvider())).toThrow(/actionId/);
    expect(() => registry.register(malformed({ readPaths: ['/a\ud83d'] }), toolProvider())).toThrow(/指针/);
    expect(registry.list()).toHaveLength(0);
  });

  it('合法绑定可以登记并按 ID 读取与列举', () => {
    const registry = createProviderRegistry();
    registry.register(commitBinding(), toolProvider());
    registry.register(explainBinding());
    expect(registry.get('commit')).toEqual(commitBinding());
    expect(registry.get('explain')).toEqual(explainBinding());
    expect(registry.get('unknown')).toBeUndefined();
    expect(registry.list().map((binding) => binding.actionId)).toEqual(['commit', 'explain']);
  });

  it('登记后修改原绑定不影响已登记内容', () => {
    const registry = createProviderRegistry();
    const original = commitBinding();
    registry.register(original, toolProvider());
    original.readPaths.push('/order/buyer/phone');
    expect(registry.get('commit')).toEqual(commitBinding());
    expect(Object.isFrozen(registry.get('commit'))).toBe(true);
    expect(Object.isFrozen(registry.get('commit')?.readPaths)).toBe(true);
  });

  it('登记不冻结也不修改调用方的绑定', () => {
    const registry = createProviderRegistry();
    const original = commitBinding();
    registry.register(original, toolProvider());
    expect(Object.isFrozen(original)).toBe(false);
    expect(original).toEqual(commitBinding());
  });

  it('两个登记表互不影响', () => {
    const left = createProviderRegistry();
    const right = createProviderRegistry();
    left.register(commitBinding(), toolProvider());
    expect(right.get('commit')).toBeUndefined();
    expect(right.list()).toHaveLength(0);
    right.register(commitBinding({ bindingVersion: 'commit-b2' }), toolProvider());
    expect(left.get('commit')).toEqual(commitBinding());
    expect(right.get('commit')).toEqual(commitBinding({ bindingVersion: 'commit-b2' }));
  });
});

describe('授权', () => {
  function registryWith(binding: ActionBinding = commitBinding()) {
    const registry = createProviderRegistry();
    registry.register(binding, binding.kind === 'tool' ? toolProvider() : undefined);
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

  it('白名单外的本地动作即使登记与描述符一致也返回 ACTION_UNAVAILABLE', () => {
    const registry = registryWith(localBinding('wipe'));
    const current = snapshot({ actions: [localDescriptor('wipe')] });
    expectCode(registry.authorize(SCOPE, current, 'wipe', {}), 'ACTION_UNAVAILABLE', '/actions/0/id');
  });

  it('白名单内的本地动作可以授权', () => {
    const registry = registryWith(localBinding('sort'));
    const current = snapshot({ actions: [localDescriptor('sort')] });
    expect(registry.authorize(SCOPE, current, 'sort', {}).ok).toBe(true);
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


  it('白名单外输入键的诊断路径按段转义，能解析回实际的键', () => {
    const binding = commitBinding({
      inputSchema: { type: 'object', properties: { 'a/b': { type: 'string' }, ok: { type: 'string' } } },
    });
    const registry = registryWith(binding);
    const input = { 'x/y': 1 };
    const error = expectCode(registry.authorize(SCOPE, snapshot(), 'commit', input), 'INVALID_FIELD', '/input/x~1y');
    expect(decodeSegments(error.path ?? '', 2)).toEqual(['x/y']);
    expect(Object.hasOwn(input, decodeSegments(error.path ?? '', 2)[0] ?? '')).toBe(true);
    // 键名自身含孤立代理项时不能进路径，错误指向所在对象并在 detail 里写明第几个键。
    const tainted = { ok: 1, ['a\ud83db']: 1 };
    const keyError = expectCode(registry.authorize(SCOPE, snapshot(), 'commit', tainted), 'INVALID_FIELD', '/input');
    expect(keyError.detail).toContain('第 2 个自有键');
    expect(() => canonicalize(keyError)).not.toThrow();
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
    expect(isLocalActionAllowed('wipe')).toBe(false);
    expect(isLocalActionAllowed('Sort')).toBe(false);
  });

  it('本地动作名单在运行时不可修改', () => {
    expect(LOCAL_ACTION_IDS).not.toBeInstanceOf(Set);
    expect(Object.isFrozen(LOCAL_ACTION_IDS)).toBe(true);
    expect(Reflect.set(LOCAL_ACTION_IDS, 0, 'wipe')).toBe(false);
    expect(Reflect.set(LOCAL_ACTION_IDS, 'length', 7)).toBe(false);
    expect(() => Reflect.apply(Array.prototype.push, LOCAL_ACTION_IDS, ['wipe'])).toThrow(TypeError);
    expect(() => Object.defineProperty(LOCAL_ACTION_IDS, '6', { value: 'wipe' })).toThrow(TypeError);
    expect([...LOCAL_ACTION_IDS].sort()).toEqual(['collapse', 'expand', 'locate', 'page', 'reset', 'sort']);
    expect(isLocalActionAllowed('wipe')).toBe(false);
  });

  it('白名单外的本地动作返回 ACTION_UNAVAILABLE', () => {
    const current = snapshot({ actions: [localDescriptor('wipe')] });
    expectCode(buildDispatchIntent('execute', current, 'wipe', {}), 'ACTION_UNAVAILABLE', '/actionId');
  });

  it('白名单外的本地动作绕过意图构造器也不能准备或执行', () => {
    const binding = localBinding('wipe');
    const current = snapshot({ actions: [localDescriptor('wipe')] });
    expectCode(prepare({ snapshot: current, binding, input: {} }), 'ACTION_UNAVAILABLE', '/actions/0/id');
    // 直接构造的请求配一份手写记录，不经过 prepareOperation。
    const forged: ConfirmationRecord = { ...recordOf(prepare()), actionId: 'wipe' };
    expectRejected({ snapshot: current, binding, record: forged, request: localRequest('wipe') }, 'ACTION_UNAVAILABLE', '/actions/0/id');
  });

  it('白名单内的本地动作可以准备并执行', () => {
    const binding = localBinding('sort', { readPaths: ['/note'] });
    const current = snapshot({ actions: [localDescriptor('sort')] });
    const prepared = prepare({ snapshot: current, binding, input: {} });
    expect(prepared.ok).toBe(true);
    expect(accept({ snapshot: current, binding, record: recordOf(prepared), request: localRequest('sort') }).ok).toBe(true);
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
      actions: [localDescriptor('sort'), explainDescriptor(), descriptor()],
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

  it('读路径等于脱敏路径或位于其下时整条省略，兄弟路径不受影响', () => {
    const current = snapshot();
    expect(agentProjection(current, explainBinding({ readPaths: ['/order/buyer/phone'] }))).toEqual({
      ok: true,
      value: {},
    });
    expect(agentProjection(current, explainBinding({ readPaths: ['/order/buyer/phone'], redactPaths: ['/order/buyer'] }))).toEqual({
      ok: true,
      value: {},
    });
    expect(agentProjection(current, explainBinding({ readPaths: ['/order/buyer/name', '/order/buyer/phone'] }))).toEqual({
      ok: true,
      value: { '/order/buyer/name': '张三' },
    });
  });

  it('读路径是脱敏路径的祖先时保留其余字段，只剔除命中的后代', () => {
    const projection = agentProjection(snapshot(), explainBinding({ readPaths: ['/order', '/note'] }));
    expect(projection).toEqual({
      ok: true,
      value: {
        '/order': { id: 'o-1', amount: 100, buyer: { name: '张三' } },
        '/note': '加急',
      },
    });
    expect(JSON.stringify(projection)).not.toContain('13800000000');
  });

  it('脱敏数组元素时保留下标，用 null 占位', () => {
    const current = snapshot({
      data: {
        ...baseData(),
        rows: [{ id: 'r1', phone: 'p1' }, { id: 'r2', phone: 'p2' }, { id: 'r3' }],
      },
    });
    const binding = explainBinding({ readPaths: ['/rows'], redactPaths: ['/rows/0/phone', '/rows/1'] });
    expect(agentProjection(current, binding)).toEqual({
      ok: true,
      value: { '/rows': [{ id: 'r1' }, null, { id: 'r3' }] },
    });
  });

  it('脱敏路径指向不存在的位置时不影响其余字段', () => {
    const binding = explainBinding({ readPaths: ['/order'], redactPaths: ['/order/gone/x', '/order/amount/x', '/rows/9'] });
    expect(agentProjection(snapshot(), binding)).toEqual({
      ok: true,
      value: { '/order': baseData().order },
    });
  });

  it('数组下标路径按位置取值', () => {
    const binding = explainBinding({ readPaths: ['/rows/1/id', '/rows/5/id', '/rows/x/id'] });
    expect(agentProjection(snapshot(), binding)).toEqual({ ok: true, value: { '/rows/1/id': 'r2' } });
  });

  it('嵌套的普通自有属性原样保留', () => {
    const parsed = JSON.parse('{"meta": {"deep": {"k": 1}, "list": [true, null, {"n": 1.5}], "u": "é😀"}}');
    const current: SurfaceSnapshot = { ...snapshot(), data: parsed };
    const projection = agentProjection(current, explainBinding({ readPaths: ['/meta'] }));
    expect(projection.ok).toBe(true);
    if (!projection.ok) {
      return;
    }
    const meta = projection.value['/meta'];
    if (typeof meta !== 'object' || meta === null) {
      throw new Error('投影里应当有 meta');
    }
    expect(Object.keys(meta)).toEqual(['deep', 'list', 'u']);
    expect(canonicalize(meta)).toBe(canonicalize(parsed.meta));
  });

  it('读到的值内部带原型链字段名时返回 INVALID_FIELD', () => {
    // 协议的严格解析器会保留嵌套对象里 own 的 __proto__；与操作输入同一口径，值内部也禁止。
    const parsed = JSON.parse('{"meta": {"__proto__": {"x": 1}}}');
    const current: SurfaceSnapshot = { ...snapshot(), data: parsed };
    expectCode(
      agentProjection(current, explainBinding({ readPaths: ['/meta'] })),
      'INVALID_FIELD',
      '/data/meta/__proto__',
    );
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

  it('读到的值不是可规范化的 JSON 时返回 INVALID_FIELD', () => {
    const current = snapshot();
    current.data.note = undefined;
    expectCode(agentProjection(current, explainBinding({ readPaths: ['/note'] })), 'INVALID_FIELD', '/data/note');
  });

  it('字符串里的合法代理对原样保留', () => {
    const current = snapshot();
    current.data.note = '加急😀';
    const projection = agentProjection(current, explainBinding({ readPaths: ['/note'] }));
    expect(projection).toEqual({ ok: true, value: { '/note': '加急😀' } });
    expect(canonicalize(projection.ok ? projection.value : null)).toBe(canonicalize({ '/note': '加急😀' }));
  });

  it('可见字段含孤立代理项时返回错误而不是成功', () => {
    for (const note of [LONE_HIGH, LONE_LOW, `加急${LONE_HIGH}`, `${LONE_LOW}${LONE_HIGH}`]) {
      const current = snapshot();
      current.data.note = note;
      const error = expectCode(
        agentProjection(current, explainBinding({ readPaths: ['/note'] })),
        'INVALID_FIELD',
        '/data/note',
      );
      expect(() => canonicalize(error)).not.toThrow();
    }
  });

  it('脱敏分支里的不可规范化值被略过，放在可见分支才报错', () => {
    const current = snapshot();
    current.data.order = { ...baseData().order, secret: undefined };
    const redacted = explainBinding({ readPaths: ['/order'], redactPaths: ['/order/secret'] });
    expect(agentProjection(current, redacted)).toEqual({
      ok: true,
      value: { '/order': { id: 'o-1', amount: 100, buyer: { name: '张三', phone: '13800000000' } } },
    });
    const visible = explainBinding({ readPaths: ['/order'], redactPaths: ['/order/nothing'] });
    expectCode(agentProjection(current, visible), 'INVALID_FIELD', '/data/order/secret');
  });
});

describe('准备', () => {
  it('预检缺失时返回 VALIDATION_BLOCKED', () => {
    const error = expectCode(prepare({ snapshot: withoutValidation() }), 'VALIDATION_BLOCKED');
    expect(error.data).toEqual({ issues: [] });
  });

  it('预检没有期限时返回 VALIDATION_BLOCKED', () => {
    expectCode(prepare({ validation: withoutExpiry(validationFor()) }), 'VALIDATION_BLOCKED');
    expectCode(prepare({ validation: validationFor({ expiresAt: '明天' }) }), 'VALIDATION_BLOCKED');
  });

  it('预检期限边界：到期前一毫秒通过，等于到期时刻及之后拒绝', () => {
    const expiresAtMs = Date.parse(VALIDATION_EXPIRY);
    expect(prepare({ now: expiresAtMs - 1 }).ok).toBe(true);
    for (const now of [expiresAtMs, expiresAtMs + 1]) {
      expectCode(prepare({ now }), 'VALIDATION_BLOCKED');
    }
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
      expect(prepare({ snapshot: current }).ok, label).toBe(false);
      expectCode(prepare({ snapshot: current }), 'VALIDATION_BLOCKED');
    }
    expectCode(prepare({ validation: validationFor({ templateFingerprint: '' }) }), 'VALIDATION_BLOCKED');
    expectCode(prepare({ validation: validationFor({ sourceVersion: '' }) }), 'VALIDATION_BLOCKED');
  });

  it('预检含 error 时返回 VALIDATION_BLOCKED 并带问题列表', () => {
    const errors = [issue('error', '金额必须大于零'), WARNING_NOTE, issue('error', '缺少买家', { path: '/order/buyer' })];
    const error = expectCode(prepare({ validation: validationFor({ issues: errors }) }), 'VALIDATION_BLOCKED');
    expect(error.data).toEqual({ issues: errors });
  });

  it('卡片已关闭或到期时返回 SURFACE_EXPIRED', () => {
    for (const status of CLOSED_STATUSES) {
      expectCode(prepare({ snapshot: snapshot({ status }) }), 'SURFACE_EXPIRED');
    }
  });

  it('卡片在提交中、待核对或已终结时返回 ACTION_UNAVAILABLE 并写明状态', () => {
    for (const status of UNAVAILABLE_STATUSES) {
      const error = expectCode(prepare({ snapshot: snapshot({ status }) }), 'ACTION_UNAVAILABLE');
      expect(error.detail).toContain(`当前状态 ${status}`);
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

  it('绑定不要求确认而卡片当前要求确认时，准备仍签发确认引用与到期', () => {
    const { record } = explainPrepared('required');
    expect(record.confirmationRef).toMatch(/^confirm_[0-9a-f]{24}$/);
    expect(record.confirmationExpiresAt).toBe(new Date(NOW + DEFAULT_LIMITS.confirmationTtlMs).toISOString());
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
    expect(value.paramsDigest).toBe(nodeDigest(PARAMS));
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

  it('输入里嵌套的普通自有属性原样进入参数并参与摘要', () => {
    // 白名单键 comment 下的值形状由提供方校验；嵌套的普通自有属性原样保留。
    const parsed = JSON.parse(
      '{"selection": ["r1"], "comment": {"deep": [{"k": null}], "n": 1.5, "u": "é😀", "t": true, "f": false, "e": {}}}',
    );
    const prepared = prepare({ input: parsed });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      return;
    }
    const input = prepared.value.params.input;
    if (typeof input !== 'object' || input === null) {
      throw new Error('参数里应当有 input');
    }
    expect(canonicalize(input)).toBe(canonicalize(parsed));
    expect(Object.keys(Reflect.get(input, 'comment'))).toEqual(['deep', 'n', 'u', 't', 'f', 'e']);
    const expected = { fields: PARAMS.fields, input: parsed, bindingVersion: 'commit-b1', sourceVersion: 'src-1' };
    expect(prepared.value.paramsDigest).toBe(nodeDigest(expected));
  });

  it('输入值内部带 __proto__ 的对象返回 INVALID_FIELD', () => {
    // 协议的严格解析器会保留嵌套对象里 own 的 __proto__；操作输入在值内部同样禁止。
    const parsed = JSON.parse('{"selection": [{"ok": true, "__proto__": {"x": 1}}]}');
    expectCode(prepare({ input: parsed }), 'INVALID_FIELD', '/input/selection/0/__proto__');
  });

  it('输入值内部带 constructor 的数组元素返回 INVALID_FIELD', () => {
    expectCode(
      prepare({ input: { selection: [{ constructor: 'x' }] } }),
      'INVALID_FIELD',
      '/input/selection/0/constructor',
    );
    expectCode(
      prepare({ input: { selection: [{ nested: { prototype: 'x' } }] } }),
      'INVALID_FIELD',
      '/input/selection/0/nested/prototype',
    );
  });

  it('输入含不可规范化的值时返回 INVALID_FIELD 而不抛错', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['值为 undefined', { selection: undefined }, '/input/selection'],
      ['数组里有 undefined', { selection: [undefined] }, '/input/selection/0'],
      ['NaN', { selection: Number.NaN }, '/input/selection'],
      ['无穷', { selection: Number.POSITIVE_INFINITY }, '/input/selection'],
      ['函数', { selection: (): number => 1 }, '/input/selection'],
      ['循环引用', { selection: cyclic }, '/input/selection/self'],
      ['类实例', { selection: new Date(0) }, '/input/selection'],
      ['BigInt', { selection: 1n }, '/input/selection'],
    ];
    for (const [label, input, path] of cases) {
      expectCode(prepare({ input }), 'INVALID_FIELD', path);
      expect(prepare({ input }).ok, label).toBe(false);
    }
  });

  it('读到的字段值不是可规范化的 JSON 时返回 INVALID_FIELD', () => {
    const current = snapshot();
    current.data.note = undefined;
    expectCode(prepare({ snapshot: current }), 'INVALID_FIELD', '/params/fields/~1note');
  });

  it('诊断路径按段转义：参数里的字段键是指针，作为一个段', () => {
    const current = snapshot();
    current.data.note = undefined;
    expectCode(prepare({ snapshot: current }), 'INVALID_FIELD', '/params/fields/~1note');
    current.data.note = '加急';
    current.data.order = { ...baseData().order, secret: undefined };
    const whole = commitBinding({ readPaths: ['/order'] });
    expectCode(prepare({ snapshot: current, binding: whole }), 'INVALID_FIELD', '/params/fields/~1order/secret');
  });

  it('诊断路径按段转义，能解析回实际的输入键', () => {
    const binding = commitBinding({
      inputSchema: {
        type: 'object',
        properties: { 'a/b': { type: 'string' }, 'c~d': { type: 'string' }, 'a~1b': { type: 'string' } },
      },
    });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ 'a/b': [1, undefined] }, '/input/a~1b/1'],
      [{ 'c~d': undefined }, '/input/c~0d'],
      [{ 'a~1b': [undefined] }, '/input/a~01b/0'],
    ];
    for (const [input, path] of cases) {
      const error = expectCode(prepare({ binding, input }), 'INVALID_FIELD', path);
      // 去掉开头的空段与 input，下一段就是键本身；解析回去能命中那个键。
      const [key] = decodeSegments(error.path ?? '', 2);
      expect(Object.hasOwn(input, key ?? '')).toBe(true);
    }
  });

  it('字符串里的合法代理对原样进入参数并参与摘要', () => {
    const input = { selection: ['😀', 'a🙂b', `e\u0301`, LONE_HIGH + LONE_LOW] };
    const prepared = prepare({ input });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      return;
    }
    expect(canonicalize(prepared.value.params.input)).toBe(canonicalize(input));
    expect(prepared.value.paramsDigest).toBe(
      nodeDigest({ fields: PARAMS.fields, input, bindingVersion: 'commit-b1', sourceVersion: 'src-1' }),
    );
  });

  it('字符串含孤立代理项时返回 INVALID_FIELD 而不抛错', () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['孤立的高位代理', { selection: [LONE_HIGH] }, '/input/selection/0'],
      ['孤立的低位代理', { selection: [LONE_LOW] }, '/input/selection/0'],
      ['高位后面还是高位', { selection: [`a${LONE_HIGH}${LONE_HIGH}b`] }, '/input/selection/0'],
      ['低位在前的高位在后', { selection: [`${LONE_LOW}${LONE_HIGH}`] }, '/input/selection/0'],
      ['嵌套对象里的字符串', { selection: [], comment: `x${LONE_LOW}` }, '/input/comment'],
    ];
    for (const [label, input, path] of cases) {
      const error = expectCode(prepare({ input }), 'INVALID_FIELD', path);
      expect(prepare({ input }).ok, label).toBe(false);
      expect(() => canonicalize(error)).not.toThrow();
    }
  });

  it('键名含孤立代理项时返回 INVALID_FIELD，错误指向所在对象', () => {
    const input = { selection: [{ ok: 1, ['a\ud83db']: 1 }] };
    const error = expectCode(prepare({ input }), 'INVALID_FIELD', '/input/selection/0');
    expect(error.detail).toContain('第 2 个自有键');
    expect(() => canonicalize(error)).not.toThrow();
  });

  it('版本字符串含孤立代理项时返回 INVALID_FIELD 而不抛错', () => {
    expectCode(prepare({ binding: commitBinding({ bindingVersion: `commit${LONE_HIGH}-b1` }) }), 'INVALID_FIELD', '/params/bindingVersion');
    // 预检的来源版本必须与卡片一致，所以两处同时带孤立代理项；预检先过边界，错误指向预检里的那一处。
    const source = snapshot({
      origin: { templateFingerprint: 'tfp-1', sourceVersion: `src${LONE_LOW}-1` },
      validation: validationFor({ sourceVersion: `src${LONE_LOW}-1` }),
    });
    expectCode(prepare({ snapshot: source }), 'INVALID_FIELD', '/validation/sourceVersion');
    const rule = snapshot({ validation: validationFor({ ruleVersion: `rule${LONE_HIGH}-1` }) });
    expectCode(prepare({ snapshot: rule }), 'INVALID_FIELD', '/validation/ruleVersion');
    const message = snapshot({ validation: validationFor({ issues: [issue('warning', `备注${LONE_LOW}`)] }) });
    expectCode(prepare({ snapshot: message }), 'INVALID_FIELD', '/validation/issues/0/message');
    expectCode(
      prepare({ scope: { tenantId: 'tenant-1', actorId: `actor${LONE_HIGH}`, sessionId: 'session-1' } }),
      'INVALID_FIELD',
      '/scope/actorId',
    );
  });

  it('脱敏分支里的不可规范化值被略过，放在可见分支才报错', () => {
    const current = snapshot();
    current.data.order = { ...baseData().order, secret: undefined };
    const redacted = prepare({
      snapshot: current,
      binding: commitBinding({ readPaths: ['/order', '/note'], redactPaths: ['/order/secret'] }),
    });
    expect(redacted.ok).toBe(true);
    if (redacted.ok) {
      expect(redacted.value.params.fields).toEqual({
        '/order': { id: 'o-1', amount: 100, buyer: { name: '张三', phone: '13800000000' } },
        '/note': '加急',
      });
    }
    const visible = commitBinding({ readPaths: ['/order', '/note'], redactPaths: ['/order/nothing'] });
    expectCode(prepare({ snapshot: current, binding: visible }), 'INVALID_FIELD', '/params/fields/~1order/secret');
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

  it('注入空的确认引用返回 INVALID_FIELD', () => {
    for (const confirmationRef of ['', '   ']) {
      expectCode(prepare({ confirmationRef }), 'INVALID_FIELD', '/confirmationRef');
    }
    // 故意绕过类型，模拟 JS 调用方传入 null。
    const nullRef = null as unknown as string;
    expectCode(prepare({ confirmationRef: nullRef }), 'INVALID_FIELD', '/confirmationRef');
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

  it('读路径是脱敏路径的祖先时参数保留其余字段', () => {
    const prepared = prepare({ binding: commitBinding({ readPaths: ['/order', '/note'] }) });
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.value.params.fields).toEqual({
        '/order': { id: 'o-1', amount: 100, buyer: { name: '张三' } },
        '/note': '加急',
      });
      expect(prepared.value.paramsDigest).toBe(
        nodeDigest({
          fields: { '/order': { id: 'o-1', amount: 100, buyer: { name: '张三' } }, '/note': '加急' },
          input: INPUT,
          bindingVersion: 'commit-b1',
          sourceVersion: 'src-1',
        }),
      );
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
    const material = { severity: 'warning', message: '备注为空', path: '/note', ruleVersion: 'rule-1', source: 'provider' };
    expect(warningId(WARNING_NOTE)).toBe(`warn_${createHash('sha256').update(canonicalize(material)).digest('hex').slice(0, 12)}`);
    expect(warningId(WARNING_NOTE)).toHaveLength(17);
    expect(warningId(issue('error', '备注为空'))).not.toBe(warningId(WARNING_NOTE));
    expect(warningId(issue('warning', '备注为空', { ruleVersion: 'rule-2' }))).not.toBe(warningId(WARNING_NOTE));
    expect(warningId(issue('warning', '备注为空', { source: 'schema' }))).not.toBe(warningId(WARNING_NOTE));
    expect(warningId(issue('warning', '备注为空', { path: '/other' }))).not.toBe(warningId(WARNING_NOTE));
    const minimal = { severity: 'warning', message: '备注为空' };
    expect(warningId({ severity: 'warning', message: '备注为空' })).toBe(
      `warn_${createHash('sha256').update(canonicalize(minimal)).digest('hex').slice(0, 12)}`,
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

  it('卡片已关闭或到期时返回 SURFACE_EXPIRED', () => {
    for (const status of CLOSED_STATUSES) {
      expectRejected({ snapshot: snapshot({ status }) }, 'SURFACE_EXPIRED');
    }
  });

  it('卡片在提交中、待核对或已终结时返回 ACTION_UNAVAILABLE 并写明状态', () => {
    for (const status of UNAVAILABLE_STATUSES) {
      const error = expectRejected({ snapshot: snapshot({ status }) }, 'ACTION_UNAVAILABLE');
      expect(error.detail).toContain(`当前状态 ${status}`);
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

  it('执行输入含不可规范化的值时返回 INVALID_FIELD 而不抛错', () => {
    expectRejected(
      { request: executeRequest({ input: { selection: [undefined] } }) },
      'INVALID_FIELD',
      '/input/selection/0',
    );
    expectRejected(
      { request: executeRequest({ input: { selection: Number.NaN } }) },
      'INVALID_FIELD',
      '/input/selection',
    );
  });


  it('执行输入含孤立代理项时返回 INVALID_FIELD 而不抛错', () => {
    expectRejected(
      { request: executeRequest({ input: { selection: [LONE_HIGH] } }) },
      'INVALID_FIELD',
      '/input/selection/0',
    );
  });

  it('预检里的字符串含孤立代理项时返回 INVALID_FIELD 而不抛错', () => {
    const current = snapshot({ validation: validationFor({ ruleVersion: `rule${LONE_LOW}-1` }) });
    expectRejected({ snapshot: current }, 'INVALID_FIELD', '/validation/ruleVersion');
  });
  it('执行输入值内部带原型链字段名返回 INVALID_FIELD', () => {
    expectRejected(
      { request: executeRequest({ input: { selection: [{ constructor: 'x' }] } }) },
      'INVALID_FIELD',
      '/input/selection/0/constructor',
    );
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

  it('存量记录的确认引用为空时返回 INVALID_FIELD', () => {
    const record = reload(recordOf(prepare()));
    Reflect.set(record, 'confirmationRef', '');
    expectRejected({ record, request: executeRequest({ confirmationRef: '' }) }, 'INVALID_FIELD', '/confirmationRef');
  });

  it('确认到期（等于到期时刻即失效）返回 CONFIRMATION_STALE', () => {
    const record = recordOf(prepare());
    const expiresAt = Date.parse(record.confirmationExpiresAt ?? '');
    expectRejected({ record, now: expiresAt }, 'CONFIRMATION_STALE');
    expectRejected({ record, now: expiresAt + 1 }, 'CONFIRMATION_STALE');
    expect(accept({ record, now: expiresAt - 1 }).ok).toBe(true);
  });

  it('确认到期时间不可解析返回 CONFIRMATION_STALE', () => {
    expectRejected({ record: recordOf(prepare(), { confirmationExpiresAt: 'not-a-date' }) }, 'CONFIRMATION_STALE');
    expectRejected({ record: recordOf(prepare(), { confirmationExpiresAt: null }) }, 'CONFIRMATION_STALE');
  });

  it('规则版本变化返回 VALIDATION_BLOCKED', () => {
    const current = snapshot({ validation: validationFor({ ruleVersion: 'rule-2' }) });
    expectRejected({ snapshot: current }, 'VALIDATION_BLOCKED');
  });

  it('预检缺失、没有期限或版本不符返回 VALIDATION_BLOCKED', () => {
    expectRejected({ snapshot: withoutValidation() }, 'VALIDATION_BLOCKED');
    const stale: Array<[string, ValidationState]> = [
      ['预检没有期限', withoutExpiry(validationFor())],
      ['预检到期', validationFor({ expiresAt: new Date(NOW).toISOString() })],
      ['预检的数据版本不符', validationFor({ dataRevision: 6 })],
      ['预检的模板指纹不符', validationFor({ templateFingerprint: 'tfp-2' })],
      ['预检的来源版本不符', validationFor({ sourceVersion: 'src-2' })],
      ['预检没有来源信息', validationFor({ sourceVersion: '' })],
    ];
    for (const [label, validation] of stale) {
      const current = snapshot({ validation });
      expect(accept({ snapshot: current }).ok, label).toBe(false);
      expectCode(accept({ snapshot: current }), 'VALIDATION_BLOCKED');
    }
  });

  it('预检期限在执行时的边界：到期前一毫秒通过，等于到期时刻及之后拒绝', () => {
    // 预检一分钟到期，早于确认引用的五分钟：这里只让预检期限起作用。
    const expiresAtMs = NOW + 60_000;
    const current = snapshot({ validation: validationFor({ expiresAt: new Date(expiresAtMs).toISOString() }) });
    const record = recordOf(prepare({ snapshot: current }));
    expect(accept({ record, snapshot: current, now: expiresAtMs - 1 }).ok).toBe(true);
    for (const now of [expiresAtMs, expiresAtMs + 1]) {
      expectRejected({ record, snapshot: current, now }, 'VALIDATION_BLOCKED');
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
    const current = snapshot({ validation: validationFor({ issues: [WARNING_NOTE, WARNING_AMOUNT] }) });
    const record = recordOf(prepare({ validation: validationFor({ issues: [WARNING_NOTE, WARNING_AMOUNT] }) }));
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
    const current = snapshot({ validation: validationFor({ issues: [WARNING_NOTE] }) });
    const record = recordOf(prepare({ snapshot: current }));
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
    const gate = accept({
      record,
      snapshot: current,
      request: executeRequest({
        acknowledgedWarningIds: [warningId(WARNING_AMOUNT), warningId(WARNING_NOTE), warningId(WARNING_NOTE)],
      }),
    });
    expect(gate.ok).toBe(true);
  });

  it('当前预检的警告集合变化返回 CONFIRMATION_STALE', () => {
    const record = recordOf(prepare({ validation: validationFor({ issues: [WARNING_NOTE] }) }));
    const grown = snapshot({ validation: validationFor({ issues: [WARNING_NOTE, WARNING_AMOUNT] }) });
    const request = executeRequest({ acknowledgedWarningIds: [warningId(WARNING_NOTE)] });
    expectRejected({ record, snapshot: grown, request }, 'CONFIRMATION_STALE');
    const cleared = snapshot();
    expectRejected({ record, snapshot: cleared, request }, 'CONFIRMATION_STALE');
  });

  it('绑定不要求确认而卡片当前要求确认时，不带确认不能执行', () => {
    const { record, binding, snapshot: current } = explainPrepared('required');
    const missing = explainRequest();
    delete missing.confirmationRef;
    expectRejected({ record, binding, snapshot: current, request: missing }, 'CONFIRMATION_STALE');
    expectRejected(
      { record, binding, snapshot: current, request: explainRequest({ confirmationRef: 'confirm_ffffffffffffffffffffffff' }) },
      'CONFIRMATION_STALE',
    );
    expect(
      accept({
        record,
        binding,
        snapshot: current,
        request: explainRequest({ confirmationRef: record.confirmationRef ?? '' }),
      }).ok,
    ).toBe(true);
  });

  it('无需确认的动作不带确认字段即可通过', () => {
    const { record, binding, snapshot: current } = explainPrepared('none');
    expect(record.confirmationRef).toBeNull();
    expect(accept({ record, binding, snapshot: current, request: explainRequest() }).ok).toBe(true);
  });

  it('无需确认的动作带了确认引用或警告确认返回 INVALID_FIELD', () => {
    const withRef = explainPrepared('none');
    expectCode(
      accept({ ...withRef, request: explainRequest({ confirmationRef: CONFIRM_REF }) }),
      'INVALID_FIELD',
      '/confirmationRef',
    );
    const withAcks = explainPrepared('none');
    const nonEmpty = explainRequest({ acknowledgedWarningIds: ['warn_0123456789ab'] });
    expectCode(accept({ ...withAcks, request: nonEmpty }), 'INVALID_FIELD', '/acknowledgedWarningIds');
    const emptyList = explainPrepared('none');
    const empty = explainRequest({ acknowledgedWarningIds: [] });
    expectCode(accept({ ...emptyList, request: empty }), 'INVALID_FIELD', '/acknowledgedWarningIds');
  });

  it('无需确认的动作执行时不要求预检新鲜', () => {
    const { record, binding } = explainPrepared('none');
    const current = withoutValidation({ actions: [explainDescriptor()] });
    expect(accept({ record, binding, snapshot: current, request: explainRequest() }).ok).toBe(true);
  });

  it('无需确认的动作保存字段变化同样返回 CONFIRMATION_STALE', () => {
    const { record, binding } = explainPrepared('none');
    const changed = snapshot({
      actions: [explainDescriptor()],
      data: { ...baseData(), note: '不急' },
    });
    expectRejected({ record, binding, snapshot: changed, request: explainRequest() }, 'CONFIRMATION_STALE');
  });

  it('存量参数快照与摘要不一致时拒绝', () => {
    const tampered = reload(recordOf(prepare()));
    Reflect.set(tampered.params, 'fields', { ...PARAMS.fields, '/order/amount': 999 });
    expectRejected({ record: tampered }, 'INVALID_FIELD', '/params');
    const replaced = reload(recordOf(prepare()));
    Reflect.set(replaced.params, 'fields', '不是对象');
    expectRejected({ record: replaced }, 'INVALID_FIELD', '/params');
  });

  it('存量参数快照不可规范化时返回 INVALID_FIELD 而不抛错', () => {
    const broken = reload(recordOf(prepare()));
    Reflect.set(broken.params, 'input', { selection: [undefined] });
    expectRejected({ record: broken }, 'INVALID_FIELD', '/params/input/selection/0');
    const tainted = reload(recordOf(prepare()));
    Reflect.set(tainted.params, 'fields', { ...PARAMS.fields, '/note': { prototype: 'x' } });
    // 字段键是指针：在诊断路径里是一个转义过的段，解析回去能命中那个键。
    const error = expectRejected({ record: tainted }, 'INVALID_FIELD', '/params/fields/~1note/prototype');
    // 去掉开头的空段、params、fields，下一段解析回字段键，再下一段是成员。
    expect(decodeSegments(error.path ?? '', 3)).toEqual(['/note', 'prototype']);
  });

  it('存量快照含孤立代理项时在受理边界被拒而不是抛异常', () => {
    const record = reload(recordOf(prepare()));
    Reflect.set(record.params, 'fields', { ...PARAMS.fields, '/note': `加急${LONE_HIGH}` });
    expectRejected({ record }, 'INVALID_FIELD', '/params/fields/~1note');
    const keyRecord = reload(recordOf(prepare()));
    Reflect.set(keyRecord.params, 'input', { selection: [{ ['a\ud83db']: 1 }] });
    const error = expectRejected({ record: keyRecord }, 'INVALID_FIELD', '/params/input/selection/0');
    expect(error.detail).toContain('第 1 个自有键');
    expect(() => canonicalize(error)).not.toThrow();
  });
});

describe('成功路径', () => {
  it('门禁全过时返回深冻结的原参数快照与必需警告', () => {
    const current = snapshot({ validation: validationFor({ issues: [WARNING_NOTE] }) });
    // 独立构造的重载记录：不绑定对象身份。
    const record = reload(recordOf(prepare({ snapshot: current })));
    expect(Object.isFrozen(record.params)).toBe(false);
    const gate = accept({
      record,
      snapshot: current,
      request: executeRequest({ acknowledgedWarningIds: [warningId(WARNING_NOTE)] }),
    });
    expect(gate.ok).toBe(true);
    if (!gate.ok) {
      return;
    }
    expect(gate.value.params).toEqual(PARAMS);
    expect(gate.value.params).not.toBe(record.params);
    expect(Object.isFrozen(gate.value.params)).toBe(true);
    expect(Object.isFrozen(record.params)).toBe(false);
    const fields = gate.value.params.fields;
    if (typeof fields !== 'object' || fields === null) {
      throw new Error('参数里应当有 fields');
    }
    expect(Object.isFrozen(fields)).toBe(true);
    const input = gate.value.params.input;
    if (typeof input === 'object' && input !== null && 'selection' in input) {
      expect(Object.isFrozen(input.selection)).toBe(true);
    } else {
      throw new Error('参数里应当有 selection');
    }
    expect(gate.value.requiredWarningIds).toEqual([warningId(WARNING_NOTE)]);
    expect(Object.isFrozen(gate.value.requiredWarningIds)).toBe(true);
    expect(gate.value.requiredWarningIds).not.toBe(record.requiredWarningIds);
  });

  it('执行门禁不消费确认', () => {
    const record = recordOf(prepare());
    expect(accept({ record }).ok).toBe(true);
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

  it('构建后的 @iui/core：requestDigest 对动作摘要向量的接受用例返回与向量一致的十六进制摘要', () => {
    const accepted = ACTION_DIGEST_VECTOR.filter(
      (testCase): testCase is ActionDigestCase & { input: string; sha256: string; digest: string } =>
        typeof testCase.input === 'string' && typeof testCase.sha256 === 'string' && typeof testCase.digest === 'string',
    );
    expect(accepted.length).toBeGreaterThan(0);
    for (const testCase of accepted) {
      const digest = builtRequestDigest(vectorRequest(testCase.name).request);
      // 既有调用方拿到的是 64 位小写十六进制；新版 jcs-v1: 存储值由这 32 字节转出，这里钉住字节来源
      expect(digest, testCase.name).toMatch(/^[0-9a-f]{64}$/);
      expect(digest, testCase.name).toBe(testCase.sha256);
    }
  });

  it('构建后的 @iui/core：缺省与显式 [] 的 requestDigest 互不相同，并等于向量的三态基准', () => {
    const absent = vectorRequest('缺省：');
    const empty = vectorRequest('显式空数组：');
    expect(builtRequestDigest(absent.request)).toBe(absent.sha256);
    expect(builtRequestDigest(empty.request)).toBe(empty.sha256);
    expect(builtRequestDigest(absent.request)).not.toBe(builtRequestDigest(empty.request));
  });

  it('构建后的 @iui/core：requestDigest 遇到不可规范化的请求时抛出 @iui/protocol 的 CanonicalizationError', () => {
    // 先钉住导出：陈旧 dist 里没有这个名字时，对 undefined 的 instanceof 断言会退化成空过
    expect(typeof CanonicalizationError).toBe('function');
    const unrepresentable: DispatchIntent[] = [
      executeRequest({ actionId: `commit${LONE_HIGH}` }),
      executeRequest({ input: { selection: [LONE_LOW] } }),
      executeRequest({ input: { [LONE_HIGH]: 1 } }),
      executeRequest({ confirmationRef: `confirm${LONE_LOW}` }),
      executeRequest({ acknowledgedWarningIds: [`warn_${LONE_HIGH}`] }),
      executeRequest({ input: { selection: [Number.NaN] } }),
    ];
    for (const [index, request] of unrepresentable.entries()) {
      // 深冻结的请求：失败路径上任何改写都会以 TypeError 暴露，而不是被静默吞掉
      let thrown: unknown;
      try {
        builtRequestDigest(deepFreeze(request));
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `用例 ${index}`).toBeInstanceOf(CanonicalizationError);
      expect((thrown as Error).name, `用例 ${index}`).toBe('CanonicalizationError');
    }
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

  it('执行门禁不修改传入的快照、绑定、预检与请求，也不原地冻结重载的记录', () => {
    const current = deepFreeze(snapshot({ validation: validationFor({ issues: [WARNING_NOTE] }) }));
    const binding = deepFreeze(commitBinding());
    const record = reload(recordOf(prepare({ snapshot: current })));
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
    expect(Object.isFrozen(record)).toBe(false);
    expect(Object.isFrozen(record.params)).toBe(false);
  });

  it('投影不修改快照与绑定', () => {
    const current = deepFreeze(snapshot());
    const binding = deepFreeze(explainBinding({ readPaths: ['/order'] }));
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

describe('复审遗留的反例', () => {
  it('非字符串的动作 ID 落到受理门禁原有的 REVISION_CONFLICT 而不是异常', () => {
    expectRejected({ request: executeRequest({ actionId: 42 as unknown as string }) }, 'REVISION_CONFLICT');
    const record = recordOf(prepare(), { actionId: null as unknown as string });
    expectRejected({ record }, 'REVISION_CONFLICT');
  });

  it('非字符串的动作 ID 在意图构造、授权与投影里返回 ACTION_UNAVAILABLE 而不是异常', () => {
    const current = snapshot();
    const unavailable = { ok: false, error: { code: 'ACTION_UNAVAILABLE' as IUIErrorCode, path: '/actionId' } };
    expect(buildDispatchIntent('prepare', current, 7 as unknown as string, {})).toMatchObject(unavailable);
    expect(buildDispatchIntent('execute', current, ['commit'] as unknown as string, {})).toMatchObject(unavailable);
    const registry = createProviderRegistry();
    registry.register(commitBinding(), toolProvider());
    expect(registry.authorize(SCOPE, current, true as unknown as string, {})).toMatchObject(unavailable);
    expect(
      agentProjection(current, commitBinding({ actionId: undefined as unknown as string })),
    ).toMatchObject(unavailable);
  });

  it('预检里不被消费的附加字段不被读取，也不影响准备', () => {
    const validation = validationFor();
    Object.defineProperty(validation, 'extra', {
      enumerable: true,
      get(): unknown {
        throw new Error('不应读取预检里不被消费的字段');
      },
    });
    const result = prepare({ snapshot: snapshot({ validation }) });
    expect(result.ok).toBe(true);
  });
});
