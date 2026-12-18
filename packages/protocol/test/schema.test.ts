/**
 * P01 协议目录与模板快照的行为用例。
 *
 * 覆盖简报第 10 节与第 14 节：内联卡校验、组件树规则、模板登记与来源引用、
 * 限额边界、版本与能力协商、错误码映射、跨语言一致性向量与规范化。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_LIMITS,
  IUI_ERRORS,
  aiWritablePaths,
  canonicalize,
  createSourceRegistry,
  expand,
  fromStudioError,
  issueSourceRef,
  parseStrictJSON,
  resolveSource,
  toStudioError,
  userWritablePaths,
  validateChanges,
  validateConfirmation,
  validateIntent,
  validateIntentText,
  validateSnapshot,
} from '../src/index.js';
import type {
  ActionDescriptor,
  Capabilities,
  Change,
  Component,
  Confirmation,
  DispatchIntent,
  InlineView,
  IUIError,
  IUIErrorCode,
  Receipt,
  Result,
  Scope,
  SurfaceId,
  SurfaceSnapshot,
  TemplateDefinition,
  ToolIntent,
  View,
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

function readVector(name: string): unknown {
  return JSON.parse(readFileSync(resolve(repoRoot, 'conformance/vectors', name), 'utf8'));
}

function readSchema(): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(here, '../schema/iui-v1.json'), 'utf8'));
}

const ALL_COMPONENT_TYPES: Component['type'][] = [
  'Stack',
  'Grid',
  'Group',
  'Tabs',
  'Divider',
  'Text',
  'Badge',
  'Alert',
  'Metric',
  'Table',
  'Chart',
  'Choice',
  'TextInput',
  'NumberInput',
  'DateInput',
  'Form',
  'FileList',
  'FileUpload',
  'Issues',
  'ActionBar',
  'Button',
  'Receipt',
];

const CAPS: Capabilities = {
  protocolMajors: ['1'],
  catalogVersions: ['base/1'],
  components: ALL_COMPONENT_TYPES,
  layouts: ['inline', 'fullscreen'],
  actions: ['analyze', 'commit', 'submit'],
};

const SCOPE: Scope = { tenantId: 'tenant-a', actorId: 'actor-1', sessionId: 'session-1' };

/** 设计第 3.2 节的完整示例卡片。 */
const BASE_SNAPSHOT = {
  protocol: 'iui/1.0',
  catalog: 'base/1',
  surfaceId: 'sf_7n2',
  revision: 1,
  status: 'open',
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
  actions: [
    {
      id: 'analyze',
      kind: 'agent',
      read: ['/period'],
      prepare: 'none',
      executable: true,
      terminal: false,
    },
  ],
} as const;

function snapshotWith(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...structuredClone(BASE_SNAPSHOT), ...overrides };
}

function expectOk<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`期望成功，实际失败：${JSON.stringify(result.error)}`);
  }
  return result.value;
}

function expectErr<T>(result: Result<T>): IUIError {
  if (result.ok) {
    throw new Error('期望失败，实际成功');
  }
  return result.error;
}

function expectCode<T>(result: Result<T>, code: IUIErrorCode): IUIError {
  const error = expectErr(result);
  expect(error.code).toBe(code);
  return error;
}

function inlineView(view: View): InlineView {
  if (view.template !== undefined) {
    throw new Error('期望内联视图');
  }
  return view;
}

/**
 * 类型层面的断言：派发意图与模型工具意图不可混用。
 *
 * 运行时只做无害赋值，真正的约束由 tsc 检查 @ts-expect-error 是否命中真实错误。
 */
function assertIntentTypesAreNotInterchangeable(
  dispatchIntent: DispatchIntent,
  toolIntent: ToolIntent,
): void {
  // @ts-expect-error 派发意图不是模型工具意图，不能当作模型工具意图使用。
  const asToolIntent: ToolIntent = dispatchIntent;
  // @ts-expect-error 模型工具意图不是派发意图，不能当作派发意图使用。
  const asDispatchIntent: DispatchIntent = toolIntent;
  void asToolIntent;
  void asDispatchIntent;
}

/** 宿主派发端口的最小桩，只用于类型层面断言。 */
async function dispatchStub(_id: SurfaceId, _intent: DispatchIntent): Promise<Confirmation | Receipt> {
  return {
    actionId: 'analyze',
    revision: 1,
    summary: '类型断言用桩',
    issues: [],
    warnings: [],
    confirmationRef: null,
    confirmationExpiresAt: null,
  };
}

function readAtPath(data: unknown, path: string): { found: boolean; value: unknown } {
  let current: unknown = data;
  for (const segment of path.slice(1).split('/')) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index];
      continue;
    }
    if (typeof current === 'object' && current !== null && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = (current as Record<string, unknown>)[segment];
      continue;
    }
    return { found: false, value: undefined };
  }
  return { found: true, value: current };
}

function writeAtPath(data: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.slice(1).split('/');
  let current: Record<string, unknown> = data;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] as string;
    const next = current[segment];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      current[segment] = {};
    }
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1] as string] = value;
}

/** 视图里已声明的绑定路径；向量中的快照不含表单字段。 */
function declaredBindingPaths(snapshot: SurfaceSnapshot): string[] {
  const paths: string[] = [];
  for (const component of inlineView(snapshot.view).components) {
    if (typeof component.bind === 'string') {
      paths.push(component.bind);
    }
  }
  return paths;
}

/** 把变更应用到快照数据，产出结果数据与触及路径，供向量逐字比对。 */
function applyChanges(
  snapshot: SurfaceSnapshot,
  initial: Record<string, unknown>,
  changes: Change[],
): { next: string; touched: string[] } {
  if (changes.length === 1 && changes[0]?.op === 'resetAll') {
    return {
      next: canonicalize(initial),
      touched: declaredBindingPaths(snapshot).sort(),
    };
  }
  const next = structuredClone(snapshot.data);
  const touched: string[] = [];
  for (const change of changes) {
    if (change.op === 'reset') {
      const found = readAtPath(initial, change.path);
      writeAtPath(next, change.path, found.found ? found.value : null);
      touched.push(change.path);
      continue;
    }
    if (change.op === 'set') {
      writeAtPath(next, change.path, change.value);
      touched.push(change.path);
    }
  }
  return { next: canonicalize(next), touched: [...new Set(touched)].sort() };
}

describe('内联卡与组件树', () => {
  it('合法内联卡通过校验且结果可读', () => {
    const snapshot = expectOk(validateSnapshot(snapshotWith(), CAPS));
    expect(snapshot.protocol).toBe('iui/1.0');
    expect(snapshot.catalog).toBe('base/1');
    expect(snapshot.surfaceId).toBe('sf_7n2');
    expect(snapshot.revision).toBe(1);
    expect(snapshot.status).toBe('open');
    expect(snapshot.view.root).toBe('main');
    expect(snapshot.data).toEqual({ period: '7d' });
    expect(snapshot.actions).toHaveLength(1);
  });

  it('循环引用被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['a'] },
          { id: 'a', type: 'Stack', children: ['b'] },
          { id: 'b', type: 'Stack', children: ['a'] },
        ],
        actions: [],
      },
    });
    expect(validateSnapshot(raw, CAPS).ok).toBe(false);
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('单父规则：同一节点被两个父节点引用被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['a', 'b'] },
          { id: 'a', type: 'Stack', children: ['c'] },
          { id: 'b', type: 'Stack', children: ['c'] },
          { id: 'c', type: 'Text' },
        ],
        actions: [],
      },
    });
    expect(validateSnapshot(raw, CAPS).ok).toBe(false);
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('不可达节点被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period'] },
          { id: 'period', type: 'Choice', bind: '/period' },
          { id: 'orphan', type: 'Text' },
        ],
        actions: [],
      },
    });
    expect(validateSnapshot(raw, CAPS).ok).toBe(false);
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('重复组件 ID 被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period'] },
          { id: 'period', type: 'Choice', bind: '/period' },
          { id: 'period', type: 'Text' },
        ],
        actions: [],
      },
    });
    expect(validateSnapshot(raw, CAPS).ok).toBe(false);
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('未知根节点被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'missing',
        components: [
          { id: 'main', type: 'Stack', children: ['period'] },
          { id: 'period', type: 'Choice', bind: '/period' },
        ],
        actions: [],
      },
    });
    expect(validateSnapshot(raw, CAPS).ok).toBe(false);
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('绑定路径不在数据中时被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period'] },
          { id: 'period', type: 'Choice', bind: '/missing' },
        ],
        actions: [],
      },
    });
    expect(validateSnapshot(raw, CAPS).ok).toBe(false);
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('原型链路径的绑定被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period'] },
          { id: 'period', type: 'Choice', bind: '/__proto__' },
        ],
        actions: [],
      },
    });
    expect(validateSnapshot(raw, CAPS).ok).toBe(false);
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('未注册的工具动作返回 ACTION_UNAVAILABLE', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['go'] },
          { id: 'go', type: 'Button', actionId: 'export' },
        ],
        actions: [{ id: 'export', kind: 'tool' }],
      },
      actions: [{ id: 'export', kind: 'tool', prepare: 'required', executable: true, terminal: true }],
    });
    expectCode(validateSnapshot(raw, CAPS), 'ACTION_UNAVAILABLE');
  });

  it('未知可选组件被丢弃并记录，承载绑定的未知组件被拒绝', () => {
    const caps: Capabilities = {
      ...CAPS,
      components: ['Stack', 'Text', 'Button', 'Choice'],
    };
    const dropped = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period', 'metric'] },
          { id: 'period', type: 'Choice', bind: '/period' },
          { id: 'metric', type: 'Metric', label: '指标' },
        ],
        actions: [],
      },
    });
    const result = expectOk(validateSnapshot(dropped, caps));
    expect(result.dropped).toEqual(['metric']);
    const ids = inlineView(result.view).components.map((component) => component.id);
    expect(ids).not.toContain('metric');

    const bound = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period', 'chart'] },
          { id: 'period', type: 'Choice', bind: '/period' },
          { id: 'chart', type: 'Chart', bind: '/period' },
        ],
        actions: [],
      },
    });
    expectCode(validateSnapshot(bound, caps), 'INVALID_FIELD');
  });
});

describe('写权限与字段元数据', () => {
  it('非可绑定组件声明写权限被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period', 'go'], writable: 'ai' },
          { id: 'period', type: 'Choice', bind: '/period' },
          { id: 'go', type: 'Button', actionId: 'analyze' },
        ],
        actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
      },
    });
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('写权限取值不在枚举内被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period', 'go'] },
          { id: 'period', type: 'Choice', bind: '/period', writable: 'everyone' },
          { id: 'go', type: 'Button', actionId: 'analyze' },
        ],
        actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
      },
    });
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('表单字段元数据合法时通过，路径重复或越出绑定子树时被拒绝', () => {
    const formView = (fieldMeta: { path: string; label: string; writable: string }[]) => ({
      modes: ['inline'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['form', 'go'] },
        { id: 'form', type: 'Form', bind: '/form', fieldMeta },
        { id: 'go', type: 'Button', actionId: 'analyze' },
      ],
      actions: [{ id: 'analyze', kind: 'agent' }],
    });
    const data = { form: { amount: '10.00' } };

    const ok = expectOk(
      validateSnapshot(
        snapshotWith({
          view: formView([{ path: '/form/amount', label: '金额', writable: 'both' }]),
          data,
        }),
        CAPS,
      ),
    );
    expect(ok.view).toBeDefined();

    expectCode(
      validateSnapshot(
        snapshotWith({
          view: formView([
            { path: '/form/amount', label: '金额', writable: 'both' },
            { path: '/form/amount', label: '金额', writable: 'user' },
          ]),
          data,
        }),
        CAPS,
      ),
      'INVALID_FIELD',
    );

    expectCode(
      validateSnapshot(
        snapshotWith({
          view: formView([{ path: '/other/amount', label: '金额', writable: 'both' }]),
          data,
        }),
        CAPS,
      ),
      'INVALID_FIELD',
    );
  });

  it('展开把来源的写权限带进视图，并给出可写路径', () => {
    const registry = createSourceRegistry();
    const definition: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['amount', 'form', 'commit'] },
        { id: 'amount', type: 'Choice', bind: '/amount' },
        { id: 'form', type: 'Form', bind: '/form' },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [
        {
          id: 'commit',
          kind: 'tool',
          write: ['/amount'],
          prepare: 'required',
          executable: true,
          terminal: true,
        },
      ],
      schema: { type: 'object', properties: { amount: { type: 'string' } } },
      uiSchema: {},
    };
    expect(registry.register(definition).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: definition.schema,
        uiSchema: {},
        initial: { amount: '10.00', form: { tax: '1.00' } },
        fieldMeta: [
          { path: '/amount', label: '金额', writable: 'user' },
          { path: '/form/tax', label: '税额', writable: 'ai' },
        ],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: definition.actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const expanded = expand(source);
    const view = inlineView(expanded.view);
    const amount = view.components.find((component) => component.id === 'amount');
    const form = view.components.find((component) => component.id === 'form');
    expect(amount?.writable).toBe('user');
    expect(form?.fieldMeta).toEqual([{ path: '/form/tax', label: '税额', writable: 'ai' }]);
    expect(aiWritablePaths(view)).toEqual(['/form/tax']);
    expect(userWritablePaths(view)).toEqual(['/amount']);
  });
});

describe('版本与能力协商', () => {
  it('主版本未知返回 UNSUPPORTED_VERSION 且安全摘要只含标题与摘要', () => {
    const raw = snapshotWith({ protocol: 'iui/2.0' });
    const error = expectCode(validateSnapshot(raw, CAPS), 'UNSUPPORTED_VERSION');
    expect(error.safeSummary).toBeDefined();
    expect(Object.keys(error.safeSummary ?? {}).sort()).toEqual(['summary', 'title']);
    expect(error.safeSummary?.title).toBe('选择对比范围');
    expect(error.safeSummary?.summary).toBe('选择时间范围后继续分析。');
  });

  it('缺失协议字段同样返回 UNSUPPORTED_VERSION', () => {
    const raw = snapshotWith();
    delete (raw as Record<string, unknown>).protocol;
    expectCode(validateSnapshot(raw, CAPS), 'UNSUPPORTED_VERSION');
  });

  it('目录不受支持返回 UNSUPPORTED_VERSION', () => {
    const raw = snapshotWith({ catalog: 'base/2' });
    expectCode(validateSnapshot(raw, CAPS), 'UNSUPPORTED_VERSION');
  });

  it('不支持的视图被剔除，全部不支持时返回 UNSUPPORTED_VERSION', () => {
    const raw = snapshotWith({
      view: {
        modes: ['fullscreen'],
        root: 'main',
        components: [{ id: 'main', type: 'Stack', children: [] }],
        actions: [],
      },
    });
    const caps: Capabilities = { ...CAPS, layouts: ['inline'] };
    expectCode(validateSnapshot(raw, caps), 'UNSUPPORTED_VERSION');
  });

  it('模型不能在动作里声明宿主属性', () => {
    const intent = {
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['go'] },
          { id: 'go', type: 'Button', actionId: 'analyze' },
        ],
        actions: [{ id: 'analyze', kind: 'agent', prepare: 'none' }],
      },
      data: {},
    };
    expectCode(validateIntent(intent, CAPS), 'INVALID_FIELD');
  });

  it('内联模式与模板模式互斥', () => {
    const inline = {
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: {
        modes: ['inline'],
        root: 'main',
        components: [{ id: 'main', type: 'Stack', children: [] }],
        actions: [],
      },
      data: {},
      sourceRef: 'src_a9f',
    };
    expectCode(validateIntent(inline, CAPS), 'INVALID_FIELD');

    const template = {
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: { modes: ['inline', 'fullscreen'], template: 'review@3' },
      sourceRef: 'src_a9f',
    };
    expect(expectOk(validateIntent(template, CAPS)).kind).toBe('present');

    expectCode(validateIntent({ ...template, data: {} }, CAPS), 'INVALID_FIELD');
    expectCode(
      validateIntent({ ...template, view: { modes: ['inline'], template: 'review@3', components: [] } }, CAPS),
      'INVALID_FIELD',
    );

    const withoutRef = { ...template };
    delete (withoutRef as Record<string, unknown>).sourceRef;
    expectCode(validateIntent(withoutRef, CAPS), 'INVALID_FIELD');
  });

  it('合法的内联、更新与关闭意图通过', () => {
    const present = {
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period'] },
          { id: 'period', type: 'Choice', bind: '/period' },
        ],
        actions: [],
      },
      data: { period: '7d' },
    };
    expect(expectOk(validateIntent(present, CAPS)).kind).toBe('present');

    const update = {
      kind: 'update',
      surfaceId: 'sf_7n2',
      baseRevision: 1,
      changes: [{ op: 'set', path: '/period', value: '30d' }],
    };
    expect(expectOk(validateIntent(update, CAPS)).kind).toBe('update');

    const close = { kind: 'close', surfaceId: 'sf_7n2', baseRevision: 2, reason: '已完成' };
    expect(expectOk(validateIntent(close, CAPS)).kind).toBe('close');
  });

  it('派发意图与模型工具意图在类型上不可混用', async () => {
    const dispatchIntent: DispatchIntent = {
      phase: 'prepare',
      actionId: 'analyze',
      baseRevision: 1,
    };
    const toolIntent: ToolIntent = {
      kind: 'close',
      surfaceId: 'sf_7n2',
      baseRevision: 1,
      reason: '已完成',
    };
    expect(dispatchIntent.phase).toBe('prepare');
    expect(toolIntent.kind).toBe('close');
    assertIntentTypesAreNotInterchangeable(dispatchIntent, toolIntent);
    // @ts-expect-error 模型工具意图不能传给宿主派发端口。
    const receipt = await dispatchStub('sf_7n2', toolIntent);
    expect(receipt).toBeDefined();
  });
});

describe('模板登记与来源引用', () => {
  const definition = (): TemplateDefinition => ({
    id: 'review',
    version: 3,
    components: [
      { id: 'root', type: 'Stack', children: ['form', 'commit'] },
      { id: 'form', type: 'Form', schema: { type: 'object', properties: { amount: { type: 'string' } } } },
      { id: 'commit', type: 'Button', actionId: 'commit' },
    ],
    actions: [
      {
        id: 'commit',
        kind: 'tool',
        write: ['/amount'],
        prepare: 'required',
        executable: true,
        terminal: true,
      },
    ],
    schema: { type: 'object', properties: { amount: { type: 'string' } } },
    uiSchema: {},
  });

  it('同一 id@version 重复登记返回 DUPLICATE_CONFLICT', () => {
    const registry = createSourceRegistry();
    expect(registry.register(definition()).ok).toBe(true);
    expectCode(registry.register(definition()), 'DUPLICATE_CONFLICT');
    expect(registry.size()).toBe(1);
  });

  it('同一 id 的不同版本允许登记', () => {
    const registry = createSourceRegistry();
    expect(registry.register(definition()).ok).toBe(true);
    expect(registry.register({ ...definition(), version: 4 }).ok).toBe(true);
    expect(registry.size()).toBe(2);
  });

  it('登记时拒绝超出受限子集的 Schema', () => {
    const registry = createSourceRegistry();
    const bad: TemplateDefinition = {
      ...definition(),
      schema: { type: 'object', properties: { amount: { $ref: '#/definitions/x' } } },
    };
    expectCode(registry.register(bad), 'INVALID_FIELD');
  });

  it('引用满 15 分钟即过期，14 分 59 秒仍可解析', () => {
    const registry = createSourceRegistry();
    expect(registry.register(definition()).ok).toBe(true);
    const issuedAt = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: definition().schema,
        uiSchema: {},
        initial: { amount: '10.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'both' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool', write: ['/amount'] }],
        actionDescriptors: definition().actions,
        now: issuedAt,
      }),
    );
    expect(issued.ref.startsWith('src_')).toBe(true);
    expect(issued.expiresAt).toBe('2026-12-18T08:15:00.000Z');

    const stillValid = resolveSource(
      registry,
      { scope: SCOPE, now: new Date(issuedAt.getTime() + 14 * 60 * 1000 + 59 * 1000) },
      issued.ref,
    );
    expect(stillValid.ok).toBe(true);

    for (const now of [
      new Date(issuedAt.getTime() + 15 * 60 * 1000),
      new Date(issuedAt.getTime() + 15 * 60 * 1000 + 1),
    ]) {
      const error = expectCode(
        resolveSource(registry, { scope: SCOPE, now }, issued.ref),
        'SOURCE_UNAVAILABLE',
      );
      expect(error.detail).toBe('expired');
    }
  });

  it('错租户、错主体与错会话都返回 scope_mismatch 且不带任何字段数据', () => {
    const registry = createSourceRegistry();
    expect(registry.register(definition()).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: definition().schema,
        uiSchema: {},
        initial: { amount: '10.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'both' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool', write: ['/amount'] }],
        actionDescriptors: definition().actions,
        now,
      }),
    );

    const wrongScopes: Scope[] = [
      { ...SCOPE, tenantId: 'tenant-b' },
      { ...SCOPE, actorId: 'actor-2' },
      { ...SCOPE, sessionId: 'session-2' },
    ];
    for (const scope of wrongScopes) {
      const result = resolveSource(registry, { scope, now }, issued.ref);
      const error = expectCode(result, 'SOURCE_UNAVAILABLE');
      expect(error.detail).toBe('scope_mismatch');
      expect('value' in result).toBe(false);
      expect(JSON.stringify(error)).not.toContain('10.00');
    }
  });

  it('未知引用返回 not_found', () => {
    const registry = createSourceRegistry();
    const error = expectCode(
      resolveSource(registry, { scope: SCOPE, now: new Date() }, 'src_missing'),
      'SOURCE_UNAVAILABLE',
    );
    expect(error.detail).toBe('not_found');
  });

  it('动作清单 ID 集合不一致返回 INVALID_FIELD', () => {
    const registry = createSourceRegistry();
    expect(registry.register(definition()).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const error = expectCode(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: definition().schema,
        uiSchema: {},
        initial: { amount: '10.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'both' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool', write: ['/amount'] }],
        actionDescriptors: [
          { id: 'other', kind: 'tool', prepare: 'none', executable: true, terminal: false },
        ],
        now,
      }),
      'INVALID_FIELD',
    );
    expect(error.path).toBeDefined();
  });

  it('123 字段的来源展开后字段数为 123', () => {
    const registry = createSourceRegistry();
    const properties: Record<string, unknown> = {};
    const fieldMeta: { path: string; label: string; writable: 'both' }[] = [];
    for (let index = 0; index < 123; index += 1) {
      properties[`f${index}`] = { type: 'string', title: `字段 ${index}` };
      fieldMeta.push({ path: `/f${index}`, label: `字段 ${index}`, writable: 'both' });
    }
    const definition: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['form', 'commit'] },
        { id: 'form', type: 'Form', schema: { type: 'object', properties } },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [
        { id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true },
      ],
      schema: { type: 'object', properties },
      uiSchema: {},
    };
    expect(registry.register(definition).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: definition.schema,
        uiSchema: {},
        initial: {},
        fieldMeta,
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: definition.actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    expect(expand(source).fields).toHaveLength(123);
  });
});

describe('限额边界', () => {
  function stackSnapshot(count: number): Record<string, unknown> {
    const children: string[] = [];
    const components: Component[] = [{ id: 'root', type: 'Stack', children }];
    for (let index = 1; index < count; index += 1) {
      children.push(`c${index}`);
      components.push({ id: `c${index}`, type: 'Text' });
    }
    return snapshotWith({
      view: { modes: ['inline'], root: 'root', components, actions: [] },
    });
  }

  it('节点数 512 通过、513 被拒绝', () => {
    expect(validateSnapshot(stackSnapshot(512), CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(stackSnapshot(513), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('nodes');
  });

  it('组件树深度 12 通过、13 被拒绝', () => {
    function chain(depth: number): Record<string, unknown> {
      const components: Component[] = [];
      for (let index = 1; index <= depth; index += 1) {
        components.push({
          id: `c${index}`,
          type: 'Stack',
          ...(index < depth ? { children: [`c${index + 1}`] } : {}),
        });
      }
      return snapshotWith({
        view: { modes: ['inline'], root: 'c1', components, actions: [] },
      });
    }
    expect(validateSnapshot(chain(12), CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(chain(13), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('depth');
  });

  it('表单字段数 500 通过、501 被拒绝', () => {
    function form(fields: number): Record<string, unknown> {
      const properties: Record<string, unknown> = {};
      for (let index = 0; index < fields; index += 1) {
        properties[`f${index}`] = { type: 'string' };
      }
      return snapshotWith({
        view: {
          modes: ['inline'],
          root: 'form',
          components: [{ id: 'form', type: 'Form', schema: { type: 'object', properties } }],
          actions: [],
        },
        data: {},
      });
    }
    expect(validateSnapshot(form(500), CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(form(501), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('fields');
  });

  it('动作数 32 通过、33 被拒绝', () => {
    function actions(count: number): Record<string, unknown> {
      const components: Component[] = [{ id: 'root', type: 'Stack', children: [] }];
      const requests: { id: string; kind: 'local' }[] = [];
      const descriptors: ActionDescriptor[] = [];
      for (let index = 0; index < count; index += 1) {
        components[0]?.children?.push(`b${index}`);
        components.push({ id: `b${index}`, type: 'Button', actionId: `a${index}` });
        requests.push({ id: `a${index}`, kind: 'local' });
        descriptors.push({
          id: `a${index}`,
          kind: 'local',
          prepare: 'none',
          executable: true,
          terminal: false,
        });
      }
      return snapshotWith({
        view: { modes: ['inline'], root: 'root', components, actions: requests },
        actions: descriptors,
      });
    }
    expect(validateSnapshot(actions(32), CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(actions(33), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('actions');
  });

  it('表格每页行数 100 通过、101 被拒绝', () => {
    function table(pageSize: number): Record<string, unknown> {
      return snapshotWith({
        view: {
          modes: ['inline'],
          root: 'table',
          components: [{ id: 'table', type: 'Table', bind: '/rows', pageSize }],
          actions: [],
        },
        data: { rows: [] },
      });
    }
    expect(validateSnapshot(table(100), CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(table(101), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('rowsPerPage');
  });

  it('内联描述字节数 65536 通过、65537 被拒绝', () => {
    function intentText(target: number): string {
      const intent: Record<string, unknown> = {
        kind: 'present',
        title: '标题',
        summary: '摘要',
        view: {
          modes: ['inline'],
          root: 'main',
          components: [{ id: 'main', type: 'Stack', children: [] }],
          actions: [],
        },
        data: { pad: '' },
      };
      const base = Buffer.byteLength(JSON.stringify(intent), 'utf8');
      const padding = target - base;
      const data = intent.data as Record<string, unknown>;
      data.pad = 'x'.repeat(Math.max(0, padding));
      return JSON.stringify(intent);
    }
    expect(validateIntentText(intentText(65536), CAPS).ok).toBe(true);
    const error = expectCode(validateIntentText(intentText(65537), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('inlineBytes');
  });

  it('展开快照字节数 2097152 通过、2097153 被拒绝', () => {
    function snapshotBytes(target: number): Record<string, unknown> {
      const raw = snapshotWith({ data: { period: '7d', pad: '' } });
      const base = Buffer.byteLength(canonicalize(raw), 'utf8');
      const padding = target - base;
      const data = raw.data as Record<string, unknown>;
      data.pad = 'x'.repeat(Math.max(0, padding));
      return raw;
    }
    expect(validateSnapshot(snapshotBytes(2097152), CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(snapshotBytes(2097153), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('expandedBytes');
  });
});

describe('错误码与 Studio 映射', () => {
  const STUDIO_TABLE: { studioCode: string; http: number; logical: IUIErrorCode }[] = [
    { studioCode: 'missing_idempotency_key', http: 500, logical: 'INVALID_FIELD' },
    { studioCode: 'idempotency_mismatch', http: 500, logical: 'INVALID_FIELD' },
    { studioCode: 'conversation_not_found', http: 500, logical: 'ACCESS_DENIED' },
    { studioCode: 'surface_not_found', http: 500, logical: 'ACCESS_DENIED' },
    { studioCode: 'conversation_archived', http: 500, logical: 'SURFACE_EXPIRED' },
    { studioCode: 'surface_closed', http: 500, logical: 'SURFACE_EXPIRED' },
    { studioCode: 'surface_expired', http: 500, logical: 'SURFACE_EXPIRED' },
    { studioCode: 'revision_conflict', http: 500, logical: 'REVISION_CONFLICT' },
    { studioCode: 'idempotency_conflict', http: 500, logical: 'DUPLICATE_CONFLICT' },
    { studioCode: 'confirmation_stale', http: 500, logical: 'CONFIRMATION_STALE' },
    { studioCode: 'validation_blocked', http: 500, logical: 'VALIDATION_BLOCKED' },
    { studioCode: 'invalid_field', http: 500, logical: 'INVALID_FIELD' },
    { studioCode: 'limit_exceeded', http: 500, logical: 'LIMIT_EXCEEDED' },
    { studioCode: 'unsupported_version', http: 500, logical: 'UNSUPPORTED_VERSION' },
    { studioCode: 'action_unavailable', http: 500, logical: 'ACTION_UNAVAILABLE' },
    { studioCode: 'outcome_unknown', http: 500, logical: 'OUTCOME_UNKNOWN' },
    { studioCode: 'ui_unavailable', http: 500, logical: 'HOST_UNAVAILABLE' },
  ];

  it('Studio 错误码逐行映射到逻辑码', () => {
    for (const row of STUDIO_TABLE) {
      expect(fromStudioError(row.http, row.studioCode)).toBe(row.logical);
    }
    expect(fromStudioError(403, 'access_denied')).toBe('ACCESS_DENIED');
    expect(fromStudioError(500, 'something_else', 'internal', true)).toBe('HOST_UNAVAILABLE');
    expect(fromStudioError(500, 'something_else')).toBe('HOST_UNAVAILABLE');
  });

  it('逻辑码逆向映射回 Studio 错误码', () => {
    for (const row of STUDIO_TABLE) {
      const mapped = toStudioError(row.logical);
      expect(fromStudioError(mapped.status, mapped.code)).toBe(row.logical);
      expect(mapped.status).toBe(row.logical === 'ACCESS_DENIED' ? 403 : 500);
      expect(mapped.failureKind.length).toBeGreaterThan(0);
    }
    expect(toStudioError('ACCESS_DENIED')).toEqual({
      status: 403,
      code: 'access_denied',
      failureKind: 'permission',
    });
    expect(toStudioError('SURFACE_EXPIRED').status).toBe(500);
    expect(toStudioError('SURFACE_EXPIRED').code).toBe('surface_expired');
  });

  it('错误向量与错误码表逐条一致', () => {
    const vector = readVector('errors.json') as {
      codes: Record<string, { retryable: boolean; terminal: boolean; description: string }>;
    };
    expect(Object.keys(vector.codes).sort()).toEqual(Object.keys(IUI_ERRORS).sort());
    for (const [code, entry] of Object.entries(IUI_ERRORS)) {
      const expected = vector.codes[code];
      expect(expected).toBeDefined();
      expect(expected?.retryable).toBe(entry.retryable);
      expect(expected?.terminal).toBe(entry.terminal);
      expect(expected?.description).toBe(entry.description);
    }
  });
});

describe('跨语言一致性向量', () => {
  it('规范化向量全部通过', () => {
    const vector = readVector('canonical-json.json') as {
      cases: { name: string; input: string; canonical?: string; rejects?: boolean }[];
    };
    expect(vector.cases.length).toBeGreaterThan(0);
    for (const testCase of vector.cases) {
      const parsed = parseStrictJSON(testCase.input);
      if (testCase.rejects) {
        expect(parsed.ok, testCase.name).toBe(false);
        continue;
      }
      expect(parsed.ok, testCase.name).toBe(true);
      if (!parsed.ok) continue;
      expect(canonicalize(parsed.value), testCase.name).toBe(testCase.canonical);
    }
  });

  it('变更向量全部通过且结果数据与触及路径自洽', () => {
    const vector = readVector('mutations.json') as {
      cases: {
        name: string;
        snapshot: string;
        initial?: string;
        changes: string;
        expected:
          | { ok: true; next: string; touched: string[] }
          | { ok: false; code: IUIErrorCode; path?: string };
      }[];
    };
    expect(vector.cases.length).toBeGreaterThan(0);
    for (const testCase of vector.cases) {
      const snapshotRaw = expectOk(parseStrictJSON(testCase.snapshot));
      const snapshot = expectOk(validateSnapshot(snapshotRaw, CAPS));
      const changesRaw = expectOk(parseStrictJSON(testCase.changes));
      const result = validateChanges(changesRaw, snapshot);
      if (!testCase.expected.ok) {
        const error = expectErr(result);
        expect(error.code, testCase.name).toBe(testCase.expected.code);
        if (testCase.expected.path !== undefined) {
          expect(error.path, testCase.name).toBe(testCase.expected.path);
        }
        continue;
      }
      expect(result.ok, testCase.name).toBe(true);
      if (!result.ok) continue;
      const initial =
        testCase.initial === undefined
          ? snapshot.data
          : (expectOk(parseStrictJSON(testCase.initial)) as Record<string, unknown>);
      const applied = applyChanges(snapshot, initial, result.value);
      expect(applied.next, testCase.name).toBe(testCase.expected.next);
      expect(applied.touched, testCase.name).toEqual(testCase.expected.touched);
    }
  });

  it('受限 Schema 的限额常量与默认限额一致', () => {
    const schema = readSchema();
    const constants = (
      schema as {
        $defs: { limitConstants: { properties: Record<string, { maximum: number }> } };
      }
    ).$defs.limitConstants.properties;
    expect(constants.nodes?.maximum).toBe(DEFAULT_LIMITS.nodes);
    expect(constants.fields?.maximum).toBe(DEFAULT_LIMITS.fields);
    expect(constants.depth?.maximum).toBe(DEFAULT_LIMITS.depth);
    expect(constants.actions?.maximum).toBe(DEFAULT_LIMITS.actions);
    expect(constants.rowsPerPage?.maximum).toBe(DEFAULT_LIMITS.rowsPerPage);
    expect(constants.inlineBytes?.maximum).toBe(DEFAULT_LIMITS.inlineBytes);
    expect(constants.expandedBytes?.maximum).toBe(DEFAULT_LIMITS.expandedBytes);
  });

  it('通过校验的意图满足受限 Schema 的必填结构', () => {
    const schema = readSchema() as {
      $defs: {
        intent: {
          properties: Record<string, { required?: boolean; type?: string; enum?: string[] }>;
          required: string[];
        };
      };
    };
    const intentSchema = schema.$defs.intent;
    const samples: Record<string, unknown>[] = [
      {
        kind: 'present',
        title: '标题',
        summary: '摘要',
        view: {
          modes: ['inline'],
          root: 'main',
          components: [{ id: 'main', type: 'Stack', children: [] }],
          actions: [],
        },
        data: {},
      },
      {
        kind: 'update',
        surfaceId: 'sf_7n2',
        baseRevision: 1,
        changes: [{ op: 'set', path: '/period', value: '30d' }],
      },
      { kind: 'close', surfaceId: 'sf_7n2', baseRevision: 1, reason: '已完成' },
    ];
    for (const sample of samples) {
      expect(validateIntent(sample, CAPS).ok).toBe(true);
      for (const key of intentSchema.required) {
        expect(sample[key], key).toBeDefined();
      }
      expect(intentSchema.properties.kind?.enum).toContain(sample.kind);
    }
  });
});

describe('规范化与严格解析', () => {
  it('键按 UTF-16 码元排序', () => {
    const text = '{"b":1,"\uD83D\uDE00":2,"a":3,"\uE000":4}';
    const parsed = expectOk(parseStrictJSON(text));
    expect(canonicalize(parsed)).toBe('{"a":3,"b":1,"\uD83D\uDE00":2,"\uE000":4}');
  });

  it('负零输出为零', () => {
    const parsed = expectOk(parseStrictJSON('{"a":-0,"b":0}'));
    expect(canonicalize(parsed)).toBe('{"a":0,"b":0}');
  });

  it('重复键被拒绝', () => {
    const result = parseStrictJSON('{"a":1,"a":2}');
    expect(result.ok).toBe(false);
    expect(expectErr(result).code).toBe('MALFORMED_FRAME');
  });

  it('尾随内容与非 JSON 被拒绝', () => {
    expect(parseStrictJSON('{"a":1} {}').ok).toBe(false);
    expect(parseStrictJSON('{"a":1').ok).toBe(false);
    expect(parseStrictJSON('NaN').ok).toBe(false);
  });
});

describe('受保护字段、来源信息与确认引用', () => {
  it('受保护字段必须是已声明的受限指针且不重复', () => {
    const ok = expectOk(validateSnapshot(snapshotWith({ protected: ['/period'] }), CAPS));
    expect(ok.protected).toEqual(['/period']);

    expectCode(validateSnapshot(snapshotWith({ protected: ['/missing'] }), CAPS), 'INVALID_FIELD');
    expectCode(
      validateSnapshot(snapshotWith({ protected: ['/period', '/period'] }), CAPS),
      'INVALID_FIELD',
    );
    expectCode(validateSnapshot(snapshotWith({ protected: ['__proto__'] }), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(snapshotWith({ protected: 'period' }), CAPS), 'INVALID_FIELD');
  });

  it('来源信息必须是普通对象且字段为非空短字符串', () => {
    const ok = expectOk(
      validateSnapshot(
        snapshotWith({ origin: { templateFingerprint: 'abc', sourceVersion: 'v1' } }),
        CAPS,
      ),
    );
    expect(ok.origin?.templateFingerprint).toBe('abc');

    expectCode(
      validateSnapshot(snapshotWith({ origin: { sourceVersion: '' } }), CAPS),
      'INVALID_FIELD',
    );
    expectCode(
      validateSnapshot(snapshotWith({ origin: { sourceVersion: 3 } }), CAPS),
      'INVALID_FIELD',
    );
    expectCode(
      validateSnapshot(snapshotWith({ origin: { sourceVersion: 'v'.repeat(129) } }), CAPS),
      'INVALID_FIELD',
    );
  });

  it('确认引用可以为 null，非字符串且非 null 时非法', () => {
    const ok = expectOk(
      validateConfirmation({
        actionId: 'analyze',
        revision: 1,
        summary: '提交确认',
        issues: [],
        warnings: [],
        confirmationRef: null,
        confirmationExpiresAt: null,
      }),
    );
    expect(ok.confirmationRef).toBeNull();

    expectCode(
      validateConfirmation({
        actionId: 'analyze',
        revision: 1,
        summary: '提交确认',
        issues: [],
        warnings: [],
        confirmationRef: 42,
        confirmationExpiresAt: null,
      }),
      'INVALID_FIELD',
    );
  });
});
