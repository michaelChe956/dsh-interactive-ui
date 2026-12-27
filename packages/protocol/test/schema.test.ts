/**
 * P01 协议目录与模板快照的行为用例。
 *
 * 覆盖简报第 10 节与第 14 节，以及送审意见 I01–I14、M02–M04：
 * 展开可组装快照、表单规则与权限落到实际字段、降级后根可达、严格解析的键语义、
 * 受限 Schema 检查、动作描述符约束、来源不可变与同一份指纹、硬限额优先、
 * 变更的类型与稳定键、发布 Schema 约束实例、公共导出、包入口同构、
 * 变更向量夹具契约、Studio 映射只认 HTTP 500 自有码。
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';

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
  sha256Hex,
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
  ActionId,
  Capabilities,
  Change,
  Component,
  Confirmation,
  DispatchIntent,
  ExpandedSource,
  FieldMeta,
  InlineView,
  IUIError,
  IUIErrorCode,
  IssueSourceInput,
  Receipt,
  Result,
  Scope,
  SourceRegistry,
  SurfaceId,
  SurfaceSnapshot,
  TemplateDefinition,
  ToolIntent,
  ValidationState,
  View,
  Writable,
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const srcDir = resolve(here, '../src');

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
  actions: ['analyze', 'commit', 'preview'],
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
  let current: Record<string, unknown> | unknown[] = data;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] as string;
    const next = Array.isArray(current) ? current[Number(segment)] : current[segment];
    if (typeof next !== 'object' || next === null) {
      const replacement: Record<string, unknown> = {};
      if (Array.isArray(current)) {
        current[Number(segment)] = replacement;
      } else {
        current[segment] = replacement;
      }
      current = replacement;
      continue;
    }
    current = next as Record<string, unknown> | unknown[];
  }
  const last = segments[segments.length - 1] as string;
  if (Array.isArray(current)) {
    current[Number(last)] = value;
  } else {
    current[last] = value;
  }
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

/** 公共导出必须能从包根入口拿到（I11）。 */
function assertPublicExports(): void {
  const actionId: ActionId = 'analyze';
  const validation: ValidationState = {
    dataRevision: 1,
    templateFingerprint: 'abc',
    sourceVersion: 'v1',
    ruleVersion: 'r1',
    issues: [],
  };
  expect(actionId).toBe('analyze');
  expect(validation.ruleVersion).toBe('r1');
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

  it('showIn 必须是 inline/fullscreen 的非空数组', () => {
    const withShowIn = (showIn: unknown) =>
      snapshotWith({
        view: {
          modes: ['inline', 'fullscreen'],
          root: 'main',
          components: [
            { id: 'main', type: 'Stack', children: ['a', 'b'] },
            { id: 'a', type: 'Text', text: '仅内嵌', showIn },
            { id: 'b', type: 'Text', text: '两者都显示' },
          ],
          actions: [],
        },
        actions: [],
      });
    expect(validateSnapshot(withShowIn(['inline']), CAPS).ok).toBe(true);
    expectCode(validateSnapshot(withShowIn([]), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withShowIn(['bogus']), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withShowIn('inline'), CAPS), 'INVALID_FIELD');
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

  it('模型入口的循环引用命中循环分支而不是单父分支', () => {
    const intent = {
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: {
        modes: ['inline'],
        root: 'a',
        components: [
          { id: 'a', type: 'Stack', children: ['b'] },
          { id: 'b', type: 'Stack', children: ['a'] },
        ],
        actions: [],
      },
      data: {},
    };
    const error = expectCode(validateIntent(intent, CAPS), 'INVALID_FIELD');
    expect(error.path).toBe('/view/components/a');
    expect(error.message).toContain('循环');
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
      origin: { actionSource: 'template' },
    });
    // 标明模板来源后仍被拒：拒绝来自宿主没有声明这项能力。
    expectCode(validateSnapshot(raw, CAPS), 'ACTION_UNAVAILABLE');
  });
});

describe('未知组件降级', () => {
  const caps: Capabilities = {
    ...CAPS,
    components: ['Stack', 'Text', 'Button', 'Choice'],
  };

  it('未知叶子节点被丢弃并记录', () => {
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
      actions: [],
    });
    const result = expectOk(validateSnapshot(dropped, caps));
    expect(result.dropped).toEqual(['metric']);
    const ids = inlineView(result.view).components.map((component) => component.id);
    expect(ids).not.toContain('metric');
  });

  it('未知根节点被拒绝，不会交付没有根的视图', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'metric',
        components: [
          { id: 'metric', type: 'Metric', label: '指标' },
          { id: 'period', type: 'Choice', bind: '/period' },
        ],
        actions: [],
      },
      actions: [],
    });
    const error = expectCode(validateSnapshot(raw, caps), 'INVALID_FIELD');
    expect(error.path).toBe('/view/components/metric/type');
  });

  it('承载绑定的未知组件被拒绝', () => {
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
      actions: [],
    });
    expectCode(validateSnapshot(bound, caps), 'INVALID_FIELD');
  });

  it('含子项的未知容器被拒绝，不会静默隐藏子树', () => {
    const container = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period', 'panel'] },
          { id: 'period', type: 'Choice', bind: '/period' },
          { id: 'panel', type: 'Chart', children: ['inner'] },
          { id: 'inner', type: 'Text' },
        ],
        actions: [],
      },
      actions: [],
    });
    const error = expectCode(validateSnapshot(container, caps), 'INVALID_FIELD');
    expect(error.path).toBe('/view/components/panel/type');
  });
});

describe('表单规则、受限 Schema 与字段权限', () => {
  it('表单内嵌的 Schema 超出受限子集时被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          {
            id: 'form',
            type: 'Form',
            schema: { type: 'object', properties: { amount: { $ref: '#/definitions/amount' } } },
          },
        ],
        actions: [],
      },
      data: {},
      actions: [],
    });
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('表单内嵌的 UI Schema 超出白名单时被拒绝', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          {
            id: 'form',
            type: 'Form',
            uiSchema: { 'ui:amount': { type: 'Control', rule: { visibleIf: 'x' } } },
          },
        ],
        actions: [],
      },
      data: {},
      actions: [],
    });
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('Schema 的正则只允许简单字符类', () => {
    const withBadPattern = (pattern: string): Record<string, unknown> =>
      snapshotWith({
        view: {
          modes: ['inline'],
          root: 'main',
          components: [
            { id: 'main', type: 'Stack', children: ['form'] },
            {
              id: 'form',
              type: 'Form',
              schema: { type: 'object', properties: { code: { type: 'string', pattern } } },
            },
          ],
          actions: [],
        },
        data: {},
        actions: [],
      });
    expectCode(validateSnapshot(withBadPattern('(a+)+'), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withBadPattern('(a|b)*'), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withBadPattern('(?=x)'), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withBadPattern('(a)\\1'), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withBadPattern('a{1,1001}'), CAPS), 'INVALID_FIELD');
    expect(validateSnapshot(withBadPattern('^[A-Z]{2}\\d{3}$'), CAPS).ok).toBe(true);
  });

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
    const descriptorActions = [
      { id: 'analyze', kind: 'agent', prepare: 'none', executable: true, terminal: false },
    ];

    expect(
      validateSnapshot(
        snapshotWith({
            view: formView([{ path: '/form/amount', label: '金额', writable: 'both' }]),
            data,
            actions: descriptorActions,
          }),
        CAPS,
      ).ok,
    ).toBe(true);

    expectCode(
      validateSnapshot(
        snapshotWith({
            view: formView([
              { path: '/form/amount', label: '金额', writable: 'both' },
              { path: '/form/amount', label: '金额', writable: 'user' },
            ]),
            data,
            actions: descriptorActions,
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
          actions: descriptorActions,
        }),
        CAPS,
      ),
      'INVALID_FIELD',
    );
  });

  it('模板展开把表单规则与按行展开的写权限落到实际字段', () => {
    const registry = createSourceRegistry();
    const definition: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['form', 'commit'] },
        { id: 'form', type: 'Form', bind: '/items' },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [
        {
          id: 'commit',
          kind: 'tool',
          write: ['/items/0/amount'],
          prepare: 'required',
          executable: true,
          terminal: true,
        },
      ],
      schema: {
        type: 'array',
        items: { type: 'object', properties: { amount: { type: 'string' } } },
      },
      uiSchema: { 'ui:amount': { type: 'Control', scope: '#/amount' } },
    };
    expect(registry.register(definition).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: definition.schema,
        uiSchema: definition.uiSchema,
        initial: { items: [{ amount: '1.00' }, { amount: '2.00' }] },
        fieldMeta: [{ path: '/items/amount', label: '金额', writable: 'ai' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool', write: ['/items/0/amount'] }],
        actionDescriptors: definition.actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const expanded = expand(source);
    const view = inlineView(expanded.view);
    const form = view.components.find((component) => component.id === 'form');
    expect(form?.schema).toEqual(definition.schema);
    expect(form?.uiSchema).toEqual(definition.uiSchema);
    expect(form?.fieldMeta).toEqual([
      { path: '/items/0/amount', label: '金额', writable: 'ai' },
      { path: '/items/1/amount', label: '金额', writable: 'ai' },
    ]);
    expect(aiWritablePaths(view)).toEqual(['/items/0/amount', '/items/1/amount']);
    expect(userWritablePaths(view)).toEqual([]);
  });

  it('空数组表单没有字段行，同一绑定出现在输入与表单时权限一致', () => {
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
        { id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true },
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
        initial: { amount: '1.00', form: {} },
        fieldMeta: [
          { path: '/amount', label: '金额', writable: 'both' },
          { path: '/form/amount', label: '表单金额', writable: 'ai' },
        ],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: definition.actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const view = inlineView(expand(source).view);
    const amount = view.components.find((component) => component.id === 'amount');
    expect(amount?.writable).toBe('both');
    const form = view.components.find((component) => component.id === 'form');
    expect(form?.fieldMeta).toEqual([{ path: '/form/amount', label: '表单金额', writable: 'ai' }]);
    expect(aiWritablePaths(view)).toEqual(['/amount', '/form/amount']);
    expect(userWritablePaths(view)).toEqual(['/amount']);
  });
});

describe('动作请求与有效描述符', () => {
  it('没有对应视图动作的描述符被拒绝', () => {
    const raw = snapshotWith({
      actions: [
        {
          id: 'ghost',
          kind: 'agent',
          prepare: 'none',
          executable: true,
          terminal: false,
        },
      ],
    });
    const error = expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
    expect(error.path).toBe('/actions/0/id');
  });

  it('描述符类别与请求不一致时被拒绝', () => {
    const raw = snapshotWith({
      actions: [
        {
          id: 'analyze',
          kind: 'tool',
          prepare: 'none',
          executable: true,
          terminal: false,
        },
      ],
    });
    const error = expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
    expect(error.path).toBe('/actions/0/kind');
  });

  it('描述符的读写路径必须是受限指针', () => {
    const raw = snapshotWith({
      actions: [
        {
          id: 'analyze',
          kind: 'agent',
          read: ['/__proto__'],
          prepare: 'none',
          executable: true,
          terminal: false,
        },
      ],
    });
    const error = expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
    expect(error.path).toBe('/actions/0/read');
  });
});

describe('模板登记、来源引用与不可变性', () => {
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

  it('未知模板与缺失版本能区分', () => {
    const registry = createSourceRegistry();
    expect(registry.register(definition()).ok).toBe(true);
    const unknown = expectErr(registry.get('missing@1'));
    expect(unknown.code).toBe('SOURCE_UNAVAILABLE');
    expect(unknown.detail).toBe('not_found');
    const missingVersion = expectErr(registry.get('review@9'));
    expect(missingVersion.code).toBe('SOURCE_UNAVAILABLE');
    expect(missingVersion.detail).toBe('version_mismatch');
  });

  it('登记后修改原对象不影响登记表内容', () => {
    const registry = createSourceRegistry();
    const mutable = definition();
    expect(registry.register(mutable).ok).toBe(true);
    mutable.components.push({ id: 'intruder', type: 'Text' });
    mutable.schema = { type: 'object', properties: { amount: { type: 'number' } } };
    const stored = expectOk(registry.get('review@3'));
    expect(stored.components.map((component) => component.id)).not.toContain('intruder');
    expect(stored.schema).toEqual({ type: 'object', properties: { amount: { type: 'string' } } });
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

  it('解析结果不可被调用方改写，且模板指纹与展开指纹一致', () => {
    const registry = createSourceRegistry();
    const definition: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['form', 'commit'] },
        { id: 'form', type: 'Form' },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [
        {
          id: 'commit',
          kind: 'tool',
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
        initial: { amount: '10.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'both' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: definition.actions,
        now,
      }),
    );
    const first = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.scope)).toBe(true);
    expect(() => {
      (first.initial as Record<string, unknown>)['amount'] = '999.00';
    }).toThrow();
    const second = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    expect(second.initial).toEqual({ amount: '10.00' });
    expect(second.templateFingerprint).toBe(first.templateFingerprint);
    expect(expand(second).fingerprint).toBe(first.templateFingerprint);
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

describe('展开结果可组装成合法快照', () => {
  it('展开的视图动作是请求，有效动作按来源声明顺序', () => {
    const registry = createSourceRegistry();
    const definition: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['form', 'commit', 'preview'] },
        { id: 'form', type: 'Form' },
        { id: 'commit', type: 'Button', actionId: 'commit' },
        { id: 'preview', type: 'Button', actionId: 'preview' },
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
        {
          id: 'preview',
          kind: 'local',
          prepare: 'none',
          executable: true,
          terminal: false,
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
        initial: { amount: '10.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'both' }],
        issues: [],
        actions: [
          { id: 'commit', kind: 'tool', write: ['/amount'] },
          { id: 'preview', kind: 'local' },
        ],
        actionDescriptors: [...definition.actions].reverse(),
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const expanded = expand(source);
    const view = inlineView(expanded.view);
    expect(view.actions.map((action) => action.id)).toEqual(['commit', 'preview']);
    expect(Object.keys(view.actions[0] ?? {})).not.toContain('prepare');
    expect(expanded.actions.map((action) => action.id)).toEqual(['commit', 'preview']);

    const snapshot = expectOk(
      validateSnapshot(
        {
          protocol: 'iui/1.0',
          catalog: 'base/1',
          surfaceId: 'sf_7n2',
          revision: 1,
          status: 'open',
          title: '核对草稿',
          summary: '请逐项核对。',
          view,
          data: expanded.data,
          actions: expanded.actions,
          origin: { actionSource: 'template' },
        },
        CAPS,
      ),
    );
    expect(snapshot.actions.map((action) => action.id)).toEqual(['commit', 'preview']);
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
    assertPublicExports();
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
      actions: [],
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
        actions: [],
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
        actions: [],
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

  it('模型内联意图的动作数同样受 32 上限约束', () => {
    const requests = Array.from({ length: 33 }, (_, index) => ({ id: `a${index}`, kind: 'local' }));
    const components: Component[] = [{ id: 'root', type: 'Stack', children: [] }];
    for (const request of requests) {
      components[0]?.children?.push(`b-${request.id}`);
      components.push({ id: `b-${request.id}`, type: 'Button', actionId: request.id });
    }
    const intent = {
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: { modes: ['inline'], root: 'root', components, actions: requests },
      data: {},
    };
    const error = expectCode(validateIntent(intent, CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('actions');
  });

  it('表格每页行数 100 通过、101 被拒绝', () => {
    function table(rows: number, pageSize: number): Record<string, unknown> {
      const data = Array.from({ length: rows }, (_, index) => ({ amount: String(index) }));
      return snapshotWith({
        view: {
          modes: ['inline'],
          root: 'table',
          components: [{ id: 'table', type: 'Table', bind: '/rows', pageSize }],
          actions: [],
        },
        data: { rows: data },
        actions: [],
      });
    }
    expect(validateSnapshot(table(100, 100), CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(table(101, 100), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('rowsPerPage');
    expect(error.path).toBe('/view/components/table/rows');
    const pageSizeError = expectCode(validateSnapshot(table(1, 101), CAPS), 'LIMIT_EXCEEDED');
    expect(pageSizeError.path).toBe('/view/components/table/pageSize');
  });

  it('调用方不能放宽限额，能力可以收紧限额', () => {
    const error = expectCode(validateSnapshot(stackSnapshot(513), CAPS, { nodes: 100000 }), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('nodes');
    const tightened: Capabilities = { ...CAPS, limits: { nodes: 3 } };
    const tightenedError = expectCode(validateSnapshot(stackSnapshot(4), tightened), 'LIMIT_EXCEEDED');
    expect(tightenedError.data?.limit).toBe('nodes');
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

describe('Form 建卡初值类型校验', () => {
  function formIntent(schema: Record<string, unknown>, form: Record<string, unknown>): Record<string, unknown> {
    return {
      kind: 'present',
      title: '初值类型校验',
      summary: '校验表单初值类型。',
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          { id: 'form', type: 'Form', bind: '/form', writable: 'both', schema },
        ],
        actions: [],
      },
      data: { form },
    };
  }

  it('string 字段收到 number 时在建卡前拒绝并指向实际路径', () => {
    const error = expectCode(
      validateIntent(
        formIntent(
          { type: 'object', properties: { bank_account: { type: 'string' } } },
          { bank_account: 6222000000000000 },
        ),
        CAPS,
      ),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/form/bank_account');
    expect(error.message).toContain('表单初值类型不符：/form/bank_account');
    expect(error.message).toContain('应为 string');
    expect(error.message).toContain('实际为 number');
    expect(error.message).not.toContain('6222000000000000');
  });

  it('number 和 integer 字段收到 string 时在建卡前拒绝', () => {
    const schema = {
      type: 'object',
      properties: { count: { type: 'number' }, total: { type: 'integer' } },
    };
    const numberError = expectCode(validateIntent(formIntent(schema, { count: '5' }), CAPS), 'INVALID_FIELD');
    expect(numberError.path).toBe('/form/count');
    expect(numberError.message).toContain('应为 number');
    const integerError = expectCode(validateIntent(formIntent(schema, { total: '5' }), CAPS), 'INVALID_FIELD');
    expect(integerError.path).toBe('/form/total');
    expect(integerError.message).toContain('应为 integer');
  });

  it('对象数组逐项检查并返回实际下标路径', () => {
    const schema = {
      type: 'object',
      properties: {
        lines: {
          type: 'array',
          items: { type: 'object', properties: { amount: { type: 'number' } } },
        },
      },
    };
    const error = expectCode(
      validateIntent(formIntent(schema, { lines: [{ amount: 1 }, { amount: '2' }] }), CAPS),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/form/lines/1/amount');
  });

  it('boolean 不接受字符串或数字，合法的 false、0、null 与纯数字字符串保持可建卡', () => {
    const schema = {
      type: 'object',
      properties: { confirmed: { type: 'boolean' }, count: { type: 'number' }, note: { type: 'string' } },
    };
    expect(
      expectCode(validateIntent(formIntent(schema, { confirmed: 'false' }), CAPS), 'INVALID_FIELD').path,
    ).toBe('/form/confirmed');
    expect(
      expectCode(validateIntent(formIntent(schema, { confirmed: 1 }), CAPS), 'INVALID_FIELD').path,
    ).toBe('/form/confirmed');
    expect(validateIntent(formIntent(schema, { confirmed: false, count: 0, note: null }), CAPS).ok).toBe(true);
    expect(validateIntent(formIntent(schema, { count: null, note: '000123' }), CAPS).ok).toBe(true);
  });

  it('不新增 required、enum、范围等 Schema 值校验，也不改变快照校验', () => {
    const schema = {
      type: 'object',
      required: ['note'],
      properties: {
        note: { type: 'string', enum: ['a'], minLength: 2 },
        count: { type: 'number', minimum: 10 },
        bank_account: { type: 'string' },
      },
    };
    expect(validateIntent(formIntent(schema, { note: 'b', count: 1 }), CAPS).ok).toBe(true);
    const snapshot = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          { id: 'form', type: 'Form', bind: '/form', writable: 'both', schema },
        ],
        actions: [],
      },
      data: { form: { note: 'b', count: 1, bank_account: 123 } },
      actions: [],
    });
    expect(validateSnapshot(snapshot, CAPS).ok).toBe(true);
  });

  it('声明为数组的节点在现值不是数组时不回落到对象属性检查', () => {
    const schema = {
      type: 'object',
      properties: {
        lines: {
          type: 'array',
          items: { type: 'object', properties: { amount: { type: 'number' } } },
          properties: { reserve: { type: 'number' } },
        },
      },
    };
    expect(
      validateIntent(formIntent(schema, { lines: { reserve: 'legacy-object' } }), CAPS).ok,
    ).toBe(true);
  });

  it('省略 data 时不因根 Form 的标量 Schema 误拒绝', () => {
    const intent = {
      kind: 'present',
      title: '省略数据',
      summary: '测试',
      view: {
        modes: ['inline'],
        root: 'form',
        components: [{ id: 'form', type: 'Form', schema: { type: 'string' } }],
        actions: [],
      },
    };
    expect(validateIntent(intent, CAPS).ok).toBe(true);
  });

  it('声明了格式的字段收到错误 JSON 类型时优先返回类型冲突提示', () => {
    const schema = {
      type: 'object',
      properties: { day: { type: 'string', format: 'date' } },
    };
    const error = expectCode(
      validateIntent(formIntent(schema, { day: 20261220 }), CAPS),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/form/day');
    expect(error.message).toContain('表单初值类型不符');
    expect(error.message).toContain('应为 string');
    const badFormat = expectCode(
      validateIntent(formIntent(schema, { day: 'not-a-date' }), CAPS),
      'INVALID_FIELD',
    );
    expect(badFormat.path).toBe('/form/day');
    expect(badFormat.message).not.toContain('表单初值类型不符');
  });
});

describe('变更校验', () => {
  it('清空后的字段按声明类型判定，不能改写成别的类型', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['count', 'go'] },
          { id: 'count', type: 'NumberInput', bind: '/count' },
          { id: 'go', type: 'Button', actionId: 'analyze' },
        ],
        actions: [{ id: 'analyze', kind: 'agent' }],
      },
      data: { count: null },
      actions: [
        { id: 'analyze', kind: 'agent', prepare: 'none', executable: true, terminal: false },
      ],
    });
    const snapshot = expectOk(validateSnapshot(raw, CAPS));
    expect(expectOk(validateChanges([{ op: 'set', path: '/count', value: 3 }], snapshot)).length).toBe(1);
    const error = expectCode(
      validateChanges([{ op: 'set', path: '/count', value: '三' }], snapshot),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/count');
  });

  it('表格的稳定行键字典允许下标式路径，真实数组禁止下标', () => {
    const rows = [{ amount: '1.00' }];
    const stableKeys = { row_12: { amount: '1.00' } };
    function tableSnapshot(data: Record<string, unknown>): Record<string, unknown> {
      return snapshotWith({
        view: {
          modes: ['inline'],
          root: 'main',
          components: [
            { id: 'main', type: 'Stack', children: ['table', 'go'] },
            { id: 'table', type: 'Table', bind: '/rows', columns: ['amount'] },
            { id: 'go', type: 'Button', actionId: 'analyze' },
          ],
          actions: [{ id: 'analyze', kind: 'agent' }],
        },
        data,
        actions: [
          { id: 'analyze', kind: 'agent', prepare: 'none', executable: true, terminal: false },
        ],
      });
    }
    const arraySnapshot = expectOk(validateSnapshot(tableSnapshot({ rows }), CAPS));
    const error = expectCode(
      validateChanges([{ op: 'set', path: '/rows/0/amount', value: '2.00' }], arraySnapshot),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/rows/0/amount');

    const stableSnapshot = expectOk(validateSnapshot(tableSnapshot({ rows: stableKeys }), CAPS));
    expect(
      validateChanges([{ op: 'set', path: '/rows/row_12/amount', value: '2.00' }], stableSnapshot).ok,
    ).toBe(true);

    const numericKeys = { 12: { amount: '1.00' } };
    const numericSnapshot = expectOk(validateSnapshot(tableSnapshot({ rows: numericKeys }), CAPS));
    expect(
      validateChanges([{ op: 'set', path: '/rows/12/amount', value: '2.00' }], numericSnapshot).ok,
    ).toBe(true);
  });
});

describe('错误码与 Studio 映射', () => {
  const STUDIO_TABLE: {
    studioCode: string;
    http: number;
    logical: IUIErrorCode;
    inverse: { status: number; code: string; failureKind: string };
  }[] = [
    {
      studioCode: 'missing_idempotency_key',
      http: 500,
      logical: 'INVALID_FIELD',
      inverse: { status: 500, code: 'invalid_field', failureKind: 'validation' },
    },
    {
      studioCode: 'idempotency_mismatch',
      http: 500,
      logical: 'INVALID_FIELD',
      inverse: { status: 500, code: 'invalid_field', failureKind: 'validation' },
    },
    {
      studioCode: 'conversation_not_found',
      http: 500,
      logical: 'ACCESS_DENIED',
      inverse: { status: 403, code: 'access_denied', failureKind: 'permission' },
    },
    {
      studioCode: 'surface_not_found',
      http: 500,
      logical: 'ACCESS_DENIED',
      inverse: { status: 403, code: 'access_denied', failureKind: 'permission' },
    },
    {
      studioCode: 'conversation_archived',
      http: 500,
      logical: 'SURFACE_EXPIRED',
      inverse: { status: 500, code: 'surface_expired', failureKind: 'conflict' },
    },
    {
      studioCode: 'surface_closed',
      http: 500,
      logical: 'SURFACE_EXPIRED',
      inverse: { status: 500, code: 'surface_expired', failureKind: 'conflict' },
    },
    {
      studioCode: 'surface_expired',
      http: 500,
      logical: 'SURFACE_EXPIRED',
      inverse: { status: 500, code: 'surface_expired', failureKind: 'conflict' },
    },
    {
      studioCode: 'ui_readonly',
      http: 500,
      logical: 'SURFACE_READONLY',
      inverse: { status: 500, code: 'ui_readonly', failureKind: 'conflict' },
    },
    {
      studioCode: 'operation_pending',
      http: 500,
      logical: 'OPERATION_PENDING',
      inverse: { status: 500, code: 'operation_pending', failureKind: 'conflict' },
    },
    {
      studioCode: 'revision_conflict',
      http: 500,
      logical: 'REVISION_CONFLICT',
      inverse: { status: 500, code: 'revision_conflict', failureKind: 'conflict' },
    },
    {
      studioCode: 'idempotency_conflict',
      http: 500,
      logical: 'DUPLICATE_CONFLICT',
      inverse: { status: 500, code: 'idempotency_conflict', failureKind: 'conflict' },
    },
    {
      studioCode: 'confirmation_stale',
      http: 500,
      logical: 'CONFIRMATION_STALE',
      inverse: { status: 500, code: 'confirmation_stale', failureKind: 'conflict' },
    },
    {
      studioCode: 'validation_blocked',
      http: 500,
      logical: 'VALIDATION_BLOCKED',
      inverse: { status: 500, code: 'validation_blocked', failureKind: 'validation' },
    },
    {
      studioCode: 'invalid_field',
      http: 500,
      logical: 'INVALID_FIELD',
      inverse: { status: 500, code: 'invalid_field', failureKind: 'validation' },
    },
    {
      studioCode: 'limit_exceeded',
      http: 500,
      logical: 'LIMIT_EXCEEDED',
      inverse: { status: 500, code: 'limit_exceeded', failureKind: 'validation' },
    },
    {
      studioCode: 'unsupported_version',
      http: 500,
      logical: 'UNSUPPORTED_VERSION',
      inverse: { status: 500, code: 'unsupported_version', failureKind: 'validation' },
    },
    {
      studioCode: 'action_unavailable',
      http: 500,
      logical: 'ACTION_UNAVAILABLE',
      inverse: { status: 500, code: 'action_unavailable', failureKind: 'validation' },
    },
    {
      studioCode: 'outcome_unknown',
      http: 500,
      logical: 'OUTCOME_UNKNOWN',
      inverse: { status: 500, code: 'outcome_unknown', failureKind: 'conflict' },
    },
    {
      studioCode: 'ui_unavailable',
      http: 500,
      logical: 'HOST_UNAVAILABLE',
      inverse: { status: 500, code: 'ui_unavailable', failureKind: 'internal' },
    },
  ];

  it('Studio 错误码逐行映射到逻辑码', () => {
    for (const row of STUDIO_TABLE) {
      expect(fromStudioError(row.http, row.studioCode)).toBe(row.logical);
    }
    expect(fromStudioError(403, 'access_denied')).toBe('ACCESS_DENIED');
    expect(fromStudioError(500, 'something_else', 'internal', true)).toBe('HOST_UNAVAILABLE');
    expect(fromStudioError(500, 'something_else')).toBe('HOST_UNAVAILABLE');
  });

  it('只有 HTTP 500 的自有码才走业务映射，其余回落 HOST_UNAVAILABLE', () => {
    expect(fromStudioError(502, 'revision_conflict')).toBe('HOST_UNAVAILABLE');
    expect(fromStudioError(404, 'surface_not_found')).toBe('HOST_UNAVAILABLE');
    expect(fromStudioError(200, 'invalid_field')).toBe('HOST_UNAVAILABLE');
    expect(fromStudioError(500, 'toString')).toBe('HOST_UNAVAILABLE');
    expect(fromStudioError(500, 'constructor')).toBe('HOST_UNAVAILABLE');
  });

  it('停写是终止类，待办是临时冲突：两者都不可重试', () => {
    expect(IUI_ERRORS.SURFACE_READONLY).toMatchObject({ retryable: false, terminal: true });
    // 待办操作收敛后卡片还要继续收帧，所以不是终止类
    expect(IUI_ERRORS.OPERATION_PENDING).toMatchObject({ retryable: false, terminal: false });
  });

  it('逻辑码逆向映射回 Studio 错误码', () => {
    for (const row of STUDIO_TABLE) {
      expect(toStudioError(row.logical)).toEqual(row.inverse);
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

  it('向量能区分 UTF-16 码元排序与码点排序', () => {
    const vector = readVector('canonical-json.json') as {
      cases: { name: string; input: string; canonical?: string; rejects?: boolean }[];
    };
    const discriminating = vector.cases.filter((testCase) => testCase.canonical?.includes(''));
    expect(discriminating.length).toBeGreaterThan(0);
  });

  it('变更向量全部通过且结果数据与触及路径自洽', () => {
    const vector = readVector('mutations.json') as {
      cases: {
        name: string;
        snapshot: string;
        initial?: string;
        changes: string;
        /** 发起方：人工或 AI；路径必须在对应一方的可写清单内，被拒的原因只能是取值。 */
        actor?: 'user' | 'ai';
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
      const initial =
        testCase.initial === undefined
          ? snapshot.data
          : (expectOk(parseStrictJSON(testCase.initial)) as Record<string, unknown>);
      // 与控制器的批次准备同序：先按变更顺序整批校验，再复验应用后的候选快照。
      const outcome = ((): Result<{ next: string; touched: string[] }> => {
        const result = validateChanges(changesRaw, snapshot);
        if (!result.ok) {
          return result;
        }
        if (testCase.actor !== undefined) {
          const writable =
            testCase.actor === 'ai' ? aiWritablePaths(snapshot.view) : userWritablePaths(snapshot.view);
          for (const change of result.value) {
            if (change.op !== 'resetAll') {
              expect(writable, `${testCase.name}（${testCase.actor} 可写）`).toContain(change.path);
            }
          }
        }
        const applied = applyChanges(snapshot, initial, result.value);
        const candidateData = expectOk(parseStrictJSON(applied.next));
        const checked = validateSnapshot({ ...snapshot, data: candidateData }, CAPS);
        return checked.ok ? { ok: true, value: applied } : checked;
      })();
      if (!testCase.expected.ok) {
        const error = expectErr(outcome);
        expect(error.code, testCase.name).toBe(testCase.expected.code);
        if (testCase.expected.path !== undefined) {
          expect(error.path, testCase.name).toBe(testCase.expected.path);
        }
        continue;
      }
      const applied = expectOk(outcome);
      expect(applied.next, testCase.name).toBe(testCase.expected.next);
      expect(applied.touched, testCase.name).toEqual(testCase.expected.touched);
    }
  });

  it('Schema 向量：容器节点必须显式声明类型，快照与内联意图判定一致', () => {
    const vector = readVector('schema.json') as {
      cases: {
        name: string;
        snapshot: string;
        expected: { ok: true } | { ok: false; code: IUIErrorCode; path?: string };
      }[];
    };
    expect(vector.cases.length).toBeGreaterThan(0);
    for (const testCase of vector.cases) {
      const snapshotRaw = expectOk(parseStrictJSON(testCase.snapshot)) as Record<string, unknown>;
      const results: [string, Result<unknown>][] = [
        ['宿主快照', validateSnapshot(snapshotRaw, CAPS)],
        [
          '模型内联',
          validateIntent(
            {
              kind: 'present',
              title: '结构校验',
              summary: '校验数据 Schema 子集。',
              view: snapshotRaw.view,
              data: snapshotRaw.data,
            },
            CAPS,
          ),
        ],
      ];
      for (const [entry, result] of results) {
        if (testCase.expected.ok) {
          expect(result.ok, `${testCase.name}（${entry}）`).toBe(true);
          continue;
        }
        const error = expectErr(result);
        expect(error.code, `${testCase.name}（${entry}）`).toBe(testCase.expected.code);
        if (testCase.expected.path !== undefined) {
          expect(error.path, `${testCase.name}（${entry}）`).toBe(testCase.expected.path);
        }
      }
    }
  });

  it('Schema 向量：发布 Schema 与宿主快照、模型内联两个入口同判', () => {
    const vector = readVector('schema.json') as {
      cases: {
        name: string;
        snapshot: string;
        expected: { ok: true } | { ok: false; code: IUIErrorCode; path?: string };
      }[];
    };
    const validate = new Ajv2020({ strict: false, allErrors: true }).compile(readSchema());
    for (const testCase of vector.cases) {
      const snapshotRaw = expectOk(parseStrictJSON(testCase.snapshot)) as Record<string, unknown>;
      const intent = {
        kind: 'present',
        title: '结构校验',
        summary: '校验数据 Schema 子集。',
        view: snapshotRaw.view,
        data: snapshotRaw.data,
      };
      expect(validate(snapshotRaw), `${testCase.name}（发布 Schema 快照）`).toBe(testCase.expected.ok);
      expect(validate(intent), `${testCase.name}（发布 Schema 内联）`).toBe(testCase.expected.ok);
    }
  });

  it('动作来源向量：模型意图、宿主快照与发布 Schema 逐条同判', () => {
    const vector = readVector('actions.json') as {
      cases: {
        name: string;
        /** 模型工具意图原文；与 snapshot 二选一。 */
        intent?: string;
        /** 宿主快照原文；与 intent 二选一。 */
        snapshot?: string;
        /** 所依赖的规则发布 Schema 表达不了（宿主能力、描述符与视图动作的类别一致性）：只对拍校验器。 */
        schemaSkipped?: boolean;
        expected: { ok: true } | { ok: false; code: IUIErrorCode; path?: string };
      }[];
    };
    const validate = new Ajv2020({ strict: false, allErrors: true }).compile(readSchema());
    const entries = new Set<string>();
    for (const testCase of vector.cases) {
      const isIntent = testCase.intent !== undefined;
      const raw = expectOk(parseStrictJSON((isIntent ? testCase.intent : testCase.snapshot) ?? '')) as Record<
        string,
        unknown
      >;
      entries.add(isIntent ? 'intent' : 'snapshot');
      const result: Result<unknown> = isIntent ? validateIntent(raw, CAPS) : validateSnapshot(raw, CAPS);
      if (testCase.expected.ok) {
        expect(result.ok, `${testCase.name}（校验器）`).toBe(true);
      } else {
        const error = expectErr(result);
        expect(error.code, `${testCase.name}（校验器）`).toBe(testCase.expected.code);
        if (testCase.expected.path !== undefined) {
          expect(error.path, `${testCase.name}（校验器）`).toBe(testCase.expected.path);
        }
      }
      if (!testCase.schemaSkipped) {
        expect(validate(raw), `${testCase.name}（发布 Schema）`).toBe(testCase.expected.ok);
      }
    }
    // 两个入口都要有条目，向量不能只覆盖一侧。
    expect([...entries].sort()).toEqual(['intent', 'snapshot']);
  });
});

describe('发布 Schema 与校验器一致', () => {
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

  it('发布 Schema 的判定与校验器一致', () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const validate = ajv.compile(readSchema());
    const inlineViewFixture = {
      modes: ['inline'],
      root: 'main',
      components: [{ id: 'main', type: 'Stack', children: [] }],
      actions: [],
    };
    const cases: { name: string; intent: Record<string, unknown>; accepted: boolean }[] = [
      {
        name: '内联展示意图',
        intent: {
          kind: 'present',
          title: '标题',
          summary: '摘要',
          view: inlineViewFixture,
          data: {},
        },
        accepted: true,
      },
      {
        name: '模板展示意图',
        intent: {
          kind: 'present',
          title: '标题',
          summary: '摘要',
          view: { modes: ['inline'], template: 'review@3' },
          sourceRef: 'src_a9f',
        },
        accepted: true,
      },
      {
        name: '模板意图缺少来源引用',
        intent: {
          kind: 'present',
          title: '标题',
          summary: '摘要',
          view: { modes: ['inline'], template: 'review@3' },
        },
        accepted: false,
      },
      {
        name: '模板意图带内联数据',
        intent: {
          kind: 'present',
          title: '标题',
          summary: '摘要',
          view: { modes: ['inline'], template: 'review@3' },
          sourceRef: 'src_a9f',
          data: {},
        },
        accepted: false,
      },
      {
        name: '内联意图带来源引用',
        intent: {
          kind: 'present',
          title: '标题',
          summary: '摘要',
          view: inlineViewFixture,
          data: {},
          sourceRef: 'src_a9f',
        },
        accepted: false,
      },
      {
        name: '模板视图带内联组件',
        intent: {
          kind: 'present',
          title: '标题',
          summary: '摘要',
          view: { modes: ['inline'], template: 'review@3', components: [] },
          sourceRef: 'src_a9f',
        },
        accepted: false,
      },
      {
        name: '更新意图',
        intent: {
          kind: 'update',
          surfaceId: 'sf_7n2',
          baseRevision: 1,
          changes: [{ op: 'set', path: '/period', value: '30d' }],
        },
        accepted: true,
      },
      {
        name: '更新意图的变更缺少操作类型',
        intent: {
          kind: 'update',
          surfaceId: 'sf_7n2',
          baseRevision: 1,
          changes: [{ path: '/period', value: '30d' }],
        },
        accepted: false,
      },
      {
        name: '关闭意图',
        intent: { kind: 'close', surfaceId: 'sf_7n2', baseRevision: 1, reason: '已完成' },
        accepted: true,
      },
      {
        name: '关闭意图缺少原因',
        intent: { kind: 'close', surfaceId: 'sf_7n2', baseRevision: 1 },
        accepted: false,
      },
      {
        name: '模板视图夹带额外键',
        intent: {
          kind: 'present',
          title: '标题',
          summary: '摘要',
          view: { modes: ['inline'], template: 'review@3', extra: true },
          sourceRef: 'src_a9f',
        },
        accepted: false,
      },
      {
        name: '意图数据不是对象',
        intent: {
          kind: 'present',
          title: '标题',
          summary: '摘要',
          view: inlineViewFixture,
          data: [],
        },
        accepted: false,
      },
      {
        name: '基线版本超出安全整数',
        intent: {
          kind: 'update',
          surfaceId: 'sf_7n2',
          baseRevision: 9007199254740992,
          changes: [{ op: 'set', path: '/period', value: '30d' }],
        },
        accepted: false,
      },
    ];
    for (const testCase of cases) {
      const schemaAccepted = validate(testCase.intent) === true;
      const validatorAccepted = validateIntent(testCase.intent, CAPS).ok;
      expect(schemaAccepted, `${testCase.name}（Schema）`).toBe(testCase.accepted);
      expect(validatorAccepted, `${testCase.name}（校验器）`).toBe(testCase.accepted);
    }

    const snapshotView = {
      modes: ['inline'],
      root: 'main',
      components: [{ id: 'main', type: 'Stack', children: [] }],
      actions: [],
    };
    const validSnapshot = {
      protocol: 'iui/1.0',
      catalog: 'base/1',
      surfaceId: 'sf_7n2',
      revision: 1,
      status: 'open',
      title: '标题',
      summary: '摘要',
      view: snapshotView,
      data: { period: '7d' },
      actions: [],
    };
    const manyComponents = Array.from({ length: 513 }, (_, index) => ({
      id: `c${index}`,
      type: 'Text',
    }));
    const manyActions = Array.from({ length: 33 }, (_, index) => ({
      id: `a${index}`,
      kind: 'local',
    }));
    const manyDescriptors = Array.from({ length: 33 }, (_, index) => ({
      id: `a${index}`,
      kind: 'local',
      prepare: 'none',
      executable: true,
      terminal: false,
    }));
    const snapshotCases: { name: string; snapshot: Record<string, unknown>; accepted: boolean }[] = [
      { name: '合法快照', snapshot: validSnapshot, accepted: true },
      { name: '快照的数据不是对象', snapshot: { ...validSnapshot, data: [] }, accepted: false },
      {
        name: '快照版本超出安全整数',
        snapshot: { ...validSnapshot, revision: 9007199254740992 },
        accepted: false,
      },
      {
        name: '快照组件超限',
        snapshot: { ...validSnapshot, view: { ...snapshotView, components: manyComponents } },
        accepted: false,
      },
      {
        name: '快照动作超限',
        snapshot: { ...validSnapshot, view: { ...snapshotView, actions: manyActions } },
        accepted: false,
      },
      {
        name: '快照顶层描述符超限',
        snapshot: { ...validSnapshot, actions: manyDescriptors },
        accepted: false,
      },
      {
        name: '快照回执状态版本超出安全整数',
        snapshot: {
          ...validSnapshot,
          receipts: [
            {
              operationId: 'op_1',
              actionId: 'analyze',
              status: 'succeeded',
              statusVersion: 9007199254740992,
              revision: 1,
            },
          ],
        },
        accepted: false,
      },
      {
        name: '快照预检数据版本超出安全整数',
        snapshot: {
          ...validSnapshot,
          validation: {
            dataRevision: 9007199254740992,
            templateFingerprint: 'abc',
            sourceVersion: 'v1',
            ruleVersion: 'r1',
            issues: [],
          },
        },
        accepted: false,
      },
      {
        name: '快照的表单元数据带物化标记',
        snapshot: {
          ...validSnapshot,
          view: {
            modes: ['inline'],
            root: 'main',
            components: [
              { id: 'main', type: 'Stack', children: ['form'] },
              {
                id: 'form',
                type: 'Form',
                bind: '/items',
                schema: { type: 'array', items: { type: 'object', properties: { amount: { type: 'string' } } } },
                fieldMeta: [{ path: '/items/0/amount', label: '/items/0/amount', writable: 'user', materialized: true }],
              },
            ],
            actions: [],
          },
          data: { period: '7d', items: [{ amount: '1' }] },
        },
        accepted: true,
      },
      ...[
        { name: '没有显式类型', schema: { properties: { amount: { type: 'string' } } }, accepted: false },
        {
          name: '显式数组带 properties',
          schema: { type: 'array', properties: {}, items: { type: 'object', properties: { amount: { type: 'string' } } } },
          accepted: true,
        },
        {
          name: '嵌套节点没有显式类型',
          schema: { type: 'object', properties: { summary: { properties: { '2024': { type: 'string' } } } } },
          accepted: false,
        },
      ].map((testCase) => ({
        name: `快照的表单 Schema ${testCase.name}`,
        snapshot: {
          ...validSnapshot,
          view: {
            modes: ['inline'],
            root: 'main',
            components: [
              { id: 'main', type: 'Stack', children: ['form'] },
              { id: 'form', type: 'Form', bind: '/form', schema: testCase.schema },
            ],
            actions: [],
          },
          data: { period: '7d', form: {} },
        },
        accepted: testCase.accepted,
      })),
    ];
    for (const testCase of snapshotCases) {
      const schemaAccepted = validate(testCase.snapshot) === true;
      const validatorAccepted = validateSnapshot(testCase.snapshot, CAPS).ok;
      expect(schemaAccepted, `${testCase.name}（Schema）`).toBe(testCase.accepted);
      expect(validatorAccepted, `${testCase.name}（校验器）`).toBe(testCase.accepted);
    }
  });

  it('模板视图只允许模式与模板引用', () => {
    const intent = {
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: { modes: ['inline'], template: 'review@3', extra: true },
      sourceRef: 'src_a9f',
    };
    expectCode(validateIntent(intent, CAPS), 'INVALID_FIELD');
  });
});

describe('规范化与严格解析', () => {
  it('键按 UTF-16 码元排序', () => {
    const text = '{"b":1,"\uD83D\uDE00":2,"a":3,"":4}';
    const parsed = expectOk(parseStrictJSON(text));
    expect(canonicalize(parsed)).toBe('{"a":3,"b":1,"\uD83D\uDE00":2,"":4}');
  });

  it('负零输出为零', () => {
    const parsed = expectOk(parseStrictJSON('{"a":-0,"b":0}'));
    expect(canonicalize(parsed)).toBe('{"a":0,"b":0}');
  });

  it('非有限数值被规范化拒绝', () => {
    expect(() => canonicalize({ a: Number.NaN })).toThrow();
    expect(() => canonicalize({ a: Number.POSITIVE_INFINITY })).toThrow();
  });

  it('重复键被拒绝', () => {
    const result = parseStrictJSON('{"a":1,"a":2}');
    expect(result.ok).toBe(false);
    expect(expectErr(result).code).toBe('MALFORMED_FRAME');
  });

  it('禁键在解析后仍是自有键并被数据校验拒绝', () => {
    const parsed = expectOk(parseStrictJSON('{"__proto__":{"x":1}}'));
    const value = parsed as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(value, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    const data = JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>;
    const error = expectCode(
      validateSnapshot(snapshotWith({ data }), CAPS),
      'INVALID_FIELD',
    );
    expect(error.path).toContain('__proto__');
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

describe('来源动作一致性与数组行权限', () => {
  const template = (): TemplateDefinition => ({
    id: 'review',
    version: 3,
    components: [
      { id: 'root', type: 'Stack', children: ['amount', 'items', 'commit'] },
      { id: 'amount', type: 'Choice', bind: '/amount' },
      {
        id: 'items',
        type: 'Form',
        bind: '/items',
        schema: {
          type: 'array',
          items: { type: 'object', properties: { amount: { type: 'string' } } },
        },
      },
      { id: 'commit', type: 'Button', actionId: 'commit' },
    ],
    actions: [
      { id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true },
    ],
    schema: { type: 'object', properties: { amount: { type: 'string' } } },
    uiSchema: {},
  });

  function issue(
    registry: SourceRegistry,
    overrides: Partial<IssueSourceInput> = {},
  ): Result<{ ref: string; expiresAt: string }> {
    const now = new Date('2026-12-18T08:00:00.000Z');
    return issueSourceRef(registry, {
      scope: SCOPE,
      template: 'review@3',
      sourceVersion: 'v1',
      schema: template().schema,
      uiSchema: {},
      initial: { amount: '1.00', items: [{ amount: '2.00' }, { amount: '3.00' }] },
      fieldMeta: [{ path: '/amount', label: '金额', writable: 'ai' }],
      issues: [],
      actions: [{ id: 'commit', kind: 'tool' }],
      actionDescriptors: template().actions,
      now,
      ...overrides,
    });
  }

  it('来源动作 ID 重复被拒绝', () => {
    const registry = createSourceRegistry();
    expect(registry.register(template()).ok).toBe(true);
    const error = expectCode(
      issue(registry, {
        actions: [
          { id: 'commit', kind: 'tool' },
          { id: 'commit', kind: 'tool' },
        ],
      }),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/actions');
  });

  it('组件引用未声明的来源动作被拒绝', () => {
    const registry = createSourceRegistry();
    const withExtra = template();
    withExtra.components.push({ id: 'extra', type: 'Button', actionId: 'ghost' });
    withExtra.components[0]?.children?.push('extra');
    withExtra.actions.push({
      id: 'ghost',
      kind: 'local',
      prepare: 'none',
      executable: true,
      terminal: false,
    });
    expect(registry.register(withExtra).ok).toBe(true);
    const error = expectCode(issue(registry), 'ACTION_UNAVAILABLE');
    expect(error.path).toBe('/components/extra/actionId');
  });

  it('来源动作没有被任何组件引用时被拒绝', () => {
    const registry = createSourceRegistry();
    expect(registry.register(template()).ok).toBe(true);
    const error = expectCode(
      issue(registry, {
        actions: [
          { id: 'commit', kind: 'tool' },
          { id: 'preview', kind: 'local' },
        ],
        actionDescriptors: [
          ...template().actions,
          { id: 'preview', kind: 'local', prepare: 'none', executable: true, terminal: false },
        ],
      }),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/actions');
  });

  it('来源动作的类别与范围不得超出模板登记', () => {
    const registry = createSourceRegistry();
    const registered = template();
    registered.actions = [
      {
        id: 'commit',
        kind: 'tool',
        read: ['/amount'],
        write: ['/items/0/amount'],
        prepare: 'required',
        executable: true,
        terminal: true,
      },
    ];
    expect(registry.register(registered).ok).toBe(true);

    expectCode(
      issue(registry, {
        actions: [{ id: 'commit', kind: 'local' }],
        actionDescriptors: [
          { id: 'commit', kind: 'local', prepare: 'required', executable: true, terminal: true },
        ],
      }),
      'INVALID_FIELD',
    );

    expectCode(
      issue(registry, {
        actions: [{ id: 'commit', kind: 'tool', write: ['/items/0/amount', '/items/1/amount'] }],
        actionDescriptors: [
          {
            id: 'commit',
            kind: 'tool',
            write: ['/items/0/amount', '/items/1/amount'],
            prepare: 'required',
            executable: true,
            terminal: true,
          },
        ],
      }),
      'INVALID_FIELD',
    );
  });

  /** 登记动作是上界：每项只翻转一个标志，其余与登记相同。 */
  const FLAG_RELAXATIONS: {
    name: string;
    registered: ActionDescriptor;
    issued: ActionDescriptor;
    field: string;
  }[] = [
    {
      name: 'required 改成 none',
      registered: { id: 'commit', kind: 'tool', prepare: 'required', executable: false, terminal: true },
      issued: { id: 'commit', kind: 'tool', prepare: 'none', executable: false, terminal: true },
      field: 'prepare',
    },
    {
      name: '不可执行改成可执行',
      registered: { id: 'commit', kind: 'tool', prepare: 'required', executable: false, terminal: true },
      issued: { id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true },
      field: 'executable',
    },
    {
      name: '终结由真改假',
      registered: { id: 'commit', kind: 'tool', prepare: 'required', executable: false, terminal: true },
      issued: { id: 'commit', kind: 'tool', prepare: 'required', executable: false, terminal: false },
      field: 'terminal',
    },
    {
      name: '终结由假改真',
      registered: { id: 'commit', kind: 'tool', prepare: 'none', executable: true, terminal: false },
      issued: { id: 'commit', kind: 'tool', prepare: 'none', executable: true, terminal: true },
      field: 'terminal',
    },
  ];

  /** 允许的收窄：追加确认、禁用，或与登记完全相同。 */
  const FLAG_NARROWINGS: { name: string; registered: ActionDescriptor; issued: ActionDescriptor }[] = [
    {
      name: '追加确认',
      registered: { id: 'commit', kind: 'tool', prepare: 'none', executable: true, terminal: true },
      issued: { id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true },
    },
    {
      name: '禁用',
      registered: { id: 'commit', kind: 'tool', prepare: 'none', executable: true, terminal: true },
      issued: { id: 'commit', kind: 'tool', prepare: 'none', executable: false, terminal: true },
    },
    {
      name: '同时追加确认并禁用',
      registered: { id: 'commit', kind: 'tool', prepare: 'none', executable: true, terminal: true },
      issued: { id: 'commit', kind: 'tool', prepare: 'required', executable: false, terminal: true },
    },
    {
      name: '三标志与登记相同',
      registered: { id: 'commit', kind: 'tool', prepare: 'required', executable: false, terminal: true },
      issued: { id: 'commit', kind: 'tool', prepare: 'required', executable: false, terminal: true },
    },
  ];

  it.each(FLAG_RELAXATIONS)('来源动作不得放宽三标志：$name', ({ registered, issued, field }) => {
    const registry = createSourceRegistry();
    expect(registry.register({ ...template(), actions: [registered] }).ok).toBe(true);
    const result = issue(registry, { actionDescriptors: [issued] });
    const error = expectCode(result, 'INVALID_FIELD');
    expect(error.path).toBe(`/actionDescriptors/0/${field}`);
    expect('value' in result).toBe(false);
  });

  it('来源动作的三标志按登记 ID 比对并指向签发位置', () => {
    const registry = createSourceRegistry();
    const registered = template();
    registered.components[0]?.children?.push('preview');
    registered.components.push({ id: 'preview', type: 'Button', actionId: 'preview' });
    registered.actions.push({ id: 'preview', kind: 'local', prepare: 'none', executable: true, terminal: false });
    expect(registry.register(registered).ok).toBe(true);

    // 签发顺序与登记相反：越界的是第 2 项 commit 的确认要求；按下标比对会误报成 preview 的终结标记。
    const error = expectCode(
      issue(registry, {
        actions: [
          { id: 'preview', kind: 'local' },
          { id: 'commit', kind: 'tool' },
        ],
        actionDescriptors: [
          { id: 'preview', kind: 'local', prepare: 'none', executable: true, terminal: false },
          { id: 'commit', kind: 'tool', prepare: 'none', executable: false, terminal: true },
        ],
      }),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/actionDescriptors/1/prepare');
  });

  it.each(FLAG_NARROWINGS)('来源动作允许追加确认或禁用：$name', ({ registered, issued }) => {
    const registry = createSourceRegistry();
    expect(registry.register({ ...template(), actions: [registered] }).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const { ref } = expectOk(issue(registry, { actionDescriptors: [issued] }));

    // 标志保留签发时的收窄值，不用登记值回填；收窄后的来源照常展开。
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, ref));
    expect(source.actionDescriptors).toEqual([issued]);
    expect(expand(source).actions).toEqual([issued]);
  });

  it('宿主动作描述符直接当作来源请求也能展开成合法快照', () => {
    const registry = createSourceRegistry();
    expect(registry.register(template()).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: template().schema,
        uiSchema: {},
        initial: { amount: '1.00', items: [{ amount: '2.00' }] },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'both' }],
        issues: [],
        actions: template().actions,
        actionDescriptors: template().actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const expanded = expand(source);
    const view = inlineView(expanded.view);
    for (const action of view.actions) {
      expect(Object.keys(action).sort()).toEqual(['id', 'kind']);
    }
    const snapshot = expectOk(
      validateSnapshot(
        {
          protocol: 'iui/1.0',
          catalog: 'base/1',
          surfaceId: 'sf_7n2',
          revision: 1,
          status: 'open',
          title: '核对草稿',
          summary: '请逐项核对。',
          view,
          data: expanded.data,
          actions: expanded.actions,
          origin: { actionSource: 'template' },
        },
        CAPS,
      ),
    );
    expect(snapshot.actions.map((action) => action.id)).toEqual(['commit']);
  });

  it('数组字段区分行模板、具体行指针与没有行', () => {
    const registry = createSourceRegistry();
    expect(registry.register(template()).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: template().schema,
        uiSchema: {},
        initial: { amount: '1.00', items: [{ amount: '2.00' }, { amount: '3.00' }] },
        fieldMeta: [
          { path: '/items/amount', label: '行金额', writable: 'both' },
          { path: '/items/0/amount', label: '首行金额', writable: 'both' },
        ],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: template().actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const view = inlineView(expand(source).view);
    const items = view.components.find((component) => component.id === 'items');
    expect(items?.fieldMeta).toEqual([
      { path: '/items/0/amount', label: '首行金额', writable: 'both' },
      { path: '/items/1/amount', label: '行金额', writable: 'both' },
    ]);
  });

  it('显式行指针只覆盖自己指向的行，不广播到其他行', () => {
    const registry = createSourceRegistry();
    expect(registry.register(template()).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: template().schema,
        uiSchema: {},
        initial: { amount: '1.00', items: [{ amount: '2.00' }, { amount: '3.00' }] },
        fieldMeta: [{ path: '/items/0/amount', label: '首行金额', writable: 'ai' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: template().actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const view = inlineView(expand(source).view);
    const items = view.components.find((component) => component.id === 'items');
    // 行 1 是展开按初始数据物化的条目。
    expect(items?.fieldMeta).toEqual([
      { path: '/items/0/amount', label: '首行金额', writable: 'ai' },
      { path: '/items/1/amount', label: '/items/1/amount', writable: 'user', materialized: true },
    ]);
    expect(aiWritablePaths(view)).toEqual(['/items/0/amount']);
    // 行 1 没有来源元数据：物化为默认权限 user，不会被首行指针广播成 ai。
    expect(userWritablePaths(view)).toEqual(['/amount', '/items/1/amount']);
  });

  it('显式行指针与行模板对同一具体路径给出不同权限时签发被拒绝', () => {
    const registry = createSourceRegistry();
    expect(registry.register(template()).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const error = expectCode(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: template().schema,
        uiSchema: {},
        initial: { amount: '1.00', items: [{ amount: '2.00' }, { amount: '3.00' }] },
        fieldMeta: [
          { path: '/items/amount', label: '行金额', writable: 'both' },
          { path: '/items/0/amount', label: '首行金额', writable: 'user' },
        ],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: template().actions,
        now,
      }),
      'INVALID_FIELD',
    );
    expect(error.path).toBe('/items/0/amount');
  });

  it('空数组只保留集合路径，不产生行子路径', () => {
    const registry = createSourceRegistry();
    expect(registry.register(template()).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: template().schema,
        uiSchema: {},
        initial: { amount: '1.00', items: [] },
        fieldMeta: [{ path: '/items/amount', label: '行金额', writable: 'both' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: template().actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const view = inlineView(expand(source).view);
    const items = view.components.find((component) => component.id === 'items');
    expect(items?.fieldMeta).toEqual([{ path: '/items', label: '行金额', writable: 'both' }]);
  });

  it('同一路径既是简单组件又是表单字段时权限一致且不重复', () => {
    const registry = createSourceRegistry();
    const rootForm: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['amount', 'form', 'commit'] },
        { id: 'amount', type: 'Choice', bind: '/amount' },
        {
          id: 'form',
          type: 'Form',
          schema: { type: 'object', properties: { amount: { type: 'string' } } },
        },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [{ id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true }],
      schema: { type: 'object', properties: { amount: { type: 'string' } } },
      uiSchema: {},
    };
    expect(registry.register(rootForm).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: rootForm.schema,
        uiSchema: {},
        initial: { amount: '1.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'ai' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: rootForm.actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const view = inlineView(expand(source).view);
    const amount = view.components.find((component) => component.id === 'amount');
    const form = view.components.find((component) => component.id === 'form');
    expect(amount?.writable).toBe('ai');
    expect(form?.fieldMeta).toEqual([{ path: '/amount', label: '金额', writable: 'ai' }]);
    expect(aiWritablePaths(view)).toEqual(['/amount']);
  });

  it('展开后的快照可以保存与还原字段', () => {
    const registry = createSourceRegistry();
    expect(registry.register(template()).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: template().schema,
        uiSchema: {},
        initial: { amount: '1.00', items: [{ amount: '2.00' }] },
        fieldMeta: [
          { path: '/amount', label: '金额', writable: 'both' },
          { path: '/items/amount', label: '行金额', writable: 'both' },
        ],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: template().actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const expanded = expand(source);
    const view = inlineView(expanded.view);
    const snapshot = expectOk(
      validateSnapshot(
        {
          protocol: 'iui/1.0',
          catalog: 'base/1',
          surfaceId: 'sf_7n2',
          revision: 1,
          status: 'open',
          title: '核对草稿',
          summary: '请逐项核对。',
          view,
          data: expanded.data,
          actions: expanded.actions,
          origin: { actionSource: 'template' },
        },
        CAPS,
      ),
    );
    expect(
      expectOk(validateChanges([{ op: 'set', path: '/items/0/amount', value: '9.00' }], snapshot)).length,
    ).toBe(1);
    expect(
      expectOk(validateChanges([{ op: 'reset', path: '/amount' }], snapshot)).length,
    ).toBe(1);
  });
});

describe('校验器限额、表单规则与变更范围', () => {
  it('模板登记也校验组件内嵌的表单规则', () => {
    const registry = createSourceRegistry();
    const broken: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['form', 'commit'] },
        {
          id: 'form',
          type: 'Form',
          schema: { type: 'object', properties: { amount: { $ref: '#/definitions/amount' } } },
        },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [{ id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true }],
      schema: { type: 'object', properties: { amount: { type: 'string' } } },
      uiSchema: {},
    };
    expectCode(registry.register(broken), 'INVALID_FIELD');
  });

  it('格式必须是字符串，不做强制转换', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          {
            id: 'form',
            type: 'Form',
            schema: {
              type: 'object',
              properties: { code: { type: 'string', format: { toString: () => 'date' } } },
            },
          },
        ],
        actions: [],
      },
      data: {},
      actions: [],
    });
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
  });

  it('正则语法不完整或超出简单字符类时被拒绝', () => {
    function withPattern(pattern: string): Record<string, unknown> {
      return snapshotWith({
        view: {
          modes: ['inline'],
          root: 'main',
          components: [
            { id: 'main', type: 'Stack', children: ['form'] },
            {
              id: 'form',
              type: 'Form',
              schema: { type: 'object', properties: { code: { type: 'string', pattern } } },
            },
          ],
          actions: [],
        },
        data: {},
        actions: [],
      });
    }
    expectCode(validateSnapshot(withPattern('['), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withPattern('[a-'), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withPattern('(a'), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withPattern('a{2,1}'), CAPS), 'INVALID_FIELD');
    expectCode(validateSnapshot(withPattern(`a${'b'.repeat(220)}`), CAPS), 'INVALID_FIELD');
    expect(validateSnapshot(withPattern('^[A-Za-z0-9_-]{1,32}$'), CAPS).ok).toBe(true);
  });

  it('版本错误与超限同时出现时先返回 LIMIT_EXCEEDED', () => {
    const components: Component[] = [{ id: 'root', type: 'Stack', children: [] }];
    for (let index = 1; index < 513; index += 1) {
      components[0]?.children?.push(`c${index}`);
      components.push({ id: `c${index}`, type: 'Text' });
    }
    const raw = snapshotWith({
      protocol: 'iui/2.0',
      view: { modes: ['inline'], root: 'root', components, actions: [] },
      actions: [],
    });
    const error = expectCode(validateSnapshot(raw, CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('nodes');
  });

  it('字段限额按声明集合计数，含只有字段元数据的字段', () => {
    const fieldMeta = Array.from({ length: 501 }, (_, index) => ({
      path: `/f${index}`,
      label: `字段 ${index}`,
      writable: 'both' as const,
    }));
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          { id: 'form', type: 'Form', bind: '/form', fieldMeta },
        ],
        actions: [],
      },
      data: { form: {} },
      actions: [],
    });
    const error = expectCode(validateSnapshot(raw, CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('fields');
  });

  it('展开数组行时达到字段上限即停止', () => {
    const rows = Array.from({ length: 600 }, (_, index) => ({ amount: String(index) }));
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          {
            id: 'form',
            type: 'Form',
            bind: '/items',
            schema: {
              type: 'array',
              items: { type: 'object', properties: { amount: { type: 'string' } } },
            },
          },
        ],
        actions: [],
      },
      data: { items: rows },
      actions: [],
    });
    const error = expectCode(validateSnapshot(raw, CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('fields');
  });

  it('整数字段清空后不能回填小数', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          {
            id: 'form',
            type: 'Form',
            bind: '/form',
            schema: { type: 'object', properties: { count: { type: 'integer' } } },
          },
        ],
        actions: [],
      },
      data: { form: { count: null } },
      actions: [],
    });
    const snapshot = expectOk(validateSnapshot(raw, CAPS));
    expect(expectOk(validateChanges([{ op: 'set', path: '/form/count', value: 3 }], snapshot)).length).toBe(1);
    expectCode(
      validateChanges([{ op: 'set', path: '/form/count', value: 1.5 }], snapshot),
      'INVALID_FIELD',
    );
  });

  it('已声明的绑定整体可以修改与还原', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['files', 'form'] },
          { id: 'files', type: 'FileUpload', bind: '/files' },
          { id: 'form', type: 'Form', bind: '/form' },
        ],
        actions: [],
      },
      data: { files: [{ id: 'f1', name: 'a.png' }], form: { amount: '1.00' } },
      actions: [],
    });
    const snapshot = expectOk(validateSnapshot(raw, CAPS));
    expect(expectOk(validateChanges([{ op: 'set', path: '/files', value: [] }], snapshot)).length).toBe(1);
    expect(expectOk(validateChanges([{ op: 'reset', path: '/form' }], snapshot)).length).toBe(1);
  });

  it('表格稳定行键只允许修改已声明的列', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['table'] },
          { id: 'table', type: 'Table', bind: '/rows', columns: ['amount'] },
        ],
        actions: [],
      },
      data: { rows: { row_12: { amount: '1.00', secret: 'x' } } },
      actions: [],
    });
    const snapshot = expectOk(validateSnapshot(raw, CAPS));
    expect(
      expectOk(validateChanges([{ op: 'set', path: '/rows/row_12/amount', value: '2.00' }], snapshot))
        .length,
    ).toBe(1);
    expectCode(
      validateChanges([{ op: 'set', path: '/rows/row_12/secret', value: 'y' }], snapshot),
      'INVALID_FIELD',
    );
    expectCode(
      validateChanges([{ op: 'reset', path: '/rows/row_12/secret' }], snapshot),
      'INVALID_FIELD',
    );
  });

  it('表格内联行同样受每页行数门禁约束', () => {
    function tableWithRows(rows: number): Record<string, unknown> {
      return snapshotWith({
        view: {
          modes: ['inline'],
          root: 'main',
          components: [
            { id: 'main', type: 'Stack', children: ['table'] },
            {
              id: 'table',
              type: 'Table',
              rows: Array.from({ length: rows }, (_, index) => ({ amount: String(index) })),
            },
          ],
          actions: [],
        },
        data: {},
        actions: [],
      });
    }
    expect(validateSnapshot(tableWithRows(100), CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(tableWithRows(101), CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('rowsPerPage');
    expect(error.path).toBe('/view/components/table/rows');
  });
});

describe('同路径写权限、只读投影与数组行保留', () => {
  const dualFormTemplate = (writable: 'user' | 'ai'): TemplateDefinition => ({
    id: 'review',
    version: 3,
    components: [
      { id: 'root', type: 'Stack', children: ['left', 'right', 'commit'] },
      {
        id: 'left',
        type: 'Form',
        fieldMeta: [{ path: '/amount', label: '金额', writable }],
      },
      {
        id: 'right',
        type: 'Form',
        fieldMeta: [{ path: '/amount', label: '金额', writable }],
      },
      { id: 'commit', type: 'Button', actionId: 'commit' },
    ],
    actions: [{ id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true }],
    schema: { type: 'object', properties: { amount: { type: 'string' } } },
    uiSchema: {},
  });

  it('同一路径被多个组件声明时写权限一致', () => {
    const registry = createSourceRegistry();
    expect(registry.register(dualFormTemplate('user')).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: dualFormTemplate('user').schema,
        uiSchema: {},
        initial: { amount: '1.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'user' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: dualFormTemplate('user').actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const view = inlineView(expand(source).view);
    const left = view.components.find((component) => component.id === 'left');
    const right = view.components.find((component) => component.id === 'right');
    expect(left?.fieldMeta).toEqual([{ path: '/amount', label: '金额', writable: 'user' }]);
    expect(right?.fieldMeta).toEqual([{ path: '/amount', label: '金额', writable: 'user' }]);
    expect(userWritablePaths(view)).toEqual(['/amount']);
  });

  it('同一路径的写权限声明冲突时签发被拒绝', () => {
    const registry = createSourceRegistry();
    expect(registry.register(dualFormTemplate('user')).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const error = expectCode(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: dualFormTemplate('user').schema,
        uiSchema: {},
        initial: { amount: '1.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'ai' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: dualFormTemplate('user').actions,
        now,
      }),
      'INVALID_FIELD',
    );
    expect(error.path).toContain('/amount');
  });

  it('只读展示组件与输入组件共享绑定时展开可组装成快照', () => {
    const registry = createSourceRegistry();
    const shared: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['text', 'amount', 'commit'] },
        { id: 'text', type: 'Text', label: '金额', bind: '/amount' },
        { id: 'amount', type: 'Choice', label: '金额', bind: '/amount' },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [{ id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true }],
      schema: { type: 'object', properties: { amount: { type: 'string' } } },
      uiSchema: {},
    };
    expect(registry.register(shared).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: shared.schema,
        uiSchema: {},
        initial: { amount: '1.00' },
        fieldMeta: [{ path: '/amount', label: '金额', writable: 'none' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: shared.actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const expanded = expand(source);
    const view = inlineView(expanded.view);
    const text = view.components.find((component) => component.id === 'text');
    const amount = view.components.find((component) => component.id === 'amount');
    expect(text?.writable).toBeUndefined();
    expect(amount?.writable).toBe('none');
    const snapshot = expectOk(
      validateSnapshot(
        {
          protocol: 'iui/1.0',
          catalog: 'base/1',
          surfaceId: 'sf_7n2',
          revision: 1,
          status: 'open',
          title: '核对草稿',
          summary: '请逐项核对。',
          view,
          data: expanded.data,
          actions: expanded.actions,
          origin: { actionSource: 'template' },
        },
        CAPS,
      ),
    );
    expect(snapshot.actions).toHaveLength(1);
  });

  it('数组中缺值行不影响其他行的字段与权限', () => {
    const registry = createSourceRegistry();
    const itemsTemplate: TemplateDefinition = {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: ['items', 'commit'] },
        {
          id: 'items',
          type: 'Form',
          bind: '/items',
          schema: {
            type: 'array',
            items: { type: 'object', properties: { amount: { type: 'string' } } },
          },
        },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [{ id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true }],
      schema: { type: 'array', items: { type: 'object', properties: { amount: { type: 'string' } } } },
      uiSchema: {},
    };
    expect(registry.register(itemsTemplate).ok).toBe(true);
    const now = new Date('2026-12-18T08:00:00.000Z');
    const issued = expectOk(
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema: itemsTemplate.schema,
        uiSchema: {},
        initial: { items: [{ amount: '1.00' }, {}] },
        fieldMeta: [{ path: '/items/amount', label: '金额', writable: 'ai' }],
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: itemsTemplate.actions,
        now,
      }),
    );
    const source = expectOk(resolveSource(registry, { scope: SCOPE, now }, issued.ref));
    const expanded = expand(source);
    const view = inlineView(expanded.view);
    const items = view.components.find((component) => component.id === 'items');
    expect(items?.fieldMeta).toEqual([
      { path: '/items/0/amount', label: '金额', writable: 'ai' },
      { path: '/items/1/amount', label: '金额', writable: 'ai' },
    ]);
    expect(aiWritablePaths(view)).toEqual(['/items/0/amount', '/items/1/amount']);
    const snapshot = expectOk(
      validateSnapshot(
        {
          protocol: 'iui/1.0',
          catalog: 'base/1',
          surfaceId: 'sf_7n2',
          revision: 1,
          status: 'open',
          title: '核对草稿',
          summary: '请逐项核对。',
          view,
          data: expanded.data,
          actions: expanded.actions,
          origin: { actionSource: 'template' },
        },
        CAPS,
      ),
    );
    expect(
      expectOk(validateChanges([{ op: 'set', path: '/items/1/amount', value: '2.00' }], snapshot)).length,
    ).toBe(1);
  });
});

describe('正则边界、限额预检位置与表格路径规则', () => {
  const PATTERNS: { pattern: string; accepted: boolean }[] = [
    { pattern: '^[A-Za-z0-9_-]{1,32}$', accepted: true },
    { pattern: 'a{1000}', accepted: true },
    { pattern: 'a{1,1000}', accepted: true },
    { pattern: 'a{1001}', accepted: false },
    { pattern: 'a{1,}', accepted: false },
    { pattern: '[z-a]', accepted: false },
    { pattern: '[a-z]', accepted: true },
    { pattern: '\\d+', accepted: true },
    { pattern: '\\q', accepted: false },
    { pattern: '(a|b)', accepted: false },
    { pattern: 'a(b)', accepted: false },
    { pattern: '[a', accepted: false },
  ];

  function snapshotWithPattern(pattern: string): Record<string, unknown> {
    return snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          {
            id: 'form',
            type: 'Form',
            schema: { type: 'object', properties: { code: { type: 'string', pattern } } },
          },
        ],
        actions: [],
      },
      data: {},
      actions: [],
    });
  }

  it('正则边界在登记与内联两个入口一致', () => {
    for (const { pattern, accepted } of PATTERNS) {
      const registry = createSourceRegistry();
      const definition: TemplateDefinition = {
        id: 'review',
        version: 3,
        components: [
          { id: 'root', type: 'Stack', children: ['form', 'commit'] },
          {
            id: 'form',
            type: 'Form',
            schema: { type: 'object', properties: { code: { type: 'string', pattern } } },
          },
          { id: 'commit', type: 'Button', actionId: 'commit' },
        ],
        actions: [
          { id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true },
        ],
        schema: { type: 'object', properties: { code: { type: 'string', pattern } } },
        uiSchema: {},
      };
      const registered = registry.register(definition).ok;
      expect(registered, `登记入口 ${pattern}`).toBe(accepted);
      expect(validateSnapshot(snapshotWithPattern(pattern), CAPS).ok, `内联入口 ${pattern}`).toBe(
        accepted,
      );
    }
  });

  it('两个入口在同一位置执行数量预检', () => {
    const components: Component[] = [{ id: 'root', type: 'Stack', children: [] }];
    for (let index = 1; index < 513; index += 1) {
      components[0]?.children?.push(`c${index}`);
      components.push({ id: `c${index}`, type: 'Text' });
    }
    const view = { modes: ['inline'], root: 'root', components, actions: [] };
    const snapshotError = expectCode(
      validateSnapshot(snapshotWith({ title: 123, view, actions: [] }), CAPS),
      'LIMIT_EXCEEDED',
    );
    expect(snapshotError.data?.limit).toBe('nodes');
    const intentError = expectCode(
      validateIntent(
        { kind: 'present', title: 123, summary: '摘要', view, data: {} },
        CAPS,
      ),
      'LIMIT_EXCEEDED',
    );
    expect(intentError.data?.limit).toBe('nodes');
  });

  it('字段预检达到上限即停止访问数组元素', () => {
    let accesses = 0;
    const rows = Array.from({ length: 600 }, (_, index) => ({
      get amount(): string {
        accesses += 1;
        return String(index);
      },
    }));
    const intent = {
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          {
            id: 'form',
            type: 'Form',
            bind: '/items',
            schema: {
              type: 'array',
              items: { type: 'object', properties: { amount: { type: 'string' } } },
            },
          },
        ],
        actions: [],
      },
      data: { items: rows },
    };
    const error = expectCode(validateIntent(intent, CAPS), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('fields');
    expect(accesses).toBeLessThanOrEqual(DEFAULT_LIMITS.fields + 1);
  });

  it('表格绑定到数组时整体设置与还原可用', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['table'] },
          { id: 'table', type: 'Table', bind: '/rows', columns: ['amount'] },
        ],
        actions: [],
      },
      data: { rows: [{ amount: '1.00' }] },
      actions: [],
    });
    const snapshot = expectOk(validateSnapshot(raw, CAPS));
    expect(
      expectOk(validateChanges([{ op: 'set', path: '/rows', value: [{ amount: '2.00' }] }], snapshot)).length,
    ).toBe(1);
    expect(expectOk(validateChanges([{ op: 'reset', path: '/rows' }], snapshot)).length).toBe(1);
  });

  it('表格稳定行键只允许集合本身与已声明的列', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['table'] },
          { id: 'table', type: 'Table', bind: '/rows', columns: ['amount'] },
        ],
        actions: [],
      },
      data: { rows: { row_12: { amount: '1.00', secret: 'x' } } },
      actions: [],
    });
    const snapshot = expectOk(validateSnapshot(raw, CAPS));
    expect(
      expectOk(validateChanges([{ op: 'set', path: '/rows', value: { row_12: { amount: '2.00' } } }], snapshot))
        .length,
    ).toBe(1);
    expect(
      expectOk(validateChanges([{ op: 'set', path: '/rows/row_12/amount', value: '2.00' }], snapshot)).length,
    ).toBe(1);
    expectCode(
      validateChanges([{ op: 'set', path: '/rows/row_12/secret', value: 'y' }], snapshot),
      'INVALID_FIELD',
    );
    expectCode(
      validateChanges([{ op: 'set', path: '/rows/row_12', value: { amount: '2.00' } }], snapshot),
      'INVALID_FIELD',
    );
    expectCode(
      validateChanges([{ op: 'set', path: '/rows/row_12/amount/other', value: 'z' }], snapshot),
      'INVALID_FIELD',
    );
  });
});

describe('包入口与同构性', () => {
  it('纯函数 SHA-256 与平台实现一致', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('通用交互消息插件')).toBe(
      createHash('sha256').update('通用交互消息插件', 'utf8').digest('hex'),
    );
  });

  it('源码不使用 Node 专属内置模块', () => {
    const files = readdirSync(srcDir).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const content = readFileSync(join(srcDir, name), 'utf8');
      expect(content, name).not.toMatch(/from\s+['"]node:/);
      expect(content, name).not.toMatch(/\bBuffer\b/);
    }
  });
});

describe('声明索引回归', () => {
  const NOW = new Date('2026-12-18T08:00:00.000Z');
  const COMMIT: ActionDescriptor = {
    id: 'commit',
    kind: 'tool',
    prepare: 'required',
    executable: true,
    terminal: true,
  };
  const ITEMS_SCHEMA = {
    type: 'array',
    items: { type: 'object', properties: { amount: { type: 'string' } } },
  };
  const ORDERS_SCHEMA = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'object', properties: { amount: { type: 'string' } } } },
      },
    },
  };

  function field(path: string, writable: Writable, label = path): FieldMeta {
    return { path, label, writable };
  }

  /** 展开按初始数据物化的条目：路径即标签，带 materialized 标记。 */
  function materialized(path: string, writable: Writable): FieldMeta {
    return { path, label: path, writable, materialized: true };
  }

  function properties(prefix: string, count: number): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (let index = 0; index < count; index += 1) {
      result[`${prefix}${index}`] = { type: 'string' };
    }
    return result;
  }

  /** 以 root 容器包裹给定组件的内联视图。 */
  function stackView(children: Component[]): Record<string, unknown> {
    const components: Component[] = [
      { id: 'root', type: 'Stack', children: children.map((component) => component.id) },
      ...children,
    ];
    return { modes: ['inline'], root: 'root', components, actions: [] };
  }

  function templateOf(children: Component[], schema: Record<string, unknown> = {}): TemplateDefinition {
    return {
      id: 'review',
      version: 3,
      components: [
        { id: 'root', type: 'Stack', children: [...children.map((component) => component.id), 'commit'] },
        ...children,
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [COMMIT],
      schema,
      uiSchema: {},
    };
  }

  /** 登记模板后的签发与展开夹具；展开前必须签发与解析成功。 */
  function sourceFixture(definition: TemplateDefinition): {
    issue: (
      initial: Record<string, unknown>,
      fieldMeta: FieldMeta[],
      schema?: Record<string, unknown>,
    ) => Result<{ ref: string; expiresAt: string }>;
    expand: (
      initial: Record<string, unknown>,
      fieldMeta: FieldMeta[],
      schema?: Record<string, unknown>,
    ) => ExpandedSource;
  } {
    const registry = createSourceRegistry();
    expect(registry.register(definition).ok).toBe(true);
    const issue = (
      initial: Record<string, unknown>,
      fieldMeta: FieldMeta[],
      schema: Record<string, unknown> = definition.schema,
    ): Result<{ ref: string; expiresAt: string }> =>
      issueSourceRef(registry, {
        scope: SCOPE,
        template: 'review@3',
        sourceVersion: 'v1',
        schema,
        uiSchema: definition.uiSchema,
        initial,
        fieldMeta,
        issues: [],
        actions: [{ id: 'commit', kind: 'tool' }],
        actionDescriptors: [COMMIT],
        now: NOW,
      });
    const expandSource = (
      initial: Record<string, unknown>,
      fieldMeta: FieldMeta[],
      schema?: Record<string, unknown>,
    ): ExpandedSource => {
      const issued = issue(initial, fieldMeta, schema);
      if (!issued.ok) {
        throw new Error(`签发失败：${JSON.stringify(issued.error)}`);
      }
      const source = resolveSource(registry, { scope: SCOPE, now: NOW }, issued.value.ref);
      if (!source.ok) {
        throw new Error(`解析失败：${JSON.stringify(source.error)}`);
      }
      return expand(source.value);
    };
    return { issue, expand: expandSource };
  }

  /** 由内联视图与数据组装成宿主快照原文。 */
  function snapshotRaw(
    view: unknown,
    data: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return snapshotWith({ view, data, actions: [], ...extra });
  }

  /** 展开结果直接组装成快照原文，动作取展开后的有效描述符；来源是获准模板，业务动作据此标明。 */
  function expandedRaw(expanded: ExpandedSource, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return snapshotRaw(inlineView(expanded.view), expanded.data, {
      origin: { actionSource: 'template' },
      actions: expanded.actions,
      ...extra,
    });
  }

  /** 展开结果组装成快照原文后再经 JSON 往返：宿主与 Go 实际收到的就是序列化后的内容。 */
  function roundTripped(expanded: ExpandedSource, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return JSON.parse(JSON.stringify(expandedRaw(expanded, extra)));
  }

  function formComponent(id: string, schema: Record<string, unknown>, fieldMeta?: FieldMeta[]): Component {
    return {
      id,
      type: 'Form',
      bind: '/form',
      schema,
      ...(fieldMeta === undefined ? {} : { fieldMeta }),
    };
  }

  function setOk(snapshot: SurfaceSnapshot, path: string, value: unknown): void {
    expect(expectOk(validateChanges([{ op: 'set', path, value }], snapshot)).length, path).toBe(1);
  }

  function setRejected(snapshot: SurfaceSnapshot, path: string, value: unknown): void {
    const error = expectCode(validateChanges([{ op: 'set', path, value }], snapshot), 'INVALID_FIELD');
    expect(error.path, path).toBe(path);
  }

  function resetOk(snapshot: SurfaceSnapshot, path: string): void {
    expect(expectOk(validateChanges([{ op: 'reset', path }], snapshot)).length, path).toBe(1);
  }

  function resetRejected(snapshot: SurfaceSnapshot, path: string): void {
    const error = expectCode(validateChanges([{ op: 'reset', path }], snapshot), 'INVALID_FIELD');
    expect(error.path, path).toBe(path);
  }

  describe('I02 同一具体路径只有一个写权限', () => {
    const initial = { items: [{ amount: '1.00' }, { amount: '2.00' }] };
    const ROWS = ['/items/0/amount', '/items/1/amount'];

    function rowTemplate(
      order: 'form-first' | 'input-first',
      input?: Writable,
      formMeta?: Writable,
    ): TemplateDefinition {
      const form: Component = {
        id: 'items',
        type: 'Form',
        bind: '/items',
        schema: ITEMS_SCHEMA,
        ...(formMeta === undefined ? {} : { fieldMeta: [field('/items/0/amount', formMeta, '表单金额')] }),
      };
      const inputComponent: Component = {
        id: 'amount',
        type: 'TextInput',
        bind: '/items/0/amount',
        ...(input === undefined ? {} : { writable: input }),
      };
      return templateOf(order === 'form-first' ? [form, inputComponent] : [inputComponent, form]);
    }

    it.each(['form-first', 'input-first'] as const)(
      '行模板 ai 与具体输入 user 冲突，签发拒绝并指向具体地址（%s）',
      (order) => {
        const source = sourceFixture(rowTemplate(order, 'user'));
        expect(source.issue(initial, []).ok).toBe(true);
        const error = expectCode(source.issue(initial, [field('/items/amount', 'ai', '金额')]), 'INVALID_FIELD');
        expect(error.path).toBe('/items/0/amount');
      },
    );

    it.each(['form-first', 'input-first'] as const)(
      '行模板与具体输入同为 ai 时签发、展开与真实快照一致（%s）',
      (order) => {
        const expanded = sourceFixture(rowTemplate(order, 'ai')).expand(initial, [field('/items/amount', 'ai', '金额')]);
        const view = inlineView(expanded.view);
        expect(view.components.find((component) => component.id === 'amount')?.writable).toBe('ai');
        expect(view.components.find((component) => component.id === 'items')?.fieldMeta).toEqual([
          { path: '/items/0/amount', label: '金额', writable: 'ai' },
          { path: '/items/1/amount', label: '金额', writable: 'ai' },
        ]);
        expect(aiWritablePaths(view)).toEqual(ROWS);
        expect(userWritablePaths(view)).toEqual([]);
        const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: ROWS }), CAPS));
        setOk(snapshot, '/items/0/amount', '9.00');
        resetOk(snapshot, '/items/1/amount');
      },
    );

    it('输入未显式声明时采用来源的显式权限', () => {
      const expanded = sourceFixture(rowTemplate('input-first')).expand(initial, [field('/items/amount', 'ai', '金额')]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'amount')?.writable).toBe('ai');
      expect(userWritablePaths(view)).toEqual([]);
      expect(aiWritablePaths(view)).toEqual(ROWS);
    });

    /**
     * 每种组合在两种组件次序下的期望清单；conflict 给出签发必须指向的具体地址。
     * 清单由一参数接口从展开视图得出：数组行没有数据时不可见，展开把每条实际行的最终权限
     * 物化进表单元数据，没有显式声明的行是 user。
     */
    const PERMISSIONS: {
      name: string;
      source?: Writable;
      input?: Writable;
      form?: Writable;
      ai: string[];
      user: string[];
      conflict?: string;
    }[] = [
      { name: '都未显式声明', ai: [], user: ROWS },
      { name: '只有来源显式 ai', source: 'ai', ai: ROWS, user: [] },
      { name: '只有输入显式 ai', input: 'ai', ai: ['/items/0/amount'], user: ['/items/1/amount'] },
      { name: '只有表单原元数据显式 ai', form: 'ai', ai: ['/items/0/amount'], user: ['/items/1/amount'] },
      { name: '来源与输入同为 ai', source: 'ai', input: 'ai', ai: ROWS, user: [] },
      { name: '来源与表单原元数据同为 ai', source: 'ai', form: 'ai', ai: ROWS, user: [] },
      { name: '来源与输入同为 both', source: 'both', input: 'both', ai: ROWS, user: ROWS },
      { name: '来源与输入同为 none', source: 'none', input: 'none', ai: [], user: [] },
      { name: '来源 ai 与输入 user', source: 'ai', input: 'user', ai: [], user: [], conflict: '/items/0/amount' },
      { name: '来源 ai 与表单原元数据 user', source: 'ai', form: 'user', ai: [], user: [], conflict: '/items/0/amount' },
      { name: '输入 user 与表单原元数据 ai', input: 'user', form: 'ai', ai: [], user: [], conflict: '/items/0/amount' },
      { name: 'none 与 both', source: 'none', input: 'both', ai: [], user: [], conflict: '/items/0/amount' },
      { name: 'ai 与 both', source: 'ai', input: 'both', ai: [], user: [], conflict: '/items/0/amount' },
    ];

    it.each(PERMISSIONS)('权限 × 所有者：$name', ({ source, input, form, ai, user, conflict }) => {
      const meta = source === undefined ? [] : [field('/items/amount', source, '金额')];
      for (const order of ['form-first', 'input-first'] as const) {
        const fixture = sourceFixture(rowTemplate(order, input, form));
        const issued = fixture.issue(initial, meta);
        if (conflict !== undefined) {
          const error = expectCode(issued, 'INVALID_FIELD');
          expect(error.path, `签发 ${order}`).toBe(conflict);
          continue;
        }
        expect(issued.ok, `签发 ${order}`).toBe(true);
        if (!issued.ok) {
          continue;
        }
        const view = inlineView(fixture.expand(initial, meta).view);
        const aiPaths = aiWritablePaths(view);
        const userPaths = userWritablePaths(view);
        expect(aiPaths, `AI 清单 ${order}`).toEqual(ai);
        expect(userPaths, `人工清单 ${order}`).toEqual(user);
        // 清单交集当且仅当最终权限为 both。
        expect(aiPaths.filter((path) => userPaths.includes(path)), `交集 ${order}`).toEqual(
          ai.includes('/items/0/amount') && user.includes('/items/0/amount') ? ROWS : [],
        );
      }
    });

    it('只读展示组件共享绑定时得不到 writable，权限以输入为准', () => {
      const definition = templateOf([
        { id: 'text', type: 'Text', bind: '/items/0/amount' },
        { id: 'table', type: 'Table', bind: '/items', columns: ['amount'] },
        { id: 'amount', type: 'TextInput', bind: '/items/0/amount' },
      ]);
      const expanded = sourceFixture(definition).expand(initial, [field('/items/amount', 'ai', '金额')]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'text')?.writable).toBeUndefined();
      expect(view.components.find((component) => component.id === 'table')?.writable).toBeUndefined();
      expect(view.components.find((component) => component.id === 'amount')?.writable).toBe('ai');
      expect(userWritablePaths(view)).toEqual([]);
      expect(expectOk(validateSnapshot(expandedRaw(expanded), CAPS)).view.root).toBe('root');
    });

    it('内联视图对同一路径给出冲突权限时两个入口都拒绝', () => {
      const view = stackView([
        { id: 'amount', type: 'TextInput', bind: '/amount', writable: 'ai' },
        { id: 'form', type: 'Form', schema: { type: 'object', properties: { amount: { type: 'string' } } }, writable: 'user' },
      ]);
      const data = { amount: '1.00' };
      const snapshotError = expectCode(validateSnapshot(snapshotRaw(view, data), CAPS), 'INVALID_FIELD');
      expect(snapshotError.path).toBe('/amount');
      const intentError = expectCode(
        validateIntent({ kind: 'present', title: '标题', summary: '摘要', view, data }, CAPS),
        'INVALID_FIELD',
      );
      expect(intentError.path).toBe('/amount');
    });

    it('表单的通用 writable 只落在自己的字段上，父地址不继承权限', () => {
      const view = stackView([
        {
          id: 'form',
          type: 'Form',
          bind: '/form',
          writable: 'ai',
          schema: { type: 'object', properties: { amount: { type: 'string' }, tags: { type: 'array' } } },
        },
      ]);
      const data = { form: { amount: '1.00', tags: [] } };
      const snapshot = expectOk(validateSnapshot(snapshotRaw(view, data), CAPS));
      expect(aiWritablePaths(snapshot.view)).toEqual(['/form/amount', '/form/tags']);
      expect(userWritablePaths(snapshot.view)).toEqual([]);
      // 绑定本身只是路径声明：结构上可整体改写，也可被保护，但不进入任何一方的授权清单。
      setOk(snapshot, '/form', { amount: '2.00', tags: [] });
      expect(
        validateSnapshot(snapshotRaw(view, data, { protected: ['/form', '/form/amount'] }), CAPS).ok,
      ).toBe(true);
    });
  });

  describe('R301 嵌套空数组保留精确集合路径', () => {
    const definition = templateOf(
      [{ id: 'orders', type: 'Form', bind: '/orders', schema: ORDERS_SCHEMA }],
      ORDERS_SCHEMA,
    );
    const meta = field('/orders/items/amount', 'ai', '金额');

    it.each([
      {
        name: '有明细在前、空明细在后',
        orders: [{ items: [{ amount: '1' }] }, { items: [] }],
        expected: ['/orders/0/items/0/amount', '/orders/1/items'],
      },
      {
        name: '空明细在前、有明细在后',
        orders: [{ items: [] }, { items: [{ amount: '1' }] }],
        expected: ['/orders/0/items', '/orders/1/items/0/amount'],
      },
    ])('$name', ({ orders, expected }) => {
      const expanded = sourceFixture(definition).expand({ orders }, [meta]);
      expect(expanded.fields.map((entry) => ({ path: entry.path, label: entry.label }))).toEqual(
        expected.map((path) => ({ path, label: '金额' })),
      );
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'orders')?.fieldMeta).toEqual(
        expected.map((path) => ({ path, label: '金额', writable: 'ai' })),
      );
      expect(aiWritablePaths(view)).toEqual(expected);
      expect(userWritablePaths(view)).toEqual([]);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: expected }), CAPS));
      const collection = expected.find((path) => !path.endsWith('/amount')) ?? '';
      setOk(snapshot, collection, [{ amount: '2.00' }]);
      resetOk(snapshot, collection);
      resetRejected(snapshot, `${collection}/amount`);
      resetRejected(snapshot, '/orders/9/items');
      resetRejected(snapshot, '/orders/1/items/3/amount');
    });

    it('有行但缺叶的行保留具体地址，可按 Schema 写回', () => {
      const orders = [{ items: [{ amount: '1' }] }, { items: [] }, { items: [{}] }];
      const expanded = sourceFixture(definition).expand({ orders }, [meta]);
      expect(expanded.fields.map((entry) => entry.path)).toEqual([
        '/orders/0/items/0/amount',
        '/orders/1/items',
        '/orders/2/items/0/amount',
      ]);
      const view = inlineView(expanded.view);
      expect(aiWritablePaths(view)).toEqual([
        '/orders/0/items/0/amount',
        '/orders/1/items',
        '/orders/2/items/0/amount',
      ]);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded), CAPS));
      setOk(snapshot, '/orders/2/items/0/amount', '3.00');
      setRejected(snapshot, '/orders/2/items/0/amount', 3);
    });
  });

  describe('R302 来源元数据只投影给实际声明字段的表单', () => {
    function twoForms(extra: FieldMeta[] = []): TemplateDefinition {
      return templateOf([
        formComponent('a', { type: 'object', properties: properties('f', 250) }),
        formComponent('b', { type: 'object', properties: properties('g', 250) }, extra.length > 0 ? extra : undefined),
      ]);
    }

    it('同绑定的两张表单各 250 个不重合字段，来源元数据只进入声明它的表单', () => {
      const expanded = sourceFixture(twoForms()).expand({ form: {} }, [field('/form/f0', 'ai', '字段 0')]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'a')?.fieldMeta).toEqual([
        { path: '/form/f0', label: '字段 0', writable: 'ai' },
      ]);
      expect(view.components.find((component) => component.id === 'b')?.fieldMeta).toBeUndefined();
      const snapshot = expectOk(validateSnapshot(expandedRaw(expanded), CAPS));
      expect(aiWritablePaths(view)).toEqual(['/form/f0']);
      setOk(snapshot, '/form/f0', 'x');
      resetOk(snapshot, '/form/g0');
    });

    it('任一表单多一个真实声明即超出字段上限', () => {
      const expanded = sourceFixture(twoForms([field('/form/extra', 'ai')])).expand(
        { form: {} },
        [field('/form/f0', 'ai', '字段 0')],
      );
      const error = expectCode(
        validateSnapshot(expandedRaw(expanded), CAPS),
        'LIMIT_EXCEEDED',
      );
      expect(error.data?.limit).toBe('fields');
    });

    it('同一路径被两张表单真实声明时两张都更新', () => {
      const amountSchema = { type: 'object', properties: { amount: { type: 'string' } } };
      const definition = templateOf([
        formComponent('a', amountSchema, [field('/form/amount', 'ai')]),
        formComponent('b', amountSchema, [field('/form/amount', 'ai')]),
      ]);
      const expanded = sourceFixture(definition).expand(
        { form: { amount: '1.00' } },
        [field('/form/amount', 'ai', '金额')],
      );
      const view = inlineView(expanded.view);
      for (const id of ['a', 'b']) {
        expect(view.components.find((component) => component.id === id)?.fieldMeta).toEqual([
          { path: '/form/amount', label: '金额', writable: 'ai' },
        ]);
      }
      expect(aiWritablePaths(view)).toEqual(['/form/amount']);
    });

    it('来源独有字段只归给唯一最深的继承表单', () => {
      const definition = templateOf([{ id: 'outer', type: 'Form' }, { id: 'inner', type: 'Form', bind: '/form' }], {
        type: 'object',
        properties: { amount: { type: 'string' } },
      });
      const expanded = sourceFixture(definition).expand({ form: {} }, [field('/form/solo', 'ai', '独有')]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'inner')?.fieldMeta).toEqual([
        { path: '/form/solo', label: '独有', writable: 'ai' },
      ]);
      expect(view.components.find((component) => component.id === 'outer')?.fieldMeta).toBeUndefined();
      expect(expanded.fields).toEqual([{ path: '/form/solo', label: '独有' }]);
      const snapshot = expectOk(validateSnapshot(expandedRaw(expanded), CAPS));
      resetOk(snapshot, '/form/solo');
      setRejected(snapshot, '/form/solo', 'x');
    });

    it('自有 Schema 的表单不被兜底污染，同深继承归属不明时不扇出', () => {
      const sourceSchema = { type: 'object', properties: { amount: { type: 'string' } } };
      const own = sourceFixture(
        templateOf(
          [
            { id: 'a', type: 'Form', bind: '/form', schema: { type: 'object', properties: { amount: { type: 'string' } } } },
            { id: 'b', type: 'Form', bind: '/form', schema: { type: 'object', properties: { note: { type: 'string' } } } },
          ],
          sourceSchema,
        ),
      );
      const ambiguous = sourceFixture(
        templateOf(
          [{ id: 'a', type: 'Form', bind: '/form' }, { id: 'b', type: 'Form', bind: '/form' }],
          sourceSchema,
        ),
      );
      for (const fixture of [own, ambiguous]) {
        const expanded = fixture.expand({ form: { amount: '1.00' } }, [field('/form/solo', 'ai', '独有')]);
        const view = inlineView(expanded.view);
        for (const id of ['a', 'b']) {
          expect(view.components.find((component) => component.id === id)?.fieldMeta, id).toBeUndefined();
        }
        expect(expanded.fields).toEqual([{ path: '/form/solo', label: '独有' }]);
        expect(aiWritablePaths(view)).not.toContain('/form/solo');
      }
    });

    it('空集合处同绑定的不同栏目不串投', () => {
      const ordersSchema = (leaf: string): Record<string, unknown> => ({
        type: 'array',
        items: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: { type: 'object', properties: { [leaf]: { type: 'string' } } },
            },
          },
        },
      });
      const definition = templateOf([
        { id: 'a', type: 'Form', bind: '/orders', schema: ordersSchema('amount') },
        { id: 'b', type: 'Form', bind: '/orders', schema: ordersSchema('tax') },
      ]);
      const expanded = sourceFixture(definition).expand({ orders: [{ items: [] }] }, [field('/orders/items/amount', 'ai', '金额')]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'a')?.fieldMeta).toEqual([
        { path: '/orders/0/items', label: '金额', writable: 'ai' },
      ]);
      // b 没有声明 amount：不拿「金额」这条来源文字，只物化自己在该集合地址上的最终权限。
      expect(view.components.find((component) => component.id === 'b')?.fieldMeta).toEqual([
        materialized('/orders/0/items', 'ai'),
      ]);
      expect(expanded.fields).toEqual([{ path: '/orders/0/items', label: '金额' }]);
      expect(aiWritablePaths(view)).toEqual(['/orders/0/items']);
      expect(userWritablePaths(view)).toEqual([]);
      const snapshot = expectOk(
        validateSnapshot(expandedRaw(expanded, { protected: ['/orders/0/items'] }), CAPS),
      );
      setOk(snapshot, '/orders/0/items', [{ amount: '1.00' }]);
    });
  });

  describe('R401 空集合的来源元数据按表单路由', () => {
    /** 两张同绑 /orders 的表单，明细行 Schema 各自只声明给定栏目。 */
    function ordersForms(aLeaves: string[], bLeaves: string[]): TemplateDefinition {
      const ordersSchema = (leaves: string[]): Record<string, unknown> => ({
        type: 'array',
        items: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: Object.fromEntries(leaves.map((leaf) => [leaf, { type: 'string' }])),
              },
            },
          },
        },
      });
      return templateOf([
        { id: 'a', type: 'Form', bind: '/orders', schema: ordersSchema(aLeaves) },
        { id: 'b', type: 'Form', bind: '/orders', schema: ordersSchema(bLeaves) },
      ]);
    }
    const amount = field('/orders/items/amount', 'ai', '金额');
    const tax = field('/orders/items/tax', 'ai', '税额');
    const metaOf = (view: InlineView, id: string): FieldMeta[] | undefined =>
      view.components.find((component) => component.id === id)?.fieldMeta;

    it('U1 同绑定的两张表单各取自己栏目的空集合来源元数据', () => {
      const expanded = sourceFixture(ordersForms(['amount'], ['tax'])).expand({ orders: [{ items: [] }] }, [amount, tax]);
      const view = inlineView(expanded.view);
      expect(metaOf(view, 'a')).toEqual([{ path: '/orders/0/items', label: '金额', writable: 'ai' }]);
      expect(metaOf(view, 'b')).toEqual([{ path: '/orders/0/items', label: '税额', writable: 'ai' }]);
      expect(expanded.fields).toEqual([
        { path: '/orders/0/items', label: '金额' },
        { path: '/orders/0/items', label: '税额' },
      ]);
      expect(aiWritablePaths(view)).toEqual(['/orders/0/items']);
      expect(userWritablePaths(view)).toEqual([]);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: ['/orders/0/items'] }), CAPS));
      setOk(snapshot, '/orders/0/items', [{ amount: '1.00', tax: '2.00' }]);
    });

    it('U2 一张表单声明两个栏目时取来源首条，另一张仍取自己的栏目', () => {
      const expanded = sourceFixture(ordersForms(['amount', 'tax'], ['tax'])).expand(
        { orders: [{ items: [] }] },
        [amount, tax],
      );
      const view = inlineView(expanded.view);
      expect(metaOf(view, 'a')).toEqual([{ path: '/orders/0/items', label: '金额', writable: 'ai' }]);
      expect(metaOf(view, 'b')).toEqual([{ path: '/orders/0/items', label: '税额', writable: 'ai' }]);
      expect(aiWritablePaths(view)).toEqual(['/orders/0/items']);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: ['/orders/0/items'] }), CAPS));
      setOk(snapshot, '/orders/0/items', [{ amount: '1.00', tax: '2.00' }]);
    });
  });

  describe('R402 谱系查询按 Schema 节点类型分派', () => {
    /** 行 Schema：lines 为数组，行对象的属性名由 rowKey 给定。 */
    function linesSchema(rowKey: string): Record<string, unknown> {
      return {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            lines: { type: 'array', items: { type: 'object', properties: { [rowKey]: { type: 'string' } } } },
          },
        },
      };
    }

    it('U3 外层为空时穿过内层数组识别栏目，集合地址取得表单元数据', () => {
      const definition = templateOf(
        [{ id: 'orders', type: 'Form', bind: '/orders', schema: ORDERS_SCHEMA }],
        ORDERS_SCHEMA,
      );
      const expanded = sourceFixture(definition).expand({ orders: [] }, [field('/orders/items/amount', 'ai', '金额')]);
      expect(expanded.fields).toEqual([{ path: '/orders', label: '金额' }]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'orders')?.fieldMeta).toEqual([
        { path: '/orders', label: '金额', writable: 'ai' },
      ]);
      expect(aiWritablePaths(view)).toEqual(['/orders']);
      expect(userWritablePaths(view)).toEqual([]);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: ['/orders'] }), CAPS));
      setOk(snapshot, '/orders', [{ items: [{ amount: '1.00' }] }]);
      resetRejected(snapshot, '/orders/items/amount');
    });

    it('U4 数字键是行对象的属性名时，缺值集合按行 Schema 锚定', () => {
      const schema = linesSchema('2024');
      const definition = templateOf([{ id: 'orders', type: 'Form', bind: '/orders', schema }], schema);
      const expanded = sourceFixture(definition).expand(
        { orders: [{ lines: null }] },
        [field('/orders/lines/2024', 'ai', '年度')],
      );
      expect(expanded.fields).toEqual([{ path: '/orders/0/lines', label: '年度' }]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'orders')?.fieldMeta).toEqual([
        { path: '/orders/0/lines', label: '年度', writable: 'ai' },
      ]);
      expect(aiWritablePaths(view)).toEqual(['/orders/0/lines']);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: ['/orders/0/lines'] }), CAPS));
      setOk(snapshot, '/orders/0/lines', [{ '2024': '2024' }]);
    });

    it('U5 护栏：行 Schema 未声明该数字键时不锚定，表单拿不到来源元数据', () => {
      const schema = linesSchema('year');
      const definition = templateOf([{ id: 'orders', type: 'Form', bind: '/orders', schema }], schema);
      const expanded = sourceFixture(definition).expand(
        { orders: [{ lines: null }] },
        [field('/orders/lines/2024', 'ai', '年度')],
      );
      expect(expanded.fields).toEqual([{ path: '/orders/0/lines/2024', label: '年度' }]);
      const view = inlineView(expanded.view);
      // 来源记录没有锚定：表单只拿到缺值集合自己的默认权限，没有来源标签，也不进入 AI 清单。
      expect(view.components.find((component) => component.id === 'orders')?.fieldMeta).toEqual([
        materialized('/orders/0/lines', 'user'),
      ]);
      expect(aiWritablePaths(view)).toEqual([]);
      // 物化的集合条目只表示结构可整体设置，不列入授权清单。
      expect(userWritablePaths(view)).toEqual([]);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: ['/orders/0/lines'] }), CAPS));
      setOk(snapshot, '/orders/0/lines', [{ year: '2024' }]);
    });
  });

  describe('I02 展开视图物化数组行的最终权限', () => {
    const metaOf = (view: InlineView): FieldMeta[] | undefined =>
      view.components.find((component) => component.id === 'items')?.fieldMeta;

    it('U6 表单的通用 writable 物化到实际行，JSON 往返后的快照与清单一致', () => {
      const definition = templateOf([
        { id: 'items', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA, writable: 'ai' },
      ]);
      const expanded = sourceFixture(definition).expand({ items: [{ amount: '1' }] }, []);
      const view = inlineView(expanded.view);
      expect(metaOf(view)).toEqual([materialized('/items/0/amount', 'ai')]);
      expect(aiWritablePaths(view)).toEqual(['/items/0/amount']);
      expect(userWritablePaths(view)).toEqual([]);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: ['/items/0/amount'] }), CAPS));
      setOk(snapshot, '/items/0/amount', '9');
      setRejected(snapshot, '/items/0/amount', 9);
    });

    it('U7 表单自带的行级元数据保留，其余行物化为默认权限', () => {
      const definition = templateOf([
        {
          id: 'items',
          type: 'Form',
          bind: '/items',
          schema: ITEMS_SCHEMA,
          fieldMeta: [field('/items/0/amount', 'none')],
        },
      ]);
      const expanded = sourceFixture(definition).expand({ items: [{ amount: '1' }, { amount: '2' }] }, []);
      const view = inlineView(expanded.view);
      // 行 0 是模板自己的声明，原样保留；行 1 是投影生成的叠加层。
      expect(metaOf(view)).toEqual([
        { path: '/items/0/amount', label: '/items/0/amount', writable: 'none' },
        materialized('/items/1/amount', 'user'),
      ]);
      expect(aiWritablePaths(view)).toEqual([]);
      expect(userWritablePaths(view)).toEqual(['/items/1/amount']);
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { protected: ['/items/1/amount'] }), CAPS));
      setOk(snapshot, '/items/1/amount', '3');
    });
  });

  describe('R501 物化元数据跟随当前数组形态', () => {
    const rows = (count: number): Record<string, string>[] => Array.from({ length: count }, () => ({ amount: '1' }));
    const itemsForm = (writable?: Writable): TemplateDefinition =>
      templateOf([
        {
          id: 'items',
          type: 'Form',
          bind: '/items',
          schema: ITEMS_SCHEMA,
          ...(writable === undefined ? {} : { writable }),
        },
      ]);
    const metaOf = (view: View): FieldMeta[] | undefined =>
      inlineView(view).components.find((component) => component.id === 'items')?.fieldMeta;

    it('R501-1 空集合物化后整体设为 500 行：同一视图配新数据仍是 500 个字段，不是 501', () => {
      const expanded = sourceFixture(itemsForm()).expand({ items: [] }, []);
      expect(metaOf(expanded.view)).toEqual([materialized('/items', 'user')]);
      const initial = expectOk(validateSnapshot(roundTripped(expanded), CAPS));
      const filled = rows(500);
      setOk(initial, '/items', filled);
      // 变更应用后，宿主用同一份视图配更新后的数据重新校验：物化的集合条目保留为精确地址，
      // 可整体改写但不再计字段；500 个行字段按 Schema 与当前数据声明，并各自带上物化的权限条目。
      const snapshot = expectOk(validateSnapshot(roundTripped(expanded, { data: { items: filled } }), CAPS));
      const meta = metaOf(snapshot.view) ?? [];
      // 按记录顺序重建：先是 500 个行叶子，最后是只作精确地址的集合条目。
      expect(meta).toHaveLength(501);
      expect(meta[500]).toEqual(materialized('/items', 'user'));
      expect(userWritablePaths(snapshot.view)).toEqual(filled.map((_, index) => `/items/${index}/amount`));
      expect(aiWritablePaths(snapshot.view)).toEqual([]);
      setOk(snapshot, '/items', rows(1));
      resetOk(snapshot, '/items');
      setOk(snapshot, '/items/499/amount', '9');
      resetOk(snapshot, '/items/0/amount');
      // 上限没有放宽：501 行仍然拒绝。
      const error = expectCode(
        validateSnapshot(roundTripped(expanded, { data: { items: rows(501) } }), CAPS),
        'LIMIT_EXCEEDED',
      );
      expect(error.data?.limit).toBe('fields');
    });

    it('R501-2 删行后被删行的地址不再声明：reset 与 set 拒绝，两个权限清单都不含它', () => {
      const expanded = sourceFixture(itemsForm('both')).expand({ items: rows(2) }, []);
      const before = expectOk(validateSnapshot(roundTripped(expanded), CAPS));
      expect(aiWritablePaths(before.view)).toEqual(['/items/0/amount', '/items/1/amount']);
      resetOk(before, '/items/1/amount');
      const after = expectOk(validateSnapshot(roundTripped(expanded, { data: { items: rows(1) } }), CAPS));
      for (const paths of [aiWritablePaths(after.view), userWritablePaths(after.view)]) {
        expect(paths).toEqual(['/items/0/amount']);
      }
      resetRejected(after, '/items/1/amount');
      setRejected(after, '/items/1/amount', '9');
      expect(metaOf(inlineView(after.view))).toEqual([materialized('/items/0/amount', 'both')]);
    });

    it('R501-3 删行后字段数随之减少：499 个对象字段加剩余一行恰好 500', () => {
      const definition = templateOf([
        { id: 'items', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA },
        formComponent('wide', { type: 'object', properties: properties('f', 499) }),
      ]);
      const expanded = sourceFixture(definition).expand({ items: rows(2), form: {} }, []);
      // 两行时超出上限；删到一行后过期条目不再计数，恰好 500。
      expectCode(validateSnapshot(roundTripped(expanded), CAPS), 'LIMIT_EXCEEDED');
      const snapshot = expectOk(
        validateSnapshot(roundTripped(expanded, { data: { items: rows(1), form: {} } }), CAPS),
      );
      setOk(snapshot, '/items/0/amount', '9');
      setOk(snapshot, '/form/f498', 'x');
    });

    it('R501-4 来源显式声明的行地址越界后同样过期：数组变短或清空', () => {
      const expanded = sourceFixture(itemsForm()).expand({ items: rows(2) }, [field('/items/amount', 'ai', '金额')]);
      const shorter = expectOk(validateSnapshot(roundTripped(expanded, { data: { items: rows(1) } }), CAPS));
      expect(aiWritablePaths(shorter.view)).toEqual(['/items/0/amount']);
      expect(userWritablePaths(shorter.view)).toEqual([]);
      resetOk(shorter, '/items/0/amount');
      resetRejected(shorter, '/items/1/amount');
      expect(metaOf(inlineView(shorter.view))).toEqual([{ path: '/items/0/amount', label: '金额', writable: 'ai' }]);
      const emptied = expectOk(validateSnapshot(roundTripped(expanded, { data: { items: [] } }), CAPS));
      expect(aiWritablePaths(emptied.view)).toEqual([]);
      resetRejected(emptied, '/items/0/amount');
      // 集合本身的绑定不依赖行：仍可整体写回。
      setOk(emptied, '/items', rows(1));
    });

    it('R501-5 来源声明的集合路径在有行后不再计字段：500 行通过，501 行拒绝', () => {
      const definition = templateOf(
        [{ id: 'orders', type: 'Form', bind: '/orders', schema: ORDERS_SCHEMA }],
        ORDERS_SCHEMA,
      );
      const expanded = sourceFixture(definition).expand(
        { orders: [] },
        [field('/orders/items/amount', 'ai', '金额')],
      );
      const orders = (count: number): Record<string, unknown>[] =>
        Array.from({ length: count }, () => ({ items: [] }));
      const snapshot = expectOk(
        validateSnapshot(roundTripped(expanded, { data: { orders: orders(500) }, protected: ['/orders'] }), CAPS),
      );
      // 集合路径仍是精确声明的地址，可整体改写；行字段按 Schema 与当前数据声明。
      setOk(snapshot, '/orders', orders(1));
      resetOk(snapshot, '/orders');
      setOk(snapshot, '/orders/499/items', [{ amount: '1' }]);
      const error = expectCode(
        validateSnapshot(roundTripped(expanded, { data: { orders: orders(501) } }), CAPS),
        'LIMIT_EXCEEDED',
      );
      expect(error.data?.limit).toBe('fields');
    });

    it('R501-6 指向已不存在行地址的保护路径被丢弃而不是拒绝', () => {
      const expanded = sourceFixture(itemsForm()).expand({ items: rows(2) }, []);
      // 删到一行：仍指向被删行的保护条目丢弃，其余保留。
      const shorter = expectOk(
        validateSnapshot(
          roundTripped(expanded, { data: { items: rows(1) }, protected: ['/items/0/amount', '/items/1/amount'] }),
          CAPS,
        ),
      );
      expect(shorter.protected).toEqual(['/items/0/amount']);
      // 清空：所有行地址都过期。
      const emptied = expectOk(
        validateSnapshot(roundTripped(expanded, { data: { items: [] }, protected: ['/items/0/amount'] }), CAPS),
      );
      expect(emptied.protected).toEqual([]);
      // 指针合法但根本不在任何声明里的路径仍然拒绝。
      const error = expectCode(
        validateSnapshot(roundTripped(expanded, { data: { items: rows(1) }, protected: ['/nope'] }), CAPS),
        'INVALID_FIELD',
      );
      expect(error.path).toBe('/protected/0');
    });
  });

  describe('F01 归一化视图按当前数组形态重建行级权限', () => {
    const rows = (count: number): Record<string, string>[] => Array.from({ length: count }, () => ({ amount: '1' }));
    const itemsForm = (writable?: Writable): TemplateDefinition =>
      templateOf([
        {
          id: 'items',
          type: 'Form',
          bind: '/items',
          schema: ITEMS_SCHEMA,
          ...(writable === undefined ? {} : { writable }),
        },
      ]);
    /** 宿主应用变更后的往返：上一份校验结果里的视图配新数据再校验，仍经 JSON 序列化。 */
    const revalidate = (previous: SurfaceSnapshot, items: unknown): SurfaceSnapshot =>
      expectOk(
        validateSnapshot(
          JSON.parse(
            JSON.stringify(snapshotRaw(previous.view, { items }, { actions: previous.actions, origin: previous.origin })),
          ),
          CAPS,
        ),
      );

    it('空 → 1 行 → 2 行 → 1 行：清单跟随当前行叶子，非空集合路径不列入', () => {
      const expanded = sourceFixture(itemsForm('both')).expand({ items: [] }, []);
      const initial = expectOk(validateSnapshot(roundTripped(expanded), CAPS));
      // 空集合的物化条目只表示结构可整体设置，不列入授权清单。
      expect(aiWritablePaths(initial.view)).toEqual([]);
      expect(userWritablePaths(initial.view)).toEqual([]);
      setOk(initial, '/items', rows(1));
      let snapshot = revalidate(initial, rows(1));
      for (const paths of [aiWritablePaths(snapshot.view), userWritablePaths(snapshot.view)]) {
        expect(paths).toEqual(['/items/0/amount']);
      }
      setOk(snapshot, '/items/0/amount', '9');
      setOk(snapshot, '/items', rows(2));
      snapshot = revalidate(snapshot, rows(2));
      for (const paths of [aiWritablePaths(snapshot.view), userWritablePaths(snapshot.view)]) {
        expect(paths).toEqual(['/items/0/amount', '/items/1/amount']);
      }
      setOk(snapshot, '/items/1/amount', '9');
      snapshot = revalidate(snapshot, rows(1));
      for (const paths of [aiWritablePaths(snapshot.view), userWritablePaths(snapshot.view)]) {
        expect(paths).toEqual(['/items/0/amount']);
      }
      setOk(snapshot, '/items/0/amount', '9');
      resetRejected(snapshot, '/items/1/amount');
      setRejected(snapshot, '/items/1/amount', '9');
    });

    it('表单 writable 为 none 且没有来源条目时，新增行不列入任何清单', () => {
      const expanded = sourceFixture(itemsForm('none')).expand({ items: [] }, []);
      const initial = expectOk(validateSnapshot(roundTripped(expanded), CAPS));
      const snapshot = revalidate(initial, rows(1));
      expect(aiWritablePaths(snapshot.view)).toEqual([]);
      expect(userWritablePaths(snapshot.view)).toEqual([]);
    });

    it('表单没有声明 writable 时，新增行按默认权限列入人工清单', () => {
      const expanded = sourceFixture(itemsForm()).expand({ items: [] }, []);
      const initial = expectOk(validateSnapshot(roundTripped(expanded), CAPS));
      const snapshot = revalidate(initial, rows(1));
      expect(aiWritablePaths(snapshot.view)).toEqual([]);
      expect(userWritablePaths(snapshot.view)).toEqual(['/items/0/amount']);
    });
  });

  describe('F02 只有数字段确实是行号时才丢弃保护', () => {
    it('缺值对象下的数字属性保留保护，缺值数组下的真实行号丢弃保护', () => {
      const schema = {
        type: 'object',
        properties: {
          summary: { type: 'object', properties: { '2024': { type: 'string' } } },
          lines: { type: 'array', items: { type: 'object', properties: { amount: { type: 'string' } } } },
        },
      };
      const snapshot = expectOk(
        validateSnapshot(
          snapshotRaw(stackView([formComponent('form', schema)]), { form: {} }, {
            protected: ['/form/summary/2024', '/form/lines/0/amount'],
          }),
          CAPS,
        ),
      );
      expect(snapshot.protected).toEqual(['/form/summary/2024']);
      // 缺值对象的数字属性仍是可写回的缺值字段；缺值数组的行地址没有声明。
      resetOk(snapshot, '/form/summary/2024');
      resetRejected(snapshot, '/form/lines/0/amount');
    });

    it('没有 Schema 可据以判断容器类型时，条目与保护都保守保留', () => {
      const entry = field('/form/summary/2024', 'user');
      const definition = stackView([formComponent('form', {}, [entry])]);
      const snapshot = expectOk(
        validateSnapshot(snapshotRaw(definition, { form: {} }, { protected: ['/form/summary/2024'] }), CAPS),
      );
      expect(snapshot.protected).toEqual(['/form/summary/2024']);
      resetOk(snapshot, '/form/summary/2024');
    });

    it('复合路径走完才判定：数字属性照常前进，其后声明的数组行号越界才过期', () => {
      const schema = {
        type: 'object',
        properties: {
          summary: {
            type: 'object',
            properties: {
              '2024': {
                type: 'object',
                properties: {
                  lines: { type: 'array', items: { type: 'object', properties: { amount: { type: 'string' } } } },
                  total: { type: 'string' },
                },
              },
            },
          },
        },
      };
      const path = '/form/summary/2024/lines/0/amount';
      const total = '/form/summary/2024/total';
      const form = formComponent('form', schema, [field(path, 'ai')]);
      // 数据缺少 summary：lines 是声明的数组却没有行，行号 0 越界，保护与条目都过期；
      // 同一条路径上的数字对象属性只是缺值字段，保护保留。
      const missing = expectOk(
        validateSnapshot(snapshotRaw(stackView([form]), { form: {} }, { protected: [path, total] }), CAPS),
      );
      expect(missing.protected).toEqual([total]);
      expect(aiWritablePaths(missing.view)).toEqual([]);
      resetRejected(missing, path);
      resetOk(missing, total);
      // 数据里 lines 实际有一行：保护与条目都保留。
      const present = expectOk(
        validateSnapshot(
          snapshotRaw(stackView([form]), { form: { summary: { '2024': { lines: [{ amount: '1' }] } } } }, { protected: [path] }),
          CAPS,
        ),
      );
      expect(present.protected).toEqual([path]);
      expect(aiWritablePaths(present.view)).toEqual([path]);
      resetOk(present, path);
    });

    it('容器类型先读显式 type：带 properties 的数组仍丢弃行保护，带 items 的对象仍保留数字属性保护', () => {
      const schema = {
        type: 'object',
        properties: {
          lines: { type: 'array', properties: {}, items: { type: 'object', properties: { amount: { type: 'string' } } } },
          summary: {
            type: 'object',
            items: { type: 'object', properties: { amount: { type: 'string' } } },
            properties: { '2024': { type: 'string' } },
          },
        },
      };
      const form = formComponent('form', schema);
      // 两者都缺失：数组没有任何行，行保护丢弃；对象上的数字属性只是缺值字段，保护保留。
      const missing = expectOk(
        validateSnapshot(
          snapshotRaw(stackView([form]), { form: {} }, { protected: ['/form/lines/0/amount', '/form/summary/2024'] }),
          CAPS,
        ),
      );
      expect(missing.protected).toEqual(['/form/summary/2024']);
      resetRejected(missing, '/form/lines/0/amount');
      resetOk(missing, '/form/summary/2024');
      // 数组实际有一行：保护保留。
      const present = expectOk(
        validateSnapshot(
          snapshotRaw(stackView([form]), { form: { lines: [{ amount: '1' }] } }, { protected: ['/form/lines/0/amount'] }),
          CAPS,
        ),
      );
      expect(present.protected).toEqual(['/form/lines/0/amount']);
      resetOk(present, '/form/lines/0/amount');
    });
  });

  describe('F05 容器节点必须显式声明类型', () => {
    const amount = { type: 'string' };
    const row = { type: 'object', properties: { amount } };
    /** 不合规的 Schema 形态；suffix 是不合规节点在错误路径里的结尾。 */
    const invalid: { name: string; schema: Record<string, unknown>; suffix: string }[] = [
      {
        name: '同时有 properties 与 items 而没有 type',
        schema: { properties: { '2024': amount }, items: row },
        suffix: '/schema',
      },
      { name: '只有 properties 而没有 type', schema: { properties: { amount } }, suffix: '/schema' },
      { name: '只有 items 而没有 type', schema: { items: row }, suffix: '/schema' },
      { name: 'type 为 string 却带 properties', schema: { type: 'string', properties: { amount } }, suffix: '/schema' },
      {
        name: '嵌套节点没有 type',
        schema: { type: 'object', properties: { summary: { properties: { '2024': amount } } } },
        suffix: '/schema/properties/summary',
      },
    ];
    /** 所有接收 Schema 的入口共用同一判定。 */
    const entries: { name: string; run: (schema: Record<string, unknown>) => Result<unknown> }[] = [
      {
        name: '模板登记',
        run: (schema) => createSourceRegistry().register(templateOf([formComponent('form', schema)])),
      },
      {
        name: '签发',
        run: (schema) =>
          sourceFixture(templateOf([formComponent('form', { type: 'object' })])).issue({ form: {} }, [], schema),
      },
      {
        name: '模型内联',
        run: (schema) =>
          validateIntent(
            {
              kind: 'present',
              title: '标题',
              summary: '摘要',
              view: stackView([formComponent('form', schema)]),
              data: { form: {} },
            },
            CAPS,
          ),
      },
      {
        name: '宿主快照',
        run: (schema) => validateSnapshot(snapshotRaw(stackView([formComponent('form', schema)]), { form: {} }), CAPS),
      },
    ];

    it.each(entries)('$name：带 properties 或 items 的节点必须显式声明 type', ({ run }) => {
      for (const { name, schema, suffix } of invalid) {
        const error = expectErr(run(schema));
        expect(error.code, name).toBe('INVALID_FIELD');
        expect(error.path?.endsWith(suffix), `${name}：${String(error.path)}`).toBe(true);
      }
      // 显式类型优先于同时出现的另一组关键字，仍然合法。
      expect(run({ type: 'object', items: row, properties: { amount } }).ok).toBe(true);
      expect(run({ type: 'array', properties: {}, items: row }).ok).toBe(true);
      expect(run({}).ok).toBe(true);
    });

    it('F05 原场景：缺省 type 的双关键字节点在入口拒绝，没有任何保护路径被静默丢弃', () => {
      const schema = { type: 'object', properties: { summary: { properties: { '2024': amount }, items: row } } };
      const result = validateSnapshot(
        snapshotRaw(stackView([formComponent('form', schema)]), { form: {} }, { protected: ['/form/summary/2024'] }),
        CAPS,
      );
      // 整份输入因 Schema 节点被拒，而不是返回一份少了保护的快照。
      const error = expectErr(result);
      expect(error.code).toBe('INVALID_FIELD');
      expect(error.path).toBe('/view/components/form/schema/properties/summary');
    });

    it('一致性矩阵：字段枚举声明的路径与过期判定保留的保护路径互不矛盾', () => {
      const candidates = ['/form/x', '/form/x/2024', '/form/x/2024/amount', '/form/x/0/amount'];
      const dataValues: { name: string; value: unknown }[] = [
        { name: '数组', value: [{ amount: '1' }] },
        { name: '对象', value: { '2024': 'y', amount: 'z' } },
        { name: '缺失', value: undefined },
        { name: 'null', value: null },
        { name: '标量', value: 'text' },
      ];
      let checked = 0;
      for (const type of ['array', 'object', 'string', undefined] as const) {
        for (const withProperties of [false, true]) {
          for (const withItems of [false, true]) {
            const node = {
              ...(type === undefined ? {} : { type }),
              ...(withProperties ? { properties: { '2024': amount } } : {}),
              ...(withItems ? { items: row } : {}),
            };
            const schema = { type: 'object', properties: { x: node } };
            const label = `type=${String(type)} properties=${withProperties} items=${withItems}`;
            if ((withProperties || withItems) && type !== 'array' && type !== 'object') {
              // 非法组合：没有显式容器类型的节点已在入口被拒绝。
              const error = expectErr(
                validateSnapshot(snapshotRaw(stackView([formComponent('form', schema)]), { form: {} }), CAPS),
              );
              expect(error.code, label).toBe('INVALID_FIELD');
              expect(error.path, label).toBe('/view/components/form/schema/properties/x');
              continue;
            }
            for (const data of dataValues) {
              const tag = `${label} 数据=${data.name}`;
              const view = stackView([formComponent('form', schema)]);
              const formData = data.value === undefined ? {} : { x: data.value };
              const base = expectOk(validateSnapshot(snapshotRaw(view, { form: formData }), CAPS));
              // 字段枚举声明的路径集合：对候选地址做 reset，只看声明不看现值。
              const declared = new Set(candidates.filter((path) => validateChanges([{ op: 'reset', path }], base).ok));
              // 节点的容器类型：数据里有容器按实际类型，否则按显式 type。
              const kind =
                Array.isArray(data.value)
                  ? 'array'
                  : typeof data.value === 'object' && data.value !== null
                    ? 'object'
                    : type === 'array' || type === 'object'
                      ? type
                      : undefined;
              for (const path of candidates) {
                const result = validateSnapshot(snapshotRaw(view, { form: formData }, { protected: [path] }), CAPS);
                const retained = result.ok && result.value.protected?.includes(path) === true;
                const dropped = result.ok && !retained;
                // 声明了的路径不被丢弃；留下来的保护一定有声明。
                expect(retained, `${tag} ${path}`).toBe(declared.has(path));
                const rowIndex = path === candidates[0] ? undefined : Number(path.split('/')[3]);
                if (!declared.has(path) && kind !== 'array') {
                  // 不是数组的容器：数字段是属性名，未声明的保护被拒绝而不是静默丢弃。
                  expect(dropped, `${tag} ${path}`).toBe(false);
                }
                if (
                  !declared.has(path) &&
                  kind === 'array' &&
                  rowIndex !== undefined &&
                  (!Array.isArray(data.value) || rowIndex >= data.value.length)
                ) {
                  // 数组上不存在的行：保护必须过期丢弃，而不是以未声明拒绝整份快照。
                  expect(dropped, `${tag} ${path}`).toBe(true);
                }
                checked += 1;
              }
            }
          }
        }
      }
      expect(checked).toBeGreaterThan(100);
    });
  });

  describe('F06 表单数据 Schema 规则只作用于 Form 组件', () => {
    /** 与会被 F05 拒绝的 Form Schema 同形的对象：带 properties 而没有显式 type。 */
    const sameShape = { properties: { note: { type: 'string' } } };
    /** 非 Form 的对象扩展：同形之外还带子集外的关键字——它不进受限子集校验，内容原样保留。 */
    const extension = { ...sameShape, 'x-renderer': { grid: [1, 2] }, additionalProperties: false };
    const NON_OBJECTS: { name: string; schema: unknown }[] = [
      { name: '数字', schema: 7 },
      { name: '数组', schema: [] },
      { name: 'null', schema: null },
    ];
    const ISSUED_SCHEMA = { type: 'object', properties: { amount: { type: 'string' } } };
    const compileSchema = () => new Ajv2020({ strict: false, allErrors: true }).compile(readSchema());

    /** 由组件清单组装的模型内联展示意图。 */
    const present = (children: Component[], data: Record<string, unknown>): Record<string, unknown> => ({
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view: stackView(children),
      data,
    });

    /** 模板登记、模型内联、宿主快照与发布 Schema 四路同判：都拒绝，路径指向第一个组件的 schema。 */
    function expectSchemaRejected(children: Component[], data: Record<string, unknown>, label: string): void {
      const id = children[0]?.id ?? '';
      const registered = expectErr(createSourceRegistry().register(templateOf(children)));
      expect(registered.code, `${label}（模板登记）`).toBe('INVALID_FIELD');
      expect(registered.path, `${label}（模板登记）`).toBe(`/components/${id}/schema`);
      const view = stackView(children);
      const results: [string, Result<unknown>][] = [
        ['模型内联', validateIntent(present(children, data), CAPS)],
        ['宿主快照', validateSnapshot(snapshotRaw(view, data), CAPS)],
      ];
      for (const [entry, result] of results) {
        const error = expectErr(result);
        expect(error.code, `${label}（${entry}）`).toBe('INVALID_FIELD');
        expect(error.path, `${label}（${entry}）`).toBe(`/view/components/${id}/schema`);
      }
      const validate = compileSchema();
      expect(validate(present(children, data)), `${label}（发布 Schema 内联）`).toBe(false);
      expect(validate(snapshotRaw(view, data)), `${label}（发布 Schema 快照）`).toBe(false);
    }

    /** 四路同判：都通过；两个校验入口返回的视图里，第一个组件的 schema 原样保留。 */
    function expectSchemaAccepted(children: Component[], data: Record<string, unknown>, label: string): void {
      const id = children[0]?.id ?? '';
      expect(createSourceRegistry().register(templateOf(children)).ok, `${label}（模板登记）`).toBe(true);
      const intent = expectOk(validateIntent(present(children, data), CAPS));
      if (intent.kind !== 'present') {
        throw new Error('期望展示意图');
      }
      const view = stackView(children);
      const snapshot = expectOk(validateSnapshot(snapshotRaw(view, data), CAPS));
      for (const [entry, result] of [
        ['模型内联', intent.view],
        ['宿主快照', snapshot.view],
      ] as const) {
        const component = inlineView(result).components.find((candidate) => candidate.id === id);
        expect(component?.schema, `${label}（${entry}）`).toEqual(extension);
      }
      const validate = compileSchema();
      expect(validate(present(children, data)), `${label}（发布 Schema 内联）`).toBe(true);
      expect(validate(snapshotRaw(view, data)), `${label}（发布 Schema 快照）`).toBe(true);
    }

    it('非表单对象扩展不触发 F05', () => {
      expectSchemaAccepted([{ id: 'text', type: 'Text', schema: extension }], {}, 'Text');
      expectSchemaAccepted(
        [
          {
            id: 'period',
            type: 'Choice',
            bind: '/period',
            options: [
              { value: '7d', label: '近七天' },
              { value: '30d', label: '近三十天' },
            ],
            schema: extension,
          },
        ],
        { period: '7d' },
        'Choice',
      );
    });

    it('非表单的 schema 不是对象时拒绝并指向该组件的 schema', () => {
      for (const { name, schema } of NON_OBJECTS) {
        expectSchemaRejected([{ id: 'text', type: 'Text', schema }], {}, `Text 的 schema 为${name}`);
      }
    });

    it('被能力裁剪的叶子同样不能带非对象 schema', () => {
      // 宿主支持根 Stack、不支持 Text：带合法对象扩展的 Text 叶子按既有规则降级，被裁剪而不是拒绝。
      const caps: Capabilities = { ...CAPS, components: CAPS.components.filter((type) => type !== 'Text') };
      const intent = expectOk(validateIntent(present([{ id: 'text', type: 'Text', schema: extension }], {}), caps));
      if (intent.kind !== 'present') {
        throw new Error('期望展示意图');
      }
      expect(inlineView(intent.view).components.map((component) => component.id)).toEqual(['root']);
      const snapshot = expectOk(validateSnapshot(snapshotRaw(stackView([{ id: 'text', type: 'Text', schema: extension }]), {}), caps));
      expect(inlineView(snapshot.view).components.map((component) => component.id)).toEqual(['root']);
      expect(snapshot.dropped).toEqual(['text']);
      // 非对象 schema 不能借裁剪静默丢弃：两个入口都拒绝并指向该叶子。
      for (const { name, schema } of NON_OBJECTS) {
        const leaf: Component = { id: 'text', type: 'Text', schema };
        const results: [string, Result<unknown>][] = [
          ['模型内联', validateIntent(present([leaf], {}), caps)],
          ['宿主快照', validateSnapshot(snapshotRaw(stackView([leaf]), {}), caps)],
        ];
        for (const [entry, result] of results) {
          const error = expectErr(result);
          expect(error.code, `Text 的 schema 为${name}（${entry}）`).toBe('INVALID_FIELD');
          expect(error.path, `Text 的 schema 为${name}（${entry}）`).toBe('/view/components/text/schema');
        }
      }
    });

    it('非表单的对象扩展不产生字段声明', () => {
      const view = stackView([{ id: 'text', type: 'Text', bind: '/form', schema: extension }]);
      const data = { form: { note: 'x' } };
      const snapshot = expectOk(validateSnapshot(snapshotRaw(view, data), CAPS));
      expect(aiWritablePaths(snapshot.view)).toEqual([]);
      expect(userWritablePaths(snapshot.view)).toEqual([]);
      resetRejected(snapshot, '/form/note');
      const protectedError = expectCode(
        validateSnapshot(snapshotRaw(view, data, { protected: ['/form/note'] }), CAPS),
        'INVALID_FIELD',
      );
      expect(protectedError.path).toBe('/protected/0');
    });

    it('表单的同形对象仍按 F05 拒绝', () => {
      expectSchemaRejected([formComponent('form', sameShape)], { form: {} }, 'Form');
    });

    it('没有自带 Schema 的 Form 仍继承签发规则', () => {
      const form: Component = { id: 'form', type: 'Form', bind: '/form' };
      const expanded = sourceFixture(templateOf([form])).expand(
        { form: { amount: '1' } },
        [field('/form/amount', 'both', '金额')],
        ISSUED_SCHEMA,
      );
      const inherited = inlineView(expanded.view).components.find((component) => component.id === 'form');
      expect(inherited?.schema).toEqual(ISSUED_SCHEMA);
      // 展开结果组装成快照后校验器与发布 Schema 都通过；发布 Schema 不强制 Form 自带规则。
      const snapshot = expandedRaw(expanded);
      expect(validateSnapshot(snapshot, CAPS).ok).toBe(true);
      const validate = compileSchema();
      expect(validate(snapshot)).toBe(true);
      expect(validate(present([form], { form: {} }))).toBe(true);
    });
  });

  describe('A02 模型内联不得申请业务动作', () => {
    /** 带业务动作 commit 的内联视图；CAPS 声明了同名能力。 */
    const TOOL_VIEW: Record<string, unknown> = {
      modes: ['inline'],
      root: 'root',
      components: [
        { id: 'root', type: 'Stack', children: ['commit'] },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [{ id: 'commit', kind: 'tool' }],
    };
    const present = (view: Record<string, unknown>): Record<string, unknown> => ({
      kind: 'present',
      title: '标题',
      summary: '摘要',
      view,
      data: {},
    });
    const compileSchema = () => new Ajv2020({ strict: false, allErrors: true }).compile(readSchema());

    it('已声明能力也不能内联申请 tool', () => {
      expect(CAPS.actions).toContain('commit');
      const intent = present(TOOL_VIEW);
      for (const [entry, result] of [
        ['对象入口', validateIntent(intent, CAPS)],
        ['文本入口', validateIntentText(JSON.stringify(intent), CAPS)],
      ] as const) {
        const error = expectErr(result);
        expect(error.code, entry).toBe('ACTION_UNAVAILABLE');
        expect(error.path, entry).toBe('/view/actions/0/id');
      }
      // local 与 agent 仍可内联申请，发布 Schema 照常接受。
      for (const kind of ['local', 'agent'] as const) {
        const requested = present({ ...TOOL_VIEW, actions: [{ id: 'commit', kind }] });
        expect(validateIntent(requested, CAPS).ok, kind).toBe(true);
        expect(compileSchema()(requested), kind).toBe(true);
      }
      // 发布 Schema 只在内联 present 分支收窄 kind。
      expect(compileSchema()(intent)).toBe(false);
    });

    it('同 ID 的合规模板快照通过、能力缺失仍拒绝', () => {
      // 登记与签发的能力检查不变：业务动作 commit 照常登记、签发并展开。
      const snapshot = expandedRaw(sourceFixture(templateOf([])).expand({}, []));
      expect(inlineView(snapshot.view as View).actions).toEqual([{ id: 'commit', kind: 'tool' }]);
      expect(validateSnapshot(snapshot, CAPS).ok).toBe(true);
      expect(compileSchema()(snapshot)).toBe(true);
      // 能力缺失：宿主快照同样拒绝，路径与模型内联一致。
      const error = expectCode(validateSnapshot(snapshot, { ...CAPS, actions: ['analyze'] }), 'ACTION_UNAVAILABLE');
      expect(error.path).toBe('/view/actions/0/id');
    });

    it('根 Schema 拒绝混装的 tool present，合法 tool 快照照常通过', () => {
      // 不带意图判别字段的合规模板 tool 快照通过。
      const snapshot = expandedRaw(sourceFixture(templateOf([])).expand({}, []));
      const validate = compileSchema();
      expect(validate(snapshot)).toBe(true);
      // 同一份快照再带意图判别字段 kind：意图分支因 tool 不匹配，快照分支也不得收编。
      for (const kind of ['present', 'update', 'close'] as const) {
        expect(validate({ ...snapshot, kind }), kind).toBe(false);
      }
    });

    /** 声明了业务动作 commit 的快照原文；来源标记由各用例按需叠加。 */
    const TOOL_SNAPSHOT: Record<string, unknown> = {
      view: TOOL_VIEW,
      data: {},
      actions: [{ id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true }],
    };
    const withOrigin = (raw: Record<string, unknown>, origin: Record<string, unknown>): Record<string, unknown> => ({
      ...raw,
      origin,
    });

    it('快照声明 tool 动作时必须标明 template 来源', () => {
      const validate = compileSchema();
      // 模板卡快照标明来源后通过；标记随快照保留，保存的结果原样重读仍然通过。
      const marked = withOrigin(snapshotWith(TOOL_SNAPSHOT), { actionSource: 'template', templateFingerprint: 'abc' });
      const accepted = expectOk(validateSnapshot(marked, CAPS));
      expect(accepted.origin).toEqual({ actionSource: 'template', templateFingerprint: 'abc' });
      expect(validateSnapshot(JSON.parse(JSON.stringify(accepted)), CAPS).ok).toBe(true);
      expect(validate(marked)).toBe(true);
      // 旧的带 tool 快照没有豁免：缺失或 model 一律拒绝，路径与模型内联一致。
      for (const [entry, raw] of [
        ['缺失', snapshotWith(TOOL_SNAPSHOT)],
        ['model', withOrigin(snapshotWith(TOOL_SNAPSHOT), { actionSource: 'model' })],
        ['只有指纹与版本', withOrigin(snapshotWith(TOOL_SNAPSHOT), { templateFingerprint: 'abc' })],
      ] as const) {
        const error = expectCode(validateSnapshot(raw, CAPS), 'ACTION_UNAVAILABLE');
        expect(error.path, entry).toBe('/view/actions/0/id');
        expect(validate(raw), entry).toBe(false);
      }
      // 取值非法是字段错误，指向标记本身。
      const invalid = withOrigin(snapshotWith(TOOL_SNAPSHOT), { actionSource: 'host' });
      expect(expectCode(validateSnapshot(invalid, CAPS), 'INVALID_FIELD').path).toBe('/origin/actionSource');
      expect(validate(invalid)).toBe(false);
    });

    it('视图里的 tool 动作与顶层 tool 描述符都算作业务动作声明', () => {
      // 视图动作是 tool：即使顶层没有对应的有效描述符，也要标明来源。
      const viewOnly = snapshotWith({ ...TOOL_SNAPSHOT, actions: [] });
      expect(expectCode(validateSnapshot(viewOnly, CAPS), 'ACTION_UNAVAILABLE').path).toBe('/view/actions/0/id');
      const sourced = withOrigin(viewOnly, { actionSource: 'template' });
      expect(validateSnapshot(sourced, CAPS).ok).toBe(true);
      expect(compileSchema()(sourced)).toBe(true);
      // 顶层描述符是 tool：不能凭标明来源就把视图里的 local 动作改成 tool。
      const smuggled = withOrigin(
        snapshotWith({ ...TOOL_SNAPSHOT, view: { ...TOOL_VIEW, actions: [{ id: 'commit', kind: 'local' }] } }),
        { actionSource: 'template' },
      );
      const error = expectCode(validateSnapshot(smuggled, CAPS), 'INVALID_FIELD');
      expect(error.path).toBe('/actions/0/kind');
    });

    it('不带 tool 动作的快照不要求来源标记', () => {
      const validate = compileSchema();
      const plain = expectOk(validateSnapshot(snapshotWith(), CAPS));
      expect(plain.origin).toBeUndefined();
      expect(validate(snapshotWith())).toBe(true);
      // 带了标记也不改变结果，标记原样保留。
      for (const actionSource of ['model', 'template'] as const) {
        const raw = withOrigin(snapshotWith(), { actionSource });
        expect(expectOk(validateSnapshot(raw, CAPS)).origin, actionSource).toEqual({ actionSource });
        expect(validate(raw), actionSource).toBe(true);
      }
    });

    it('模型意图不能自带来源标记，更新意图不能携带动作清单', () => {
      const validate = compileSchema();
      // 意图里带上快照专用的 origin：按混装拒绝，模型无法靠自称模板来源绕过。
      const disguised = { ...present(TOOL_VIEW), origin: { actionSource: 'template' } };
      expect(expectCode(validateIntent(disguised, CAPS), 'INVALID_FIELD').path).toBe('/origin');
      expect(validate(disguised)).toBe(false);
      // 更新意图不能新增或改成 tool 动作：动作清单是快照专用字段。
      const update = {
        kind: 'update',
        surfaceId: 'sf_7n2',
        baseRevision: 1,
        changes: [{ op: 'set', path: '/period', value: '30d' }],
      };
      expect(validateIntent(update, CAPS).ok).toBe(true);
      expect(validate(update)).toBe(true);
      const withActions = { ...update, actions: TOOL_SNAPSHOT.actions };
      expect(expectCode(validateIntent(withActions, CAPS), 'INVALID_FIELD').path).toBe('/actions');
      expect(validate(withActions)).toBe(false);
    });
  });

  describe('根分派按专用字段互斥', () => {
    /** 两边共用的顶层字段：意图与快照都可以带。 */
    const SHARED_FIELDS = ['surfaceId', 'title', 'summary', 'view', 'data'];
    const defs = readSchema().$defs as {
      intent: { properties: Record<string, unknown>; not?: { anyOf?: { required: string[] }[] } };
      snapshot: { properties: Record<string, unknown>; not?: { anyOf?: { required: string[] }[] } };
    };
    /** 快照专用字段：snapshot 定义里除去两边共用字段之外的字段；意图专用字段同理来自 intent 定义。 */
    const SNAPSHOT_ONLY = Object.keys(defs.snapshot.properties).filter((field) => !SHARED_FIELDS.includes(field));
    const INTENT_ONLY = Object.keys(defs.intent.properties).filter((field) => !SHARED_FIELDS.includes(field));
    /** 发布 Schema 在两类定义上实际排除的顶层字段。 */
    const EXCLUDED = {
      intent: (defs.intent.not?.anyOf ?? []).map((item) => item.required[0] ?? ''),
      snapshot: (defs.snapshot.not?.anyOf ?? []).map((item) => item.required[0] ?? ''),
    };
    /** 各字段可被接受的最小值；互斥只看字段是否存在，不看取值。 */
    const SAMPLE: Record<string, unknown> = {
      protocol: 'iui/1.0',
      catalog: 'base/1',
      revision: 1,
      status: 'open',
      actions: [],
      validation: { dataRevision: 1, templateFingerprint: 'abc', sourceVersion: 'v1', ruleVersion: 'r1', issues: [] },
      receipts: [],
      protected: [],
      origin: { templateFingerprint: 'abc', sourceVersion: 'v1' },
      dropped: [],
      kind: 'present',
      sourceRef: 'src_a9f',
      baseRevision: 1,
      changes: [{ op: 'set', path: '/period', value: '30d' }],
      reason: '已完成',
    };
    const PURE_INTENTS: Record<string, Record<string, unknown>> = {
      内联展示: {
        kind: 'present',
        title: '标题',
        summary: '摘要',
        view: { modes: ['inline'], root: 'root', components: [{ id: 'root', type: 'Stack', children: [] }], actions: [] },
        data: {},
      },
      模板展示: {
        kind: 'present',
        title: '标题',
        summary: '摘要',
        view: { modes: ['inline'], template: 'review@3' },
        sourceRef: 'src_a9f',
      },
      更新: { kind: 'update', surfaceId: 'sf_7n2', baseRevision: 1, changes: SAMPLE.changes },
      关闭: { kind: 'close', surfaceId: 'sf_7n2', baseRevision: 1, reason: '已完成' },
    };
    const pureSnapshots = (): Record<string, Record<string, unknown>> => ({
      'agent 快照': snapshotWith(),
      'tool 快照': expandedRaw(sourceFixture(templateOf([])).expand({}, [])),
    });
    const compileSchema = () => new Ajv2020({ strict: false, allErrors: true }).compile(readSchema());

    it('发布 Schema 的排除清单由对方定义推导，意图与快照对称互斥', () => {
      expect(SNAPSHOT_ONLY).toEqual([
        'protocol',
        'catalog',
        'revision',
        'status',
        'actions',
        'validation',
        'receipts',
        'protected',
        'origin',
        'dropped',
      ]);
      expect(INTENT_ONLY).toEqual(['kind', 'sourceRef', 'baseRevision', 'changes', 'reason']);
      expect(EXCLUDED.intent).toEqual(SNAPSHOT_ONLY);
      expect(EXCLUDED.snapshot).toEqual(INTENT_ONLY);
    });

    it('混装的 present 快照在发布 Schema 与校验器两个入口都被拒绝', () => {
      const validate = compileSchema();
      for (const [name, pure] of Object.entries(pureSnapshots())) {
        const mixed = { ...pure, kind: 'present' };
        expect(validate(mixed), `${name}（发布 Schema）`).toBe(false);
        expect(expectCode(validateSnapshot(mixed, CAPS), 'INVALID_FIELD').path, `${name}（宿主快照）`).toBe('/kind');
        expect(expectCode(validateIntent(mixed, CAPS), 'INVALID_FIELD').path, `${name}（模型内联）`).toBe('/protocol');
        expect(validateIntentText(JSON.stringify(mixed), CAPS).ok, `${name}（文本入口）`).toBe(false);
      }
    });

    it('快照带齐更新或关闭的必填字段同样被拒绝', () => {
      const validate = compileSchema();
      for (const [name, pure] of Object.entries(pureSnapshots())) {
        for (const kind of ['update', 'close']) {
          const mixed = { ...pure, kind, surfaceId: 'sf_7n2', baseRevision: 1, changes: SAMPLE.changes, reason: '已完成' };
          const label = `${name} 带 ${kind}`;
          expect(validate(mixed), `${label}（发布 Schema）`).toBe(false);
          expect(expectCode(validateSnapshot(mixed, CAPS), 'INVALID_FIELD').path, `${label}（宿主快照）`).toBe('/kind');
          expect(validateIntent(mixed, CAPS).ok, `${label}（模型内联）`).toBe(false);
        }
      }
    });

    it('意图带任一快照专用字段在发布 Schema 与校验器都被拒绝', () => {
      const validate = compileSchema();
      for (const [name, pure] of Object.entries(PURE_INTENTS)) {
        for (const field of SNAPSHOT_ONLY) {
          const mixed = { ...pure, [field]: SAMPLE[field] };
          const label = `${name} 带 ${field}`;
          expect(validate(mixed), `${label}（发布 Schema）`).toBe(false);
          expect(expectCode(validateIntent(mixed, CAPS), 'INVALID_FIELD').path, label).toBe(`/${field}`);
        }
      }
    });

    it('快照带任一意图专用字段在发布 Schema 与校验器都被拒绝', () => {
      const validate = compileSchema();
      for (const [name, pure] of Object.entries(pureSnapshots())) {
        for (const field of INTENT_ONLY) {
          const mixed = { ...pure, [field]: SAMPLE[field] };
          const label = `${name} 带 ${field}`;
          expect(validate(mixed), `${label}（发布 Schema）`).toBe(false);
          expect(expectCode(validateSnapshot(mixed, CAPS), 'INVALID_FIELD').path, label).toBe(`/${field}`);
        }
      }
    });

    it('纯意图与纯快照照常通过', () => {
      const validate = compileSchema();
      for (const [name, pure] of Object.entries(PURE_INTENTS)) {
        expect(validate(pure), `${name}（发布 Schema）`).toBe(true);
        expect(validateIntent(pure, CAPS).ok, `${name}（校验器）`).toBe(true);
      }
      for (const [name, pure] of Object.entries(pureSnapshots())) {
        expect(validate(pure), `${name}（发布 Schema）`).toBe(true);
        expect(validateSnapshot(pure, CAPS).ok, `${name}（校验器）`).toBe(true);
      }
    });

    it('未知版本的快照先判定版本，不被当前版的专用字段清单定性', () => {
      const unknowns: Record<string, Record<string, unknown>> = {
        未知主版本: snapshotWith({ protocol: 'iui/2.0' }),
        未知目录版本: snapshotWith({ catalog: 'base/2' }),
      };
      for (const [name, unknown] of Object.entries(unknowns)) {
        for (const field of INTENT_ONLY) {
          const label = `${name} 带 ${field}`;
          const error = expectErr(validateSnapshot({ ...unknown, [field]: SAMPLE[field] }, CAPS));
          expect(error.code, label).toBe('UNSUPPORTED_VERSION');
          expect(error.safeSummary, label).toEqual({ title: '选择对比范围', summary: '选择时间范围后继续分析。' });
        }
      }
    });
  });

  describe('F03 记录清空后同样归一化', () => {
    /** 用上一份校验结果里的视图配新数据再做一次快照校验，仍经 JSON 序列化。 */
    const revalidate = (previous: SurfaceSnapshot, items: unknown[]): SurfaceSnapshot =>
      expectOk(
        validateSnapshot(
          JSON.parse(
            JSON.stringify(snapshotRaw(previous.view, { items }, { actions: previous.actions, origin: previous.origin })),
          ),
          CAPS,
        ),
      );
    const metaOf = (snapshot: SurfaceSnapshot): FieldMeta[] | undefined =>
      inlineView(snapshot.view).components.find((component) => component.id === 'items')?.fieldMeta;

    it('无 Schema 表单的显式行条目在数组清空后移出输出视图，清单与变更判定一致', () => {
      const first = expectOk(
        validateSnapshot(
          snapshotRaw(
            stackView([{ id: 'items', type: 'Form', bind: '/items', fieldMeta: [field('/items/0/amount', 'ai')] }]),
            { items: [{ amount: '1' }] },
          ),
          CAPS,
        ),
      );
      expect(aiWritablePaths(first.view)).toEqual(['/items/0/amount']);
      setOk(first, '/items', []);
      const cleared = revalidate(first, []);
      expect(metaOf(cleared)).toEqual([]);
      expect(aiWritablePaths(cleared.view)).toEqual([]);
      expect(userWritablePaths(cleared.view)).toEqual([]);
      setRejected(cleared, '/items/0/amount', '9');
      resetRejected(cleared, '/items/0/amount');
    });

    it('带行 Schema 的表单清空后只剩集合条目，清单为空', () => {
      const definition = templateOf([
        { id: 'items', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA, writable: 'both' },
      ]);
      const expanded = sourceFixture(definition).expand({ items: [] }, []);
      const empty = expectOk(validateSnapshot(roundTripped(expanded), CAPS));
      setOk(empty, '/items', [{ amount: '1' }]);
      const filled = revalidate(empty, [{ amount: '1' }]);
      expect(aiWritablePaths(filled.view)).toEqual(['/items/0/amount']);
      setOk(filled, '/items', []);
      const cleared = revalidate(filled, []);
      expect(metaOf(cleared)).toEqual([materialized('/items', 'both')]);
      expect(aiWritablePaths(cleared.view)).toEqual([]);
      expect(userWritablePaths(cleared.view)).toEqual([]);
      resetRejected(cleared, '/items/0/amount');
    });
  });

  describe('R502 Schema 属性名必须能一对一映射为受限指针段', () => {
    /** 行对象只有一个属性，属性名就是待测的键。 */
    const rowSchema = (key: string): Record<string, unknown> => ({
      type: 'array',
      items: { type: 'object', properties: { [key]: { type: 'string' } } },
    });
    const badKeys = ['a/b', '~x', '__proto__', ''];
    /** 四个入口共用同一份检查：每个入口都拿到含坏属性名的 Form 数据 Schema。 */
    const entries: { name: string; run: (schema: Record<string, unknown>) => Result<unknown> }[] = [
      {
        name: '模板登记',
        run: (schema) => createSourceRegistry().register(templateOf([formComponent('form', schema)])),
      },
      {
        name: '签发',
        run: (schema) =>
          sourceFixture(templateOf([formComponent('form', { type: 'object' })])).issue({ form: {} }, [], schema),
      },
      {
        name: '模型内联',
        run: (schema) =>
          validateIntent(
            {
              kind: 'present',
              title: '标题',
              summary: '摘要',
              view: stackView([formComponent('form', schema)]),
              data: { form: {} },
            },
            CAPS,
          ),
      },
      {
        name: '宿主快照',
        run: (schema) =>
          validateSnapshot(snapshotRaw(stackView([formComponent('form', schema)]), { form: {} }), CAPS),
      },
    ];

    it.each(entries)('$name：属性名 a/b、~x、__proto__、空串都被拒绝并指向该属性', ({ run }) => {
      for (const key of badKeys) {
        const error = expectCode(run(rowSchema(key)), 'INVALID_FIELD');
        expect(error.path?.endsWith(`/properties/${key}`), JSON.stringify(key)).toBe(true);
      }
    });

    it('数据对象里含不可寻址的键仍通过校验，只是不能按它寻址', () => {
      const schema = { type: 'object', properties: { amount: { type: 'string' } } };
      const data = { form: { amount: '1', 'a/b': 'x', '~x': 'y' } };
      const snapshot = expectOk(validateSnapshot(snapshotRaw(stackView([formComponent('form', schema)]), data), CAPS));
      expect(userWritablePaths(snapshot.view)).toEqual(['/form/amount']);
      setOk(snapshot, '/form/amount', '2');
      setRejected(snapshot, '/form/a/b', 'x');
    });
  });

  describe('行模板落实到具体地址', () => {
    it('对象字段缺值时保留完整地址，可按 Schema 写回', () => {
      const definition = templateOf([formComponent('form', { type: 'object', properties: { amount: { type: 'string' } } })]);
      const expanded = sourceFixture(definition).expand({ form: {} }, [field('/form/amount', 'ai', '金额')]);
      expect(expanded.fields).toEqual([{ path: '/form/amount', label: '金额' }]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'form')?.fieldMeta).toEqual([
        { path: '/form/amount', label: '金额', writable: 'ai' },
      ]);
      const snapshot = expectOk(validateSnapshot(expandedRaw(expanded), CAPS));
      setOk(snapshot, '/form/amount', '2.00');
      resetOk(snapshot, '/form/amount');
      setRejected(snapshot, '/form/amount', 2);
    });

    it('显式首行指针与行模板同权限时两条来源记录都保留，表单只取精确条目展示', () => {
      const definition = templateOf([{ id: 'items', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA }]);
      const initial = { items: [{ amount: '1.00' }, {}] };
      const expanded = sourceFixture(definition).expand(initial, [
        field('/items/amount', 'ai', '行金额'),
        field('/items/0/amount', 'ai', '首行金额'),
      ]);
      expect(expanded.fields).toEqual([
        { path: '/items/0/amount', label: '行金额' },
        { path: '/items/1/amount', label: '行金额' },
        { path: '/items/0/amount', label: '首行金额' },
      ]);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'items')?.fieldMeta).toEqual([
        { path: '/items/0/amount', label: '首行金额', writable: 'ai' },
        { path: '/items/1/amount', label: '行金额', writable: 'ai' },
      ]);
      expect(aiWritablePaths(view)).toEqual(['/items/0/amount', '/items/1/amount']);
    });

    it('越界的显式行指针在签发时被拒绝', () => {
      const definition = templateOf([{ id: 'items', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA }]);
      const source = sourceFixture(definition);
      const error = expectCode(source.issue({ items: [{ amount: '1.00' }] }, [field('/items/5/amount', 'ai')]), 'INVALID_FIELD');
      expect(error.path).toBe('/fieldMeta/0/path');
    });

    it('缺失的中间数组停在缺失集合的地址，不造行', () => {
      const definition = templateOf(
        [{ id: 'orders', type: 'Form', bind: '/orders', schema: ORDERS_SCHEMA }],
        ORDERS_SCHEMA,
      );
      const expanded = sourceFixture(definition).expand(
        { orders: [{}, { items: [{ amount: '1.00' }] }] },
        [field('/orders/items/amount', 'ai', '金额')],
      );
      expect(expanded.fields.map((entry) => entry.path)).toEqual(['/orders/0/items', '/orders/1/items/0/amount']);
      const view = inlineView(expanded.view);
      expect(view.components.find((component) => component.id === 'orders')?.fieldMeta).toEqual([
        { path: '/orders/0/items', label: '金额', writable: 'ai' },
        { path: '/orders/1/items/0/amount', label: '金额', writable: 'ai' },
      ]);
      const snapshot = expectOk(validateSnapshot(expandedRaw(expanded), CAPS));
      setOk(snapshot, '/orders/0/items', [{ amount: '2.00' }]);
      resetOk(snapshot, '/orders/0/items');
      resetRejected(snapshot, '/orders/0/items/0/amount');
    });
  });

  describe('N02 表格后代必须通过行列门禁', () => {
    const table = (columns: string[]): Component => ({ id: 'table', type: 'Table', bind: '/rows', columns });

    /** 相同 bind 的两张表格，按给定顺序声明不同的列。 */
    function tablesView(order: 'amount-first' | 'tax-first'): Record<string, unknown> {
      const amount: Component = { id: 'amount', type: 'Table', bind: '/rows', columns: ['amount'] };
      const tax: Component = { id: 'tax', type: 'Table', bind: '/rows', columns: ['tax'] };
      return stackView(order === 'amount-first' ? [amount, tax] : [tax, amount]);
    }

    it.each([
      { name: 'null', rows: null },
      { name: '标量', rows: 'text' },
    ])('底层值为$name 时后代一律未声明，集合本身照旧', ({ rows }) => {
      const snapshot = expectOk(validateSnapshot(snapshotRaw(stackView([table(['amount'])]), { rows }), CAPS));
      for (const change of [
        { op: 'reset', path: '/rows/missing/secret' },
        { op: 'set', path: '/rows/missing/secret', value: null },
      ] as Change[]) {
        const error = expectCode(validateChanges([change], snapshot), 'INVALID_FIELD');
        expect(error.path).toBe('/rows/missing/secret');
      }
      resetOk(snapshot, '/rows');
    });

    it('稳定字典只放行已声明的两段单元格，多段必须有独立声明', () => {
      const rows = { '12': { amount: { other: 'x' }, secret: 'x' } };
      const snapshot = expectOk(validateSnapshot(snapshotRaw(stackView([table(['amount'])]), { rows }), CAPS));
      setOk(snapshot, '/rows/12/amount', { other: 'y' });
      setOk(snapshot, '/rows/12/amount', null);
      resetOk(snapshot, '/rows/12/amount');
      resetRejected(snapshot, '/rows/12/amount/other');
      setRejected(snapshot, '/rows/12/amount/other', 'y');
      resetRejected(snapshot, '/rows/12/secret');
      setRejected(snapshot, '/rows/12', { amount: '2.00' });
      resetRejected(snapshot, '/rows/ghost/amount');
      const batchError = expectCode(
        validateChanges(
          [
            { op: 'set', path: '/rows/12/amount', value: { other: 'y' } },
            { op: 'reset', path: '/rows/12/secret' },
          ],
          snapshot,
        ),
        'INVALID_FIELD',
      );
      expect(batchError.path).toBe('/rows/12/secret');

      const withField = expectOk(
        validateSnapshot(
          snapshotRaw(
            stackView([
              table(['amount']),
              { id: 'form', type: 'Form', bind: '/rows', fieldMeta: [field('/rows/12/amount/other', 'both')] },
            ]),
            { rows },
          ),
          CAPS,
        ),
      );
      resetOk(withField, '/rows/12/amount/other');
      setOk(withField, '/rows/12/amount/other', 'y');
    });

    it('已声明列但行内无值时只允许结构操作；非对象行、未知行、未知列与缺列段都拒绝', () => {
      const rows = { r1: 'text', r2: { other: 'x' } };
      const snapshot = expectOk(validateSnapshot(snapshotRaw(stackView([table(['amount'])]), { rows }), CAPS));
      resetOk(snapshot, '/rows/r2/amount');
      setOk(snapshot, '/rows/r2/amount', null);
      setRejected(snapshot, '/rows/r2/amount', 'x');
      resetRejected(snapshot, '/rows/r1/amount');
      resetRejected(snapshot, '/rows/r1');
      resetRejected(snapshot, '/rows/r2/other');
      resetRejected(snapshot, '/rows/r2');
      resetRejected(snapshot, '/rows/ghost/amount');
    });

    it('真实数组上的表格，其他组件的具体声明也不能改后代', () => {
      const snapshot = expectOk(
        validateSnapshot(
          snapshotRaw(
            stackView([
              table(['amount']),
              { id: 'amount', type: 'TextInput', bind: '/rows/0/amount' },
              { id: 'form', type: 'Form', bind: '/rows', schema: ITEMS_SCHEMA },
            ]),
            { rows: [{ amount: '1.00' }] },
          ),
          CAPS,
        ),
      );
      setRejected(snapshot, '/rows/0/amount', '2.00');
      resetRejected(snapshot, '/rows/0/amount');
      setOk(snapshot, '/rows', [{ amount: '2.00' }]);
      resetOk(snapshot, '/rows');
    });

    it.each(['amount-first', 'tax-first'] as const)('相同 bind 的多张表格合并声明列，与组件顺序无关（%s）', (order) => {
      const snapshot = expectOk(
        validateSnapshot(snapshotRaw(tablesView(order), { rows: { r1: { amount: '1.00', tax: '2.00' } } }), CAPS),
      );
      setOk(snapshot, '/rows/r1/amount', '1.50');
      setOk(snapshot, '/rows/r1/tax', '2.50');
      resetRejected(snapshot, '/rows/r1/total');
    });

    it('路径段才是后代关系，/rows2 不是 /rows 的后代', () => {
      const view = stackView([table(['amount']), { id: 'note', type: 'TextInput', bind: '/rows2' }]);
      const snapshot = expectOk(validateSnapshot(snapshotRaw(view, { rows: null, rows2: 'note' }), CAPS));
      resetRejected(snapshot, '/rows/r1/amount');
      resetOk(snapshot, '/rows2');
      setOk(snapshot, '/rows2', 'updated');
    });

    it('表格派生格不进入授权清单，也不能作为保护路径', () => {
      const rows = { r1: { amount: '1.00' } };
      const error = expectCode(
        validateSnapshot(snapshotRaw(stackView([table(['amount'])]), { rows }, { protected: ['/rows/r1/amount'] }), CAPS),
        'INVALID_FIELD',
      );
      expect(error.path).toBe('/protected/0');
      const snapshot = expectOk(
        validateSnapshot(snapshotRaw(stackView([table(['amount'])]), { rows }, { protected: ['/rows'] }), CAPS),
      );
      expect(aiWritablePaths(snapshot.view)).toEqual([]);
      expect(userWritablePaths(snapshot.view)).toEqual([]);
    });
  });

  describe('类型合并不依赖组件顺序', () => {
    const orders = ['input-first', 'form-first'] as const;
    const numberInput: Component = { id: 'count', type: 'NumberInput', bind: '/count' };
    const integerForm: Component = {
      id: 'form',
      type: 'Form',
      schema: { type: 'object', properties: { count: { type: 'integer' } } },
    };
    const textInput: Component = { id: 'value', type: 'TextInput', bind: '/value' };
    const valueForm: Component = {
      id: 'form',
      type: 'Form',
      schema: { type: 'object', properties: { value: { type: 'integer' } } },
    };
    const ordered = (order: 'input-first' | 'form-first', input: Component, form: Component): Record<string, unknown> =>
      stackView(order === 'input-first' ? [input, form] : [form, input]);

    it.each(orders)('integer 与 number 合并保留 integer（%s）', (order) => {
      const snapshot = expectOk(validateSnapshot(snapshotRaw(ordered(order, numberInput, integerForm), { count: null }), CAPS));
      setOk(snapshot, '/count', 3);
      setOk(snapshot, '/count', 0);
      setOk(snapshot, '/count', null);
      resetOk(snapshot, '/count');
      setRejected(snapshot, '/count', 1.5);
      setRejected(snapshot, '/count', '3');
    });

    it.each(orders)('有非空现值时以现值类型为准（%s）', (order) => {
      const snapshot = expectOk(validateSnapshot(snapshotRaw(ordered(order, numberInput, integerForm), { count: 5 }), CAPS));
      setOk(snapshot, '/count', 1.5);
      setRejected(snapshot, '/count', '5');
    });

    it.each(orders)('互斥的已知类型不按组件顺序猜测，只允许结构操作（%s）', (order) => {
      const snapshot = expectOk(validateSnapshot(snapshotRaw(ordered(order, textInput, valueForm), { value: null }), CAPS));
      setRejected(snapshot, '/value', 'a');
      setRejected(snapshot, '/value', 5);
      setOk(snapshot, '/value', null);
      resetOk(snapshot, '/value');
    });

    it('零值与假值是现值而不是缺值，数组按现值类型判定', () => {
      const snapshot = expectOk(
        validateSnapshot(
          snapshotRaw(
            stackView([
              {
                id: 'form',
                type: 'Form',
                schema: {
                  type: 'object',
                  properties: { count: { type: 'integer' }, flag: { type: 'boolean' }, tags: { type: 'array' } },
                },
              },
            ]),
            { count: 0, flag: false, tags: [] },
          ),
          CAPS,
        ),
      );
      setOk(snapshot, '/count', 0);
      setRejected(snapshot, '/count', '0');
      setOk(snapshot, '/flag', true);
      setRejected(snapshot, '/flag', 'true');
      setOk(snapshot, '/tags', ['a']);
      setRejected(snapshot, '/tags', 'a');
      const cleared = expectOk(
        validateSnapshot(
          snapshotRaw(
            stackView([{ id: 'form', type: 'Form', schema: { type: 'object', properties: { tags: { type: 'array' } } } }]),
            { tags: null },
          ),
          CAPS,
        ),
      );
      setOk(cleared, '/tags', []);
      setRejected(cleared, '/tags', 'a');
    });
  });

  describe('所有权与限额按每张表单计数', () => {
    function fieldsOf(prefix: string, count: number): FieldMeta[] {
      return Array.from({ length: count }, (_, index) => field(`/form/${prefix}${index}`, 'both', `字段 ${index}`));
    }

    it('两张表单声明同一批字段时各计一次：合计 500 通过、502 拒绝', () => {
      const schema = { type: 'object', properties: properties('f', 250) };
      const wide = { type: 'object', properties: properties('f', 251) };
      expect(validateSnapshot(snapshotRaw(stackView([formComponent('a', schema), formComponent('b', schema)]), { form: {} }), CAPS).ok).toBe(true);
      const error = expectCode(
        validateSnapshot(snapshotRaw(stackView([formComponent('a', wide), formComponent('b', wide)]), { form: {} }), CAPS),
        'LIMIT_EXCEEDED',
      );
      expect(error.data?.limit).toBe('fields');
    });

    it('同一表单的 Schema 与元数据同路径只计一次', () => {
      const schema = { type: 'object', properties: properties('f', 500) };
      const meta = fieldsOf('f', 500);
      expect(validateSnapshot(snapshotRaw(stackView([formComponent('a', schema, meta)]), { form: {} }), CAPS).ok).toBe(true);
      const error = expectCode(
        validateSnapshot(snapshotRaw(stackView([formComponent('a', schema, [...meta, field('/form/extra', 'both')])]), { form: {} }), CAPS),
        'LIMIT_EXCEEDED',
      );
      expect(error.data?.limit).toBe('fields');
    });

    it('两张表单共用同一个大数组时，超限至多访问上限加一的行字段', () => {
      let accesses = 0;
      const rows = Array.from({ length: 600 }, (_, index) => ({
        get amount(): string {
          accesses += 1;
          return String(index);
        },
      }));
      const intent = {
        kind: 'present',
        title: '标题',
        summary: '摘要',
        view: stackView([
          { id: 'a', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA },
          { id: 'b', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA },
        ]),
        data: { items: rows },
      };
      const error = expectCode(validateIntent(intent, CAPS), 'LIMIT_EXCEEDED');
      expect(error.data?.limit).toBe('fields');
      expect(accesses).toBeLessThanOrEqual(DEFAULT_LIMITS.fields + 1);
    });
  });
});

describe('正则入口对拍', () => {
  const COMMIT: ActionDescriptor = {
    id: 'commit',
    kind: 'tool',
    prepare: 'required',
    executable: true,
    terminal: true,
  };
  const codeSchema = (pattern: string): Record<string, unknown> => ({
    type: 'object',
    properties: { code: { type: 'string', pattern } },
  });
  const formView = (pattern: string): Record<string, unknown> => ({
    modes: ['inline'],
    root: 'root',
    components: [
      { id: 'root', type: 'Stack', children: ['form'] },
      { id: 'form', type: 'Form', schema: codeSchema(pattern) },
    ],
    actions: [],
  });
  const plainSchema = { type: 'object', properties: { code: { type: 'string' } } };

  /** 四个入口；模板登记只把正则放进内嵌表单，顶层 Schema 保持合法，避免其他入口掩盖漏验。 */
  const ENTRIES: { name: string; run: (pattern: string) => Result<unknown>; patternPath: string }[] = [
    {
      name: '模板登记 register（内嵌 Form）',
      patternPath: '/components/form/schema/properties/code/pattern',
      run: (pattern) =>
        createSourceRegistry().register({
          id: 'review',
          version: 3,
          components: [
            { id: 'root', type: 'Stack', children: ['form', 'commit'] },
            { id: 'form', type: 'Form', schema: codeSchema(pattern) },
            { id: 'commit', type: 'Button', actionId: 'commit' },
          ],
          actions: [COMMIT],
          schema: plainSchema,
          uiSchema: {},
        }),
    },
    {
      name: '签发 issueSourceRef（顶层 Schema）',
      patternPath: '/schema/properties/code/pattern',
      run: (pattern) => {
        const registry = createSourceRegistry();
        const template: TemplateDefinition = {
          id: 'review',
          version: 3,
          components: [
            { id: 'root', type: 'Stack', children: ['commit'] },
            { id: 'commit', type: 'Button', actionId: 'commit' },
          ],
          actions: [COMMIT],
          schema: plainSchema,
          uiSchema: {},
        };
        expect(registry.register(template).ok).toBe(true);
        return issueSourceRef(registry, {
          scope: SCOPE,
          template: 'review@3',
          sourceVersion: 'v1',
          schema: codeSchema(pattern),
          uiSchema: {},
          initial: {},
          fieldMeta: [],
          issues: [],
          actions: [{ id: 'commit', kind: 'tool' }],
          actionDescriptors: [COMMIT],
          now: new Date('2026-12-18T08:00:00.000Z'),
        });
      },
    },
    {
      name: '模型内联 validateIntent',
      patternPath: '/view/components/form/schema/properties/code/pattern',
      run: (pattern) =>
        validateIntent({ kind: 'present', title: '标题', summary: '摘要', view: formView(pattern), data: {} }, CAPS),
    },
    {
      name: '宿主快照 validateSnapshot',
      patternPath: '/view/components/form/schema/properties/code/pattern',
      run: (pattern) => validateSnapshot(snapshotWith({ view: formView(pattern), data: {}, actions: [] }), CAPS),
    },
  ];

  const REJECTED = [
    // 断言不可量化
    '\\b+',
    '\\B{1}',
    '^?',
    // 转义序列完整性：悬空、位数不足或非 hex
    '\\x',
    '\\xF',
    '\\xG0',
    '\\u123',
    '[\\u12X4]',
    // 字符类范围顺序与集合端点
    '[z-a]',
    '[\\d-a]',
    '[a-\\d]',
    '[\\x5A-\\x41]',
    '[]',
    '[^]',
    // 量词上界与重复
    'a{1001}',
    'a{1,1001}',
    'a{1,}',
    'a{2,1}',
    'a++',
    'a{2}{3}',
    // 子集外的结构：裸右花括号、非保留标点转义、类外的 \\-
    'a}',
    '\\:',
    'a\\-b',
    `a${'b'.repeat(200)}`,
  ];
  const ACCEPTED = [
    '\\bA\\B',
    '[\\b]',
    '\\x41+',
    '\\u0041{2}',
    '[\\x41-\\x5A]',
    '^[A-Za-z0-9_-]{1,32}$',
    'a{1000}',
    'a{1,1000}',
    'a'.repeat(200),
    '[a-]',
    '[-a]',
    '[^a]',
    '[\\]]',
    '\\]',
    '\\{',
    '\\}',
    '\\0',
    '\\n\\t\\r',
  ];

  it.each(ENTRIES)('$name：非法正则返回 INVALID_FIELD 并指向 /pattern', ({ run, patternPath }) => {
    for (const pattern of REJECTED) {
      const error = expectCode(run(pattern), 'INVALID_FIELD');
      expect(error.path, `正则 ${pattern}`).toBe(patternPath);
    }
  });

  it.each(ENTRIES)('$name：合法正则通过', ({ run }) => {
    for (const pattern of ACCEPTED) {
      expect(run(pattern).ok, `正则 ${pattern}`).toBe(true);
    }
  });
});

describe('A04 能力裁剪只丢可选纯展示叶', () => {
  /** 去掉若干组件类型的宿主能力。 */
  function without(...types: Component['type'][]): Capabilities {
    return { ...CAPS, components: CAPS.components.filter((type) => !types.includes(type)) };
  }
  const EXECUTABLE_ANALYZE: ActionDescriptor = {
    id: 'analyze',
    kind: 'agent',
    read: ['/period'],
    prepare: 'none',
    executable: true,
    terminal: false,
  };

  /** 根 Stack 下挂一个待裁剪的组件与一个可执行的 agent 按钮。 */
  function cardAround(component: Record<string, unknown>): Record<string, unknown> {
    return snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: [component.id, 'go'] },
          component,
          { id: 'go', type: 'Button', label: '继续分析', actionId: 'analyze' },
        ],
        actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
      },
      data: { period: '7d' },
      actions: [EXECUTABLE_ANALYZE],
    });
  }

  /** 两个校验入口共用同一份视图与数据。 */
  const ENTRIES: { name: string; run: (raw: Record<string, unknown>, caps: Capabilities) => Result<unknown> }[] = [
    { name: '宿主快照', run: (raw, caps) => validateSnapshot(raw, caps) },
    {
      name: '模型内联',
      run: (raw, caps) =>
        validateIntent(
          { kind: 'present', title: raw.title, summary: raw.summary, view: raw.view, data: raw.data },
          caps,
        ),
    },
  ];

  it('缺 Form 能力时不能只剩可执行按钮', () => {
    // 不带绑定的必填表单：裁剪规则看不到绑定、动作或元数据，丢掉它之后按钮照常可执行，必填规则却没了。
    const requiredForm = {
      id: 'form',
      type: 'Form',
      schema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
    };
    const raw = cardAround(requiredForm);
    expect(validateSnapshot(raw, CAPS).ok).toBe(true);
    for (const { name, run } of ENTRIES) {
      const error = expectCode(run(raw, without('Form')), 'INVALID_FIELD');
      expect(error.path, name).toBe('/view/components/form/type');
    }
  });

  it('无效 Form 同样不能被吞', () => {
    const raw = cardAround({ id: 'form', type: 'Form', schema: { type: 'object', additionalProperties: false } });
    // 宿主支持表单时，规则错误照常指向 schema 里那个子集外的关键字。
    expect(expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD').path).toBe(
      '/view/components/form/schema/additionalProperties',
    );
    for (const { name, run } of ENTRIES) {
      const error = expectCode(run(raw, without('Form')), 'INVALID_FIELD');
      expect(error.path, name).toBe('/view/components/form/type');
    }
  });

  it('可选对照：Metric 与目录外纯展示叶仍可回退', () => {
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['period', 'metric', 'spark'] },
          { id: 'period', type: 'Choice', bind: '/period' },
          { id: 'metric', type: 'Metric', label: '指标' },
          { id: 'spark', type: 'Sparkline', label: '趋势' },
        ],
        actions: [],
      },
      actions: [],
    });
    const caps = without('Metric');
    const snapshot = expectOk(validateSnapshot(raw, caps));
    expect(snapshot.dropped).toEqual(['metric', 'spark']);
    expect(inlineView(snapshot.view).components.map((component) => component.id)).toEqual(['main', 'period']);
    const intent = expectOk(
      validateIntent({ kind: 'present', title: raw.title, summary: raw.summary, view: raw.view, data: raw.data }, caps),
    );
    if (intent.kind !== 'present') throw new Error('应当返回 present 意图');
    expect(inlineView(intent.view).components.map((component) => component.id)).toEqual(['main', 'period']);
  });

  it('承载动作或写权限的组件不能被裁剪', () => {
    const cases: [Record<string, unknown>, Capabilities][] = [
      [{ id: 'spark', type: 'Sparkline', actionId: 'analyze' }, CAPS],
      [{ id: 'spark', type: 'Sparkline', writable: 'both' }, CAPS],
      [{ id: 'metric', type: 'Metric', writable: 'both' }, without('Metric')],
    ];
    for (const [component, caps] of cases) {
      const raw = cardAround(component);
      for (const { name, run } of ENTRIES) {
        const error = expectCode(run(raw, caps), 'INVALID_FIELD');
        expect(error.path, `${String(component.id)}（${name}）`).toBe(`/view/components/${String(component.id)}/type`);
      }
    }
  });

  it('发布 Schema 的封闭目录只约束协商后的结果', () => {
    const validate = new Ajv2020({ strict: false, allErrors: true }).compile(readSchema());
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['spark'] },
          { id: 'spark', type: 'Sparkline', label: '趋势' },
        ],
        actions: [],
      },
      actions: [],
    });
    const intent = { kind: 'present', title: raw.title, summary: raw.summary, view: raw.view, data: raw.data };
    // 协商前：目录外的可选叶不在封闭目录里，发布 Schema 不接受原始输入。
    expect(validate(raw)).toBe(false);
    expect(validate(intent)).toBe(false);
    // 协商后：校验器丢弃该叶，输出只含目录内的类型，发布 Schema 接受。
    const snapshot = expectOk(validateSnapshot(raw, CAPS));
    expect(snapshot.dropped).toEqual(['spark']);
    expect(validate(snapshot)).toBe(true);
    const presented = expectOk(validateIntent(intent, CAPS));
    expect(validate(presented)).toBe(true);
  });
});

describe('A05 归一化后的快照仍满足原预算', () => {
  const ITEMS_SCHEMA = {
    type: 'array',
    items: { type: 'object', properties: { amount: { type: 'string' } } },
  };
  const bytes = (value: unknown): number => Buffer.byteLength(canonicalize(value), 'utf8');

  /** 绑定两行数组的表单：归一化为每个没有来源条目的行叶子补一条物化元数据。 */
  function materializing(fieldMeta?: FieldMeta[]): Record<string, unknown> {
    return snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          { id: 'form', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA, ...(fieldMeta ? { fieldMeta } : {}) },
        ],
        actions: [],
      },
      data: { items: [{ amount: '1' }, { amount: '2' }], pad: '' },
      actions: [],
    });
  }

  /** 调整填充，让校验器输出的规范文本恰为 target 字节。 */
  function padOutputTo(raw: Record<string, unknown>, target: number, caps: Capabilities = CAPS): void {
    const outputBytes = bytes(expectOk(validateSnapshot(raw, caps)));
    (raw.data as Record<string, unknown>).pad = 'x'.repeat(target - outputBytes);
  }

  /** 保存后按原限额重读通过，再读一次结果不再变化。 */
  function expectRereadable(snapshot: SurfaceSnapshot, limits: { expandedBytes: number }): void {
    const first = expectOk(
      validateSnapshot(expectOk(parseStrictJSON(canonicalize(snapshot))) as Record<string, unknown>, CAPS, limits),
    );
    const second = expectOk(
      validateSnapshot(expectOk(parseStrictJSON(canonicalize(first))) as Record<string, unknown>, CAPS, limits),
    );
    expect(second).toEqual(first);
  }

  it('物化元数据让输出超过入参：恰限成功且可重读，多 1 字节拒绝', () => {
    const LIMIT = 800;
    const exact = materializing();
    padOutputTo(exact, LIMIT);
    // 入参在预算之内，超出的只来自归一化补上的物化条目。
    expect(bytes(exact)).toBeLessThan(LIMIT);
    const snapshot = expectOk(validateSnapshot(exact, CAPS, { expandedBytes: LIMIT }));
    expect(bytes(snapshot)).toBe(LIMIT);
    expect(inlineView(snapshot.view).components[1]?.fieldMeta).toHaveLength(2);
    expectRereadable(snapshot, { expandedBytes: LIMIT });

    const over = materializing();
    padOutputTo(over, LIMIT + 1);
    expect(validateSnapshot(over, CAPS).ok).toBe(true);
    const error = expectCode(validateSnapshot(over, CAPS, { expandedBytes: LIMIT }), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('expandedBytes');
    expect(error.path).toBeUndefined();
  });

  it('被裁剪的组件与物化同时出现时同样受原预算约束', () => {
    const caps: Capabilities = { ...CAPS, components: CAPS.components.filter((type) => type !== 'Metric') };
    // 物化补两行元数据，被裁剪的 Metric 少一截组件和子项引用：净增量仍为正，输出可以超过入参。
    const dropping = (): Record<string, unknown> =>
      snapshotWith({
        view: {
          modes: ['inline'],
          root: 'main',
          components: [
            { id: 'main', type: 'Stack', children: ['form', 'metric'] },
            { id: 'form', type: 'Form', bind: '/items', schema: ITEMS_SCHEMA },
            { id: 'metric', type: 'Metric', label: '指标' },
          ],
          actions: [],
        },
        data: { items: [{ amount: '1' }, { amount: '2' }], pad: '' },
        actions: [],
      });
    const LIMIT = 800;
    const exact = dropping();
    padOutputTo(exact, LIMIT, caps);
    // 入参在预算之内，超出的只来自归一化。
    expect(bytes(exact)).toBeLessThan(LIMIT);
    const snapshot = expectOk(validateSnapshot(exact, caps, { expandedBytes: LIMIT }));
    expect(snapshot.dropped).toEqual(['metric']);
    expect(bytes(snapshot)).toBe(LIMIT);
    expectRereadable(snapshot, { expandedBytes: LIMIT });

    const over = dropping();
    padOutputTo(over, LIMIT + 1, caps);
    expect(validateSnapshot(over, caps).ok).toBe(true);
    const error = expectCode(validateSnapshot(over, caps, { expandedBytes: LIMIT }), 'LIMIT_EXCEEDED');
    expect(error.data?.limit).toBe('expandedBytes');
  });

  it('只有裁剪时输出比入参短：入参恰限仍通过', () => {
    const caps: Capabilities = { ...CAPS, components: CAPS.components.filter((type) => type !== 'Metric') };
    const raw = snapshotWith({
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['metric'] },
          { id: 'metric', type: 'Metric', label: '指标' },
        ],
        actions: [],
      },
      data: { pad: '' },
      actions: [],
    });
    const LIMIT = 700;
    (raw.data as Record<string, unknown>).pad = 'x'.repeat(LIMIT - bytes(raw));
    expect(bytes(raw)).toBe(LIMIT);
    const snapshot = expectOk(validateSnapshot(raw, caps, { expandedBytes: LIMIT }));
    expect(snapshot.dropped).toEqual(['metric']);
    expect(bytes(snapshot)).toBeLessThan(LIMIT);
    expectRereadable(snapshot, { expandedBytes: LIMIT });
  });

  it('只删除的归一化不超出已通过的入参字节，也不重复序列化', () => {
    const materialized = (path: string): FieldMeta => ({ path, label: path, writable: 'user', materialized: true });
    // 两行的叶子都已有权限一致的来源条目，归一化原样保留；过期行的条目被移除。输出只比入参短。
    const kept = [materialized('/items/0/amount'), materialized('/items/1/amount')];
    const raw = materializing([...kept, materialized('/items/5/amount')]);
    const LIMIT = bytes(raw);
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    let snapshot: SurfaceSnapshot;
    try {
      snapshot = expectOk(validateSnapshot(raw, CAPS, { expandedBytes: LIMIT }));
      expect(encode).toHaveBeenCalledTimes(1);
    } finally {
      encode.mockRestore();
    }
    expect(bytes(snapshot)).toBeLessThan(LIMIT);
    expect(inlineView(snapshot.view).components[1]?.fieldMeta).toEqual(kept);
    expectRereadable(snapshot, { expandedBytes: LIMIT });
  });

  it('入口字节超限仍先于版本回退', () => {
    const raw = snapshotWith({ protocol: 'iui/9.0', data: { period: '7d', pad: 'x'.repeat(300) } });
    const error = expectCode(
      validateSnapshot(raw, CAPS, { expandedBytes: bytes(raw) - 1 }),
      'LIMIT_EXCEEDED',
    );
    expect(error.data?.limit).toBe('expandedBytes');
    expect(error.safeSummary).toBeUndefined();
  });
});

describe('三种格式的值校验', () => {
  /** 三种格式加一个普通文本字段；嵌套行用来覆盖整数组替换与行叶子。 */
  const FORMAT_SCHEMA: Record<string, unknown> = {
    type: 'object',
    properties: {
      amount: { type: 'string', format: 'decimal' },
      day: { type: 'string', format: 'date' },
      at: { type: 'string', format: 'date-time' },
      note: { type: 'string' },
      rows: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            amount: { type: 'string', format: 'decimal' },
            items: {
              type: 'array',
              items: { type: 'object', properties: { amount: { type: 'string', format: 'decimal' } } },
            },
          },
        },
      },
    },
  };
  const FORMAT_FORM = {
    amount: '1.00',
    day: '2026-12-20',
    at: '2026-12-20T09:30:00+08:00',
    note: '备注',
    rows: [{ amount: '2.00', items: [{ amount: '3.00' }] }, { amount: '4.00', items: [{ amount: '5.00' }] }],
  };

  function formatView(schema: Record<string, unknown> = FORMAT_SCHEMA): Record<string, unknown> {
    return {
      modes: ['inline'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['form'] },
        { id: 'form', type: 'Form', bind: '/form', writable: 'both', schema },
      ],
      actions: [],
    };
  }

  function formatSnapshot(form: Record<string, unknown> = FORMAT_FORM): Record<string, unknown> {
    return snapshotWith({ view: formatView(), data: { form }, actions: [] });
  }

  function formatIntent(
    form: Record<string, unknown>,
    schema: Record<string, unknown> = FORMAT_SCHEMA,
  ): Record<string, unknown> {
    return {
      kind: 'present',
      title: '格式校验',
      summary: '校验三种格式的取值。',
      view: formatView(schema),
      data: { form },
    };
  }

  /** 表单不带自有 Schema：签发时继承来源 Schema，投影后才看得到格式声明。 */
  function formatsTemplate(): TemplateDefinition {
    return {
      id: 'formats',
      version: 1,
      components: [
        { id: 'root', type: 'Stack', children: ['form', 'commit'] },
        { id: 'form', type: 'Form', bind: '/form' },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
      actions: [{ id: 'commit', kind: 'tool', prepare: 'required', executable: true, terminal: true }],
      schema: FORMAT_SCHEMA,
      uiSchema: {},
    };
  }

  function issueFormats(
    registry: SourceRegistry,
    form: Record<string, unknown>,
    schema: Record<string, unknown> = FORMAT_SCHEMA,
  ) {
    return issueSourceRef(registry, {
      scope: SCOPE,
      template: 'formats@1',
      sourceVersion: 'v1',
      schema,
      uiSchema: {},
      initial: { form },
      fieldMeta: [],
      issues: [],
      actions: [{ id: 'commit', kind: 'tool' }],
      actionDescriptors: formatsTemplate().actions,
      now: new Date('2026-12-20T08:00:00.000Z'),
    });
  }

  /** 还原后的候选快照：与控制器同序，应用变更后交给快照入口复验。 */
  function candidateAfter(
    snapshot: SurfaceSnapshot,
    changes: Change[],
    initial: Record<string, unknown>,
  ): Result<SurfaceSnapshot> {
    const applied = applyChanges(snapshot, initial, changes);
    const candidateData = expectOk(parseStrictJSON(applied.next));
    return validateSnapshot({ ...snapshot, data: candidateData }, CAPS);
  }

  it('三种格式要求 type 为 string，声明错误指向对应的 format，发布 Schema 同判', () => {
    const cases: { name: string; node: Record<string, unknown>; accepted: boolean }[] = [
      { name: 'string 配 decimal', node: { type: 'string', format: 'decimal' }, accepted: true },
      { name: 'string 配 date', node: { type: 'string', format: 'date' }, accepted: true },
      { name: 'string 配 date-time', node: { type: 'string', format: 'date-time' }, accepted: true },
      { name: '缺 type', node: { format: 'decimal' }, accepted: false },
      { name: 'number 配 decimal', node: { type: 'number', format: 'decimal' }, accepted: false },
      { name: 'integer 配 decimal', node: { type: 'integer', format: 'decimal' }, accepted: false },
      { name: '未知格式 email', node: { type: 'string', format: 'email' }, accepted: false },
      { name: '格式不是字符串', node: { type: 'string', format: 7 }, accepted: false },
    ];
    const registry = createSourceRegistry();
    expect(registry.register(formatsTemplate()).ok).toBe(true);
    const validate = new Ajv2020({ strict: false, allErrors: true }).compile(readSchema());
    for (const testCase of cases) {
      const schema = { type: 'object', properties: { amount: testCase.node } };
      const raw = snapshotWith({ view: formatView(schema), data: { form: {} }, actions: [] });
      const intent = formatIntent({}, schema);
      const results: [string, Result<unknown>][] = [
        ['宿主快照', validateSnapshot(raw, CAPS)],
        ['模型内联', validateIntent(intent, CAPS)],
        ['模板登记', createSourceRegistry().register({ ...formatsTemplate(), schema })],
        ['来源签发', issueFormats(registry, {}, schema)],
      ];
      for (const [entry, result] of results) {
        expect(result.ok, `${testCase.name}（${entry}）`).toBe(testCase.accepted);
        if (result.ok || testCase.accepted) continue;
        expect(result.error.code, `${testCase.name}（${entry}）`).toBe('INVALID_FIELD');
        expect(result.error.path, `${testCase.name}（${entry}）`).toMatch(/\/properties\/amount\/format$/);
      }
      expect(validate(raw), `${testCase.name}（发布 Schema 快照）`).toBe(testCase.accepted);
      expect(validate(intent), `${testCase.name}（发布 Schema 内联）`).toBe(testCase.accepted);
    }
  });

  it('内联创建把非法取值整份拒绝，错误指向数据根下的实际叶子并取首错', () => {
    expect(
      validateIntent(
        formatIntent({
          amount: '-12.30',
          day: '2000-02-29',
          at: '2026-12-20T09:30:00.5+08:00',
          note: ' 01 abc\n',
        }),
        CAPS,
      ).ok,
    ).toBe(true);
    const abc = expectCode(validateIntent(formatIntent({ amount: 'abc' }), CAPS), 'INVALID_FIELD');
    expect(abc.path).toBe('/form/amount');
    expect(abc.message).toMatch(/^请输入十进制数/);
    expect(abc.data?.format).toBe('decimal');
    const nested = expectCode(
      validateIntent(formatIntent({ rows: [{ amount: '1.00' }, { amount: 'x' }] }), CAPS),
      'INVALID_FIELD',
    );
    expect(nested.path).toBe('/form/rows/1/amount');
    // 首错按 Schema 声明顺序取第一处非法，与数据里的键顺序无关。
    const first = expectCode(validateIntent(formatIntent({ at: 'bad', amount: 'abc' }), CAPS), 'INVALID_FIELD');
    expect(first.path).toBe('/form/amount');
  });

  it('宿主快照按同一判定器拒绝非法取值，合法值原样保留', () => {
    const snapshot = expectOk(validateSnapshot(formatSnapshot(), CAPS));
    expect(snapshot.data).toEqual({ form: FORMAT_FORM });
    const error = expectCode(validateSnapshot(formatSnapshot({ day: '1900-02-29' }), CAPS), 'INVALID_FIELD');
    expect(error.path).toBe('/form/day');
    expect(error.data?.format).toBe('date');
    const number = expectCode(validateSnapshot(formatSnapshot({ amount: 12.5 }), CAPS), 'INVALID_FIELD');
    expect(number.path).toBe('/form/amount');
  });

  it('来源签发按投影后的声明验初值，展开后的候选快照再复验', () => {
    const registry = createSourceRegistry();
    expect(registry.register(formatsTemplate()).ok).toBe(true);
    const abc = expectCode(issueFormats(registry, { amount: 'abc' }), 'INVALID_FIELD');
    expect(abc.path).toBe('/form/amount');
    const nested = expectCode(issueFormats(registry, { rows: [{ amount: '1.' }] }), 'INVALID_FIELD');
    expect(nested.path).toBe('/form/rows/0/amount');
    // 直接绑定到格式字段的表单在初值里缺失该路径：缺失等同于未填，不因格式被拒。
    const leafTemplate: TemplateDefinition = {
      ...formatsTemplate(),
      id: 'leaf',
      components: [
        { id: 'root', type: 'Stack', children: ['form', 'total', 'commit'] },
        { id: 'form', type: 'Form', bind: '/form' },
        { id: 'total', type: 'Form', bind: '/form/amount', schema: { type: 'string', format: 'decimal' } },
        { id: 'commit', type: 'Button', actionId: 'commit' },
      ],
    };
    expect(registry.register(leafTemplate).ok).toBe(true);
    const missing = issueSourceRef(registry, {
      scope: SCOPE,
      template: 'leaf@1',
      sourceVersion: 'v1',
      schema: FORMAT_SCHEMA,
      uiSchema: {},
      initial: {},
      fieldMeta: [],
      issues: [],
      actions: [{ id: 'commit', kind: 'tool' }],
      actionDescriptors: formatsTemplate().actions,
      now: new Date('2026-12-20T08:00:00.000Z'),
    });
    expect(missing.ok, JSON.stringify(missing)).toBe(true);
    const invalidLeaf = issueSourceRef(registry, {
      scope: SCOPE,
      template: 'leaf@1',
      sourceVersion: 'v1',
      schema: FORMAT_SCHEMA,
      uiSchema: {},
      initial: { form: { amount: 'abc' } },
      fieldMeta: [],
      issues: [],
      actions: [{ id: 'commit', kind: 'tool' }],
      actionDescriptors: formatsTemplate().actions,
      now: new Date('2026-12-20T08:00:00.000Z'),
    });
    expect(expectCode(invalidLeaf, 'INVALID_FIELD').path).toBe('/form/amount');
    const issued = expectOk(issueFormats(registry, { amount: '0', day: '2026-12-20', at: '2026-12-20T09:30:00Z' }));
    const source = expectOk(
      resolveSource(registry, { scope: SCOPE, now: new Date('2026-12-20T08:05:00.000Z') }, issued.ref),
    );
    const expanded = expand(source);
    expect(
      validateSnapshot(
        {
          protocol: 'iui/1.0',
          catalog: 'base/1',
          surfaceId: 'sf_7n2',
          revision: 1,
          status: 'open',
          title: '格式校验',
          summary: '校验三种格式的取值。',
          view: expanded.view,
          data: expanded.data,
          actions: expanded.actions,
          origin: { actionSource: 'template' },
        },
        CAPS,
      ).ok,
    ).toBe(true);
  });

  it('变更检查人工与 AI 的 set：非法取值整批拒绝并按变更顺序报首错', () => {
    const snapshot = expectOk(validateSnapshot(formatSnapshot(), CAPS));
    expect(userWritablePaths(snapshot.view)).toContain('/form/amount');
    expect(aiWritablePaths(snapshot.view)).toContain('/form/amount');
    expect(expectOk(validateChanges([{ op: 'set', path: '/form/amount', value: '-12.30' }], snapshot)).length).toBe(1);
    expect(validateChanges([{ op: 'set', path: '/form/amount', value: null }], snapshot).ok).toBe(true);
    for (const value of ['abc', '', ' 1', '1\n', 12.5]) {
      const error = expectCode(
        validateChanges([{ op: 'set', path: '/form/amount', value }], snapshot),
        'INVALID_FIELD',
      );
      expect(error.path, String(value)).toBe('/form/amount');
    }
    // 合法在前、非法在后的混批：整批拒绝，指向变更顺序上的第一处非法。
    const mixed = expectCode(
      validateChanges(
        [
          { op: 'set', path: '/form/note', value: ' 01 abc\n' },
          { op: 'set', path: '/form/day', value: '2026-02-30' },
          { op: 'set', path: '/form/at', value: '2026-12-20T09:30:00' },
        ],
        snapshot,
      ),
      'INVALID_FIELD',
    );
    expect(mixed.path).toBe('/form/day');
    expect(validateChanges([{ op: 'set', path: '/form/note', value: '01 1,000 1e3' }], snapshot).ok).toBe(true);
  });

  it('整对象与整数组替换逐叶核对，嵌套行的错误指向实际行下标', () => {
    const snapshot = expectOk(validateSnapshot(formatSnapshot(), CAPS));
    const nested = expectCode(
      validateChanges([{ op: 'set', path: '/form/rows/1/items/0/amount', value: '+1' }], snapshot),
      'INVALID_FIELD',
    );
    expect(nested.path).toBe('/form/rows/1/items/0/amount');
    expect(
      validateChanges([{ op: 'set', path: '/form/rows/1/items/0/amount', value: '0.00' }], snapshot).ok,
    ).toBe(true);
    const wholeForm = expectCode(
      validateChanges([{ op: 'set', path: '/form', value: { amount: '1.00', day: '2026-13-01' } }], snapshot),
      'INVALID_FIELD',
    );
    expect(wholeForm.path).toBe('/form/day');
    expect(
      validateChanges(
        [{ op: 'set', path: '/form', value: { amount: '0', at: '2026-12-20T09:30:00Z', day: '2000-02-29', rows: [] } }],
        snapshot,
      ).ok,
    ).toBe(true);

    // 绑定到数组本身的表单：整数组替换逐行核对。
    const rowsView = {
      modes: ['inline'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['rows'] },
        {
          id: 'rows',
          type: 'Form',
          bind: '/rows',
          writable: 'both',
          schema: {
            type: 'array',
            items: { type: 'object', properties: { amount: { type: 'string', format: 'decimal' } } },
          },
        },
      ],
      actions: [],
    };
    const rowsSnapshot = expectOk(
      validateSnapshot(
        snapshotWith({ view: rowsView, data: { rows: [{ amount: '1.00' }, { amount: '2.00' }] }, actions: [] }),
        CAPS,
      ),
    );
    const replaced = expectCode(
      validateChanges([{ op: 'set', path: '/rows', value: [{ amount: '1.00' }, { amount: 'x' }] }], rowsSnapshot),
      'INVALID_FIELD',
    );
    expect(replaced.path).toBe('/rows/1/amount');
    expect(validateChanges([{ op: 'set', path: '/rows', value: [{ amount: '-0.5' }] }], rowsSnapshot).ok).toBe(true);
    expect(validateChanges([{ op: 'set', path: '/rows', value: [] }], rowsSnapshot).ok).toBe(true);

    // 空集合可以整体填入：填入的行同样逐叶核对。
    const empty = expectOk(validateSnapshot(formatSnapshot({ rows: [] }), CAPS));
    const filled = expectCode(
      validateChanges([{ op: 'set', path: '/form/rows', value: [{ amount: '1.00' }, { amount: 'abc' }] }], empty),
      'INVALID_FIELD',
    );
    expect(filled.path).toBe('/form/rows/1/amount');
  });

  it('还原后复验候选快照：初值非法时单字段与整卡还原都被拒绝', () => {
    const snapshot = expectOk(validateSnapshot(formatSnapshot(), CAPS));
    const reset = expectOk(validateChanges([{ op: 'reset', path: '/form/amount' }], snapshot));
    const dirty = expectCode(candidateAfter(snapshot, reset, { form: { amount: 'abc' } }), 'INVALID_FIELD');
    expect(dirty.path).toBe('/form/amount');
    const resetAll = expectOk(validateChanges([{ op: 'resetAll' }], snapshot));
    const all = expectCode(
      candidateAfter(snapshot, resetAll, { form: { ...FORMAT_FORM, amount: 'abc' } }),
      'INVALID_FIELD',
    );
    expect(all.path).toBe('/form/amount');
    // 合法初值：还原后的候选快照通过，数据回到初值。
    const clean = expectOk(candidateAfter(snapshot, reset, { form: { ...FORMAT_FORM, amount: '0' } }));
    expect(canonicalize(clean.data)).toBe(canonicalize({ form: { ...FORMAT_FORM, amount: '0' } }));
  });

  it('日历与偏移规则：闰年、月天数、时区上下界', () => {
    const rules = [
      ['day', '2000-02-29', true],
      ['day', '2400-02-29', true],
      ['day', '1900-02-29', false],
      ['day', '2100-02-29', false],
      ['day', '2026-04-31', false],
      ['day', '2026-2-01', false],
      ['day', '0001-01-01', true],
      ['day', '0000-01-01', false],
      ['at', '2026-12-20T09:30:00.5+08:00', true],
      ['at', '2026-12-20T09:30:00Z', true],
      ['at', '2026-12-20T09:30:00-14:00', true],
      ['at', '2026-12-20T09:30:00+14:00', true],
      ['at', '2026-12-20T09:30:00+14:01', false],
      ['at', '2026-12-20T09:30:00-00:00', false],
      ['at', '2026-12-20T09:30:00+08:00\n', false],
      ['at', '2026-12-20t09:30:00z', false],
      ['at', '2026-12-20T09:30:60Z', false],
      ['at', '2026-12-20T24:00:00Z', false],
    ] as const;
    for (const [field, value, ok] of rules) {
      const accepted = validateSnapshot(formatSnapshot({ ...FORMAT_FORM, [field]: value }), CAPS).ok;
      expect(accepted, `${field} ${JSON.stringify(value)}`).toBe(ok);
    }
  });

  it('发布 Schema 的通用 dataValue 不套正则，取值只在运行时按绑定核对', () => {
    const validate = new Ajv2020({ strict: false, allErrors: true }).compile(readSchema());
    const raw = formatSnapshot({ amount: 'abc', note: ' 01\n' });
    expect(validate(raw)).toBe(true);
    expectCode(validateSnapshot(raw, CAPS), 'INVALID_FIELD');
    const schema = readSchema() as {
      $defs: { dataSchema: { properties: { format: { enum: string[]; description: string } } } };
    };
    const format = schema.$defs.dataSchema.properties.format;
    expect(format.enum).toEqual(['date', 'date-time', 'decimal']);
    expect(format.description).toContain('^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$');
    expect(format.description).toContain('闰年');
    expect(format.description).toContain('14:00');
    expect(format.description).toContain('-00:00');
  });

  it('格式向量：三种格式的取值在创建、快照与来源三个入口同判', () => {
    const vector = readVector('formats.json') as {
      cases: { name: string; format: 'decimal' | 'date' | 'date-time' | null; value: unknown; ok: boolean }[];
    };
    // 用例的 format 对应夹具里的字段；null 是不带格式的普通文本。
    const FIELD_OF = { decimal: 'amount', date: 'day', 'date-time': 'at' } as const;
    const registry = createSourceRegistry();
    expect(registry.register(formatsTemplate()).ok).toBe(true);
    expect(vector.cases.length).toBeGreaterThan(0);
    for (const testCase of vector.cases) {
      const field = testCase.format === null ? 'note' : FIELD_OF[testCase.format];
      const form = { [field]: testCase.value };
      const issued = issueFormats(registry, form);
      const results: [string, Result<unknown>][] = [
        ['模型内联', validateIntent(formatIntent(form), CAPS)],
        ['宿主快照', validateSnapshot(formatSnapshot(form), CAPS)],
        ['来源签发', issued],
      ];
      for (const [entry, result] of results) {
        expect(result.ok, `${testCase.name}（${entry}）`).toBe(testCase.ok);
        if (result.ok || testCase.ok) continue;
        expect(result.error.code, `${testCase.name}（${entry}）`).toBe('INVALID_FIELD');
        expect(result.error.path, `${testCase.name}（${entry}）`).toBe(`/form/${field}`);
      }
      if (!testCase.ok || !issued.ok) continue;
      // 合法初值签发后展开，候选快照在快照入口复验通过。
      const source = expectOk(
        resolveSource(registry, { scope: SCOPE, now: new Date('2026-12-20T08:05:00.000Z') }, issued.value.ref),
      );
      const expanded = expand(source);
      expect(
        validateSnapshot(
          {
            ...snapshotWith(),
            view: expanded.view,
            data: expanded.data,
            actions: expanded.actions,
            origin: { actionSource: 'template' },
          },
          CAPS,
        ).ok,
        `${testCase.name}（展开后复验）`,
      ).toBe(true);
    }
  });
});
