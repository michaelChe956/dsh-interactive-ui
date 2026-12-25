// @vitest-environment jsdom
/**
 * 渲染器登记与外壳 SurfaceView 的行为用例。
 *
 * 控制器是内存假控制器（fake-controller.ts）；对 @iui/core 只做类型引用，只有「组字状态」那组用例
 * 用真实控制器核对组字状态的清除。
 * 渲染器在 beforeAll 里各登记一次：同一 type 重复登记会抛错，用例之间共享同一份定义。
 * 用例直接引入外壳与登记模块，不经会登记全部内置渲染器的公共入口：这是与内置实现隔开的独立模块作用域，
 * 用例因此可以登记自己的测试渲染器。
 */
import { readFileSync } from 'node:fs';
import { useLayoutEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi, type Mock } from 'vitest';
import { SurfaceController, type ConflictState } from '@iui/core';
import type {
  ActionDescriptor,
  ActionRequest,
  Component,
  ComponentType,
  HostPort,
  SurfaceSnapshot,
  SurfaceStatus,
  ValidationState,
  Writable,
} from '@iui/protocol';
import { SurfaceView, type SurfaceViewProps } from '../src/SurfaceView.js';
import { defaultTheme, type Theme } from '../src/theme.js';
import { hasRenderer, registerRenderer, type RendererContext, type RendererDefinition, type SurfaceIntent } from '../src/catalog.js';
import { FakeSurfaceController, asController, type FakeFlags } from './fake-controller.js';
import { at, sourceFiles } from './sources.js';

// ---------- 测试渲染器 ----------

/** 内容字段一律作为 React 子节点输出：转义由 React 负责。 */
const TEXT: RendererDefinition = {
  type: 'Text',
  version: '1.0.0',
  validateProps: () => true,
  render: (props, ctx) => (
    <p data-testid="text" {...sliceAttributes(ctx)}>
      {String(props.label ?? '')}
      {String(props.text ?? '')}
      {String(props.html ?? '')}
    </p>
  ),
};

/** 各节点最近一次渲染拿到的 emit，按它获准的地址登记：用例借它模拟渲染器发出意图，也用来保留旧闭包。 */
const emitters = new Map<string, RendererContext['emit']>();

/** 把节点拿到的切片摘要写进 DOM：用例据此核对渲染器实际读到了什么。 */
function sliceAttributes(ctx: RendererContext): Record<string, string> {
  const slice = ctx.state.data;
  const address = slice.kind === 'value' ? slice.address : undefined;
  return {
    'data-keys': Object.keys(ctx.state).sort().join(','),
    'data-kind': slice.kind,
    'data-path': address?.path ?? '',
    'data-value': address === undefined ? '' : (JSON.stringify(address.value) ?? ''),
    'data-exists': address === undefined ? '' : String(address.exists),
    'data-writable': address === undefined ? '' : String(address.writable),
    'data-composing': ctx.state.composing == null ? '' : `${ctx.state.composing.path}:${ctx.state.composing.text}`,
  };
}

/** 非受控输入：DOM 值留在节点上，用来验证组件 ID 是稳定 key。 */
const INPUT: RendererDefinition = {
  type: 'TextInput',
  version: '1.0.0',
  validateProps: () => true,
  render: (props, ctx) => {
    const slice = ctx.state.data;
    if (slice.kind === 'value') emitters.set(slice.address.path, ctx.emit);
    return (
      <label>
        <span>{props.label}</span>
        <input id={`${ctx.idPrefix}-input`} data-testid="input" defaultValue="" {...sliceAttributes(ctx)} />
      </label>
    );
  },
  readonlyFallback: (props, ctx) => (
    <span data-testid="readonly-input" {...sliceAttributes(ctx)}>
      {props.label}
      （只读）
    </span>
  ),
};

const NUMBER: RendererDefinition = {
  type: 'NumberInput',
  version: '1.0.0',
  validateProps: () => true,
  render: () => <input data-testid="number" />,
};

const GROUP: RendererDefinition = {
  type: 'Group',
  version: '1.0.0',
  validateProps: () => true,
  render: (props) => <h3 data-testid="group-title">{props.label}</h3>,
};

const ACTIONS: RendererDefinition = {
  type: 'ActionBar',
  version: '1.0.0',
  validateProps: () => true,
  render: (props, ctx) => {
    emitters.set(`actions:${props.id}`, ctx.emit);
    return (
    <div data-testid="actions">
      <button type="button" onClick={() => ctx.announce('已展开说明')}>
        播报
      </button>
      <button type="button" onClick={() => ctx.emit({ type: 'local-action', actionId: 'explain' })}>
        解释
      </button>
      <button type="button" onClick={() => ctx.emit({ type: 'local-action', actionId: 'pick', payload: { id: 7 } })}>
        选择
      </button>
    </div>
    );
  },
};

/** label 不是「正常」就抛错，用来验证错误边界。 */
const CHART: RendererDefinition = {
  type: 'Chart',
  version: '1.0.0',
  validateProps: () => true,
  render: (props) => {
    if (props.label !== '正常') {
      throw new Error('渲染器出错');
    }
    return <p data-testid="chart">{props.label}</p>;
  },
};

/** 记录渲染与只读回退各自拿到的上下文：键名与整份状态，用来核对可读范围。 */
const probes: Array<{ path: 'render' | 'readonlyFallback'; keys: string[]; surfaceId: string; state: RendererContext['state'] }> = [];
const describeContext = (path: 'render' | 'readonlyFallback', ctx: RendererContext): void => {
  probes.push({ path, keys: Object.keys(ctx).sort(), surfaceId: ctx.surfaceId, state: ctx.state });
};

const PROBE: RendererDefinition = {
  type: 'Choice',
  version: '1.0.0',
  validateProps: () => true,
  render: (_props, ctx) => {
    describeContext('render', ctx);
    const slice = ctx.state.data;
    if (slice.kind === 'value') emitters.set(slice.address.path, ctx.emit);
    return (
      <button type="button" data-testid="choice" {...sliceAttributes(ctx)}>
        选项
      </button>
    );
  },
  readonlyFallback: (_props, ctx) => {
    describeContext('readonlyFallback', ctx);
    const slice = ctx.state.data;
    if (slice.kind === 'value') emitters.set(`readonly:${slice.address.path}`, ctx.emit);
    return (
      <span data-testid="choice-readonly" {...sliceAttributes(ctx)}>
        选项（只读）
      </span>
    );
  },
};

/** 忽略坏字段、照样输出控件的渲染器：只有外壳在调用前拒绝坏数据，坏组件才渲染不出控件。 */
const FORM: RendererDefinition = {
  type: 'Form',
  version: '1.0.0',
  validateProps: () => true,
  render: (props, ctx) => {
    emitters.set(`form:${props.id}`, ctx.emit);
    const slice = ctx.state.data;
    return (
      <div data-testid="form" data-keys={Object.keys(ctx.state).sort().join(',')} data-slice={JSON.stringify(slice)}>
        {slice.kind === 'form'
          ? slice.addresses.map((address) => (
              <label key={address.path} data-path={address.path} data-writable={String(address.writable)} data-exists={String(address.exists)}>
                <span>{address.path}</span>
                <input data-testid="form-input" data-path={address.path} defaultValue={JSON.stringify(address.value)} />
              </label>
            ))
          : null}
      </div>
    );
  },
};

const TABLE: RendererDefinition = {
  type: 'Table',
  version: '1.0.0',
  validateProps: () => true,
  render: (props, ctx) => {
    emitters.set(`table:${props.id}`, ctx.emit);
    const slice = ctx.state.data;
    return (
      <div
        data-testid="table"
        data-columns={slice.kind === 'table' ? slice.columns.join(',') : ''}
        data-slice={JSON.stringify(slice)}
      >
        {slice.kind === 'table'
          ? slice.rows.map((row) => (
              <p key={row.key} data-key={row.key}>
                {JSON.stringify(row.cells)}
              </p>
            ))
          : null}
      </div>
    );
  },
};

let dateRenders = 0;
const DATE: RendererDefinition = {
  type: 'DateInput',
  version: '1.0.0',
  validateProps: (props) => props.label !== '拒绝',
  render: () => {
    dateRenders += 1;
    return <input data-testid="date-input" />;
  },
};

// ---------- 夹具 ----------

const text = (id: string, label: string): Component => ({ id, type: 'Text', label });
const input = (id: string, label: string): Component => ({ id, type: 'TextInput', label, bind: `/${id}` });

function snapshot(components: Component[], patch: Partial<SurfaceSnapshot> = {}): SurfaceSnapshot {
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'surface-1',
    revision: 1,
    status: 'open',
    title: '费用报销',
    summary: '请核对发票信息',
    view: { modes: ['inline', 'fullscreen'], root: components[0]?.id ?? '', components, actions: [] },
    data: {},
    actions: [],
    ...patch,
  };
}

const inline = (components: Component[], flags: Partial<FakeFlags> = {}) =>
  new FakeSurfaceController(snapshot(components), flags);

/** 被拒绝的写意图的返回值，与控制器只读时的拒绝同形。 */
const REFUSED = { ok: false, changed: false, reason: 'read-only' };

/** 一张声明了本地动作 explain 的卡片；申请与有效描述符可按用例改写，未给出的动作不进卡片。 */
function localCard(
  actions: Record<string, { request?: Partial<ActionRequest>; descriptor?: Partial<ActionDescriptor> }> = { explain: {} },
  component: Component = { id: 'actions', type: 'ActionBar', actionId: 'explain' },
): SurfaceSnapshot {
  const entries = Object.entries(actions);
  return snapshot([component], {
    view: {
      modes: ['inline', 'fullscreen'],
      root: component.id,
      components: [component],
      actions: entries.map(([id, { request }]) => ({ id, kind: 'local' as const, ...request })),
    },
    actions: entries.map(([id, { descriptor }]) => ({
      id,
      kind: 'local' as const,
      prepare: 'none' as const,
      executable: true,
      terminal: false,
      ...descriptor,
    })),
  });
}

/** 读根元素上的自定义属性：兼容不保存内联自定义属性的样式实现。 */
function customProperty(element: HTMLElement, name: string): string {
  const value = element.style.getPropertyValue(name);
  if (value !== '') {
    return value;
  }
  return new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`).exec(element.getAttribute('style') ?? '')?.[1]?.trim() ?? '';
}

const live = (): HTMLElement => document.querySelector('.iui-surface__live') as HTMLElement;

/** 宿主只提供打开入口；关闭不能依赖控制器发出契约外通知。 */
function fullscreenHost(components: Component[], flags: Partial<FakeFlags> = {}) {
  const fake = new FakeSurfaceController(snapshot(components), flags);
  function Host() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          展开
        </button>
        {open && <SurfaceView controller={asController(fake)} mode="fullscreen" />}
      </>
    );
  }
  const view = render(<Host />);
  const trigger = view.getByText('展开') as HTMLButtonElement;
  return {
    fake,
    trigger,
    open: () => {
      trigger.focus();
      fireEvent.click(trigger);
    },
    ...view,
  };
}

const READONLY_STATUSES: readonly SurfaceStatus[] = ['submitting', 'uncertain', 'submitted', 'partial', 'closed', 'expired'];
const STATUS_LABEL: Record<SurfaceStatus, string> = {
  open: '',
  submitting: '提交中',
  uncertain: '结果待核对',
  submitted: '已提交',
  partial: '部分生效',
  closed: '已关闭',
  expired: '已过期',
};
const EDITABLE = 'input, textarea, select, button:not(.iui-surface__close)';

beforeAll(() => {
  for (const definition of [TEXT, INPUT, NUMBER, GROUP, ACTIONS, CHART, PROBE, FORM, TABLE, DATE]) {
    registerRenderer(definition);
  }
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = '';
  vi.restoreAllMocks();
  emitters.clear();
  probes.length = 0;
});

describe('渲染器登记', () => {
  it('同一 type 第二次登记抛错，目录外类型与不完整的定义被拒绝', () => {
    expect(() => registerRenderer({ ...TEXT, version: '2.0.0' })).toThrow(/重复登记/);
    expect(() => registerRenderer({ ...TEXT, type: 'Marquee' as ComponentType })).toThrow(/组件目录/);
    expect(() => registerRenderer({ ...TEXT, version: ' ' })).toThrow(/版本/);
    expect(() => registerRenderer({ ...TEXT, render: undefined as unknown as RendererDefinition['render'] })).toThrow(
      /render/,
    );
    expect(() =>
      registerRenderer({ ...TEXT, type: 'Badge', validateProps: undefined as unknown as RendererDefinition['validateProps'] }),
    ).toThrow(/validateProps/);
    expect(hasRenderer('Text')).toBe(true);
    expect(hasRenderer('Stack')).toBe(false);
  });

  it('未登记的组件渲染为安全文本回退', () => {
    const container = render(<SurfaceView controller={asController(inline([{ id: 'm1', type: 'Metric', label: '合计金额' }]))} mode="inline" />).container;
    expect(container.querySelector('[data-iui-id="m1"] .iui-unknown')?.textContent).toBe('合计金额：暂不支持的内容');
  });

  it('props 非法的组件同样回退，不调用渲染器', () => {
    const invalid: unknown[] = [
      { id: 'a', type: 'Text', label: { html: '<b>粗体</b>' } },
      { id: 7, type: 'Text', label: '数字 ID' },
      { id: 'c', type: 'Text', children: '不是数组' },
      { id: 'd', type: 'Text', options: [{ value: 1, label: '选项' }] },
      { id: 'e', type: 'Text', writable: 'everyone' },
      null,
    ];
    for (const component of invalid) {
      const container = render(<SurfaceView controller={asController(inline([component as Component]))} mode="inline" />).container;
      expect(container.querySelector('[data-testid="text"]')).toBeNull();
      expect(container.querySelector('.iui-unknown')).not.toBeNull();
    }
  });

  it('渲染器抛错被错误边界捕获为安全文本，其余组件照常显示', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // React 在开发态用伪造的 DOM 事件捕获渲染异常，jsdom 会把它当作未捕获错误打印；
    // 这里的异常由错误边界接住，按浏览器约定阻止默认上报即静音。
    const handled = (event: ErrorEvent) => event.preventDefault();
    window.addEventListener('error', handled);
    try {
      expectCrashIsolated();
    } finally {
      window.removeEventListener('error', handled);
    }
  });

  function expectCrashIsolated(): void {
    const fake = inline([
      { id: 'g', type: 'Group', label: '概览', children: ['c', 't'] },
      { id: 'c', type: 'Chart', label: '坏数据' },
      text('t', '说明文字'),
    ]);
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
    expect(container.querySelector('[data-iui-id="c"] .iui-unknown')?.textContent).toBe('坏数据：此内容暂时无法显示');
    expect(container.querySelector('[data-testid="group-title"]')?.textContent).toBe('概览');
    expect(container.querySelector('[data-iui-id="t"]')?.textContent).toBe('说明文字');

    // 新快照到达后边界复位，渲染器重新尝试。
    act(() =>
      fake.update({
        snapshot: snapshot([
          { id: 'g', type: 'Group', label: '概览', children: ['c', 't'] },
          { id: 'c', type: 'Chart', label: '正常' },
          text('t', '说明文字'),
        ]),
      }),
    );
    expect(container.querySelector('[data-iui-id="c"] [data-testid="chart"]')?.textContent).toBe('正常');
  }

  it('子项顺序按 children，组件 ID 是稳定 key', () => {
    const group = (children: string[]): Component => ({ id: 'g', type: 'Group', label: '字段', children });
    const fake = inline([group(['b', 'a']), input('a', '甲'), input('b', '乙')]);
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
    const labels = () =>
      [...container.querySelectorAll('[data-iui-id="g"] > .iui-node > label > span')].map((node) => node.textContent);
    expect(labels()).toEqual(['乙', '甲']);

    const typed = container.querySelector('[data-iui-id="b"] input') as HTMLInputElement;
    fireEvent.change(typed, { target: { value: '你好' } });
    act(() => fake.update({ snapshot: snapshot([group(['a', 'b']), input('a', '甲'), input('b', '乙')]) }));
    expect(labels()).toEqual(['甲', '乙']);
    expect(container.querySelector('[data-iui-id="b"] input')).toBe(typed);
    expect(typed.value).toBe('你好');
  });

  it('含特殊字符的组件 ID 不会生成重复的表单 ID', () => {
    const fake = inline([
      { id: 'g', type: 'Group', children: ['a/b', 'a_b'] },
      input('a/b', '第一项'),
      input('a_b', '第二项'),
    ]);
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
    const [first, second] = container.querySelectorAll('input');
    expect(first?.id).toBeTruthy();
    expect(second?.id).toBeTruthy();
    expect(first?.id).not.toBe(second?.id);
  });

  it('本人不可写的组件只走只读回退', () => {
    const scoped = (id: string, label: string, writable: Writable): Component => ({
      id,
      type: 'TextInput',
      label,
      bind: `/${id}`,
      writable,
    });
    const components: Component[] = [
      { id: 'g', type: 'Group', children: ['n', 'a', 'u', 'b', 'x'] },
      scoped('n', '系统填写', 'none'),
      scoped('a', 'AI 建议', 'ai'),
      scoped('u', '本人可改', 'user'),
      scoped('b', '双方可写', 'both'),
      { id: 'x', type: 'NumberInput', label: '数量', bind: '/x', writable: 'ai' },
    ];
    const { container } = render(<SurfaceView controller={asController(inline(components))} mode="inline" />);
    expect([...container.querySelectorAll('[data-testid="readonly-input"]')].map((node) => node.textContent)).toEqual([
      '系统填写（只读）',
      'AI 建议（只读）',
    ]);
    expect(container.querySelector('[data-iui-id="n"] input, [data-iui-id="a"] input, [data-iui-id="x"] input')).toBeNull();
    expect(container.querySelector('[data-iui-id="x"] .iui-unknown')?.textContent).toBe('数量：只读内容');
    expect(container.querySelectorAll('[data-iui-id="g"] input')).toHaveLength(2);
  });

  it('根组件 ID 更换时不沿用旧 DOM 与旧控件值', () => {
    const fake = inline([input('a', '甲')]);
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
    const before = container.querySelector('[data-iui-id="a"] input') as HTMLInputElement;
    fireEvent.change(before, { target: { value: '草稿' } });

    act(() => fake.update({ snapshot: snapshot([input('b', '乙')]) }));
    const after = container.querySelector('[data-iui-id="b"] input') as HTMLInputElement | null;
    expect(after).not.toBe(before);
    expect(after?.value).toBe('');
  });

  it('协议固定属性不合法的组件在调用渲染器前就回退为安全文本', () => {
    const bad: unknown[] = [
      { id: 'f1', type: 'Form', fieldMeta: [null] },
      { id: 'f2', type: 'Form', fieldMeta: [{ path: 'name', label: '姓名', writable: 'user' }] },
      { id: 'f3', type: 'Form', fieldMeta: [{ path: '/name', label: '', writable: 'user' }] },
      { id: 'f4', type: 'Form', options: [null] },
      { id: 't1', type: 'TextInput', label: '字段', fieldMeta: [{ path: '/name', label: '姓名', writable: 'user' }] },
      { id: 't2', type: 'TextInput', label: '字段', schema: '不是对象' },
      { id: 't4', type: 'TextInput', label: '字段', schema: null },
      { id: 't5', type: 'TextInput', label: '字段', schema: [] },
      { id: 't6', type: 'TextInput', label: '字段', uiSchema: 'x' },
      { id: 'f5', type: 'Form', schema: [] },
      { id: 'f6', type: 'Form', uiSchema: false },
      { id: 'g1', type: 'Group', label: '分组', writable: 'user' },
      JSON.parse('{"id":"t3","type":"TextInput","label":"字段","constructor":"污染"}'),
    ];
    const controls = '[data-testid="form-input"], [data-testid="input"], [data-testid="group-title"]';
    for (const component of bad) {
      const container = render(<SurfaceView controller={asController(inline([component as Component]))} mode="inline" />).container;
      expect(container.querySelector(controls)).toBeNull();
      expect(container.querySelector('.iui-unknown')).not.toBeNull();
      cleanup();
    }
  });

  it('validateProps 拒绝或抛错的组件不调用渲染器', () => {
    registerRenderer({
      ...DATE,
      type: 'FileList',
      validateProps: () => {
        throw new Error('校验抛错');
      },
    });
    dateRenders = 0;
    const mount = (component: Component) =>
      render(<SurfaceView controller={asController(inline([component]))} mode="inline" />).container;
    for (const component of [
      { id: 'd', type: 'DateInput', label: '拒绝' },
      { id: 'f', type: 'FileList', label: '任意' },
    ]) {
      const container = mount(component as Component);
      expect(container.querySelector('[data-testid="date-input"]')).toBeNull();
      expect(container.querySelector('.iui-unknown')?.textContent).toBe('无法显示的内容');
      cleanup();
    }
    expect(dateRenders).toBe(0);
    expect(mount({ id: 'd', type: 'DateInput', label: '通过' }).querySelector('[data-testid="date-input"]')).not.toBeNull();
  });

  it('非 Form 的对象扩展原样到达渲染器，非对象、数组与 null 被拒绝', () => {
    const received: unknown[] = [];
    registerRenderer({
      type: 'Badge',
      version: '1.0.0',
      validateProps: (props) => {
        received.push(props.schema, props.uiSchema);
        return true;
      },
      render: (props, ctx) => (
        <p data-testid="badge" data-kind={ctx.state.data.kind}>
          {JSON.stringify([props.schema, props.uiSchema])}
        </p>
      ),
    });
    const schema = { properties: {} };
    const uiSchema = { options: { nav: false } };
    const mount = (extension: Record<string, unknown>) =>
      render(<SurfaceView controller={asController(inline([{ id: 'b', type: 'Badge', label: '徽标', ...extension }]))} mode="inline" />).container;

    const extended = mount({ schema, uiSchema });
    expect([...new Set(received)]).toEqual([schema, uiSchema]);
    expect(extended.querySelector('[data-testid="badge"]')?.textContent).toBe(JSON.stringify([schema, uiSchema]));
    // 扩展不派生字段：徽标仍是无绑定的展示组件。
    expect(extended.querySelector('[data-testid="badge"]')?.getAttribute('data-kind')).toBe('none');

    for (const extension of [{ schema: 1 }, { schema: [{}] }, { schema: null }, { uiSchema: 'x' }, { uiSchema: [] }]) {
      cleanup();
      const container = mount(extension);
      expect(container.querySelector('[data-testid="badge"]')).toBeNull();
      expect(container.querySelector('.iui-unknown')).not.toBeNull();
    }
  });

});

describe('获准数据切片', () => {
  const OWN = '本地址的值';
  const OTHER = '另一个控件的值';
  const SECRET = '未绑定字段的值';
  const QUEUED = '排队中的私密值';
  const COMPOSING = '别人正在组合的文字';
  const conflict: ConflictState = {
    remote: null,
    paths: [{ path: '/secret', local: '冲突里的本地值', remote: '冲突里的远端值' }],
    errors: [],
  };
  const COMMANDS = ['edit', 'flush', 'dispose', 'applyRemote', 'confirmResetAll', 'controller'];
  const mount = (fake: FakeSurfaceController, onLocalIntent?: Mock) => {
    const props: SurfaceViewProps =
      onLocalIntent === undefined ? { controller: asController(fake), mode: 'inline' } : { controller: asController(fake), mode: 'inline', onLocalIntent };
    const view = render(<SurfaceView {...props} />);
    return { ...view, attributes: (selector: string) => (view.container.querySelector(selector) as HTMLElement).dataset };
  };
  const formPaths = (container: HTMLElement, id: string) =>
    [...container.querySelectorAll(`[data-iui-id="${id}"] label[data-path]`)].map((node) => [
      node.getAttribute('data-path'),
      node.getAttribute('data-writable'),
    ]);

  it('渲染器与只读回退只拿到卡片标量和自己的地址，拿不到整卡状态或其他字段', () => {
    const fake = new FakeSurfaceController(
      snapshot(
        [
          { id: 'g', type: 'Group', children: ['c', 'r', 'n'] },
          { id: 'c', type: 'Choice', label: '类型', bind: '/kind', writable: 'user' },
          { id: 'r', type: 'Choice', label: '系统给定', bind: '/given', writable: 'none' },
          text('n', '说明'),
        ],
        { data: { kind: { name: OWN }, given: OTHER, secret: SECRET } },
      ),
      {
        unsaved: true,
        inFlight: [{ op: 'set', path: '/secret', value: QUEUED }],
        conflict,
        composing: '/given',
        composingText: COMPOSING,
      },
    );
    const { container } = mount(fake);

    expect(new Set(probes.map((probe) => probe.path))).toEqual(new Set(['readonlyFallback', 'render']));
    const writable = probes.find((probe) => probe.path === 'render');
    const readonly = probes.find((probe) => probe.path === 'readonlyFallback');
    for (const probe of probes) {
      // 上下文只有这七项；状态只有卡片标量、自己的切片与本地址的输入法文字。
      expect(probe.keys).toEqual(['announce', 'emit', 'idPrefix', 'mode', 'state', 'surfaceId', 'theme']);
      // 卡片标识只是不透明标识：渲染器拿它按卡暂存自己的临时状态。
      expect(probe.surfaceId).toBe('surface-1');
      expect(Object.keys(probe.state).sort()).toEqual(['card', 'composing', 'data']);
      expect(COMMANDS.filter((name) => name in probe.state)).toEqual([]);
      expect(probe.state.card).toEqual({ status: 'open', revoked: false, unsaved: true, canSubmit: false, validationFresh: true });
    }
    // 各自只读得到自己的地址；未绑定字段、排队中的请求与冲突内容都不在上下文里。
    expect(JSON.stringify(writable?.state)).toContain(OWN);
    expect(JSON.stringify(readonly?.state)).toContain(OTHER);
    expect(JSON.stringify(writable?.state)).not.toContain(OTHER);
    expect(JSON.stringify(readonly?.state)).not.toContain(OWN);
    for (const probe of probes) {
      for (const hidden of [SECRET, QUEUED, '冲突里的本地值', '冲突里的远端值']) {
        expect(JSON.stringify(probe.state)).not.toContain(hidden);
      }
    }
    // 正在组合的文字只属于组合中的那个地址。
    const composing = (selector: string) => container.querySelector(selector)?.getAttribute('data-composing');
    expect(composing('[data-testid="choice"]')).toBe('');
    expect(composing('[data-testid="choice-readonly"]')).toBe(`/given:${COMPOSING}`);
  });

  it('切片是深冻结的副本，与控制器内部的对象隔离', () => {
    const fake = new FakeSurfaceController(
      snapshot([{ id: 'c', type: 'Choice', label: '类型', bind: '/kind' }], { data: { kind: { name: OWN, tags: ['x'] } } }),
    );
    mount(fake);
    const state = probes[0]?.state;
    const value = state?.data.kind === 'value' ? state.data.address.value : undefined;
    const tags = typeof value === 'object' && value !== null && 'tags' in value ? value.tags : undefined;
    expect(value).toEqual({ name: OWN, tags: ['x'] });
    expect(value).not.toBe(fake.data['kind']);
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(tags)).toBe(true);
  });

  it('普通绑定只读写自己的精确地址；只读展示与无绑定组件没有写权限', () => {
    const fake = new FakeSurfaceController(
      snapshot(
        [
          { id: 'g', type: 'Group', children: ['a', 'b', 'm', 'z', 'n'] },
          { id: 'a', type: 'TextInput', label: '甲', bind: '/a' },
          { id: 'b', type: 'TextInput', label: '乙', bind: '/b' },
          { id: 'm', type: 'Text', label: '摘要', bind: '/c' },
          { id: 'z', type: 'TextInput', label: '缺失', bind: '/missing' },
          text('n', '说明'),
        ],
        { data: { a: '甲值', b: '乙值', c: '丙值', d: '丁值' } },
      ),
    );
    const { attributes } = mount(fake);
    expect(attributes('[data-iui-id="a"] input')).toMatchObject({ kind: 'value', path: '/a', value: '"甲值"', exists: 'true', writable: 'true' });
    expect(attributes('[data-iui-id="b"] input')).toMatchObject({ kind: 'value', path: '/b', value: '"乙值"', writable: 'true' });
    expect(attributes('[data-iui-id="m"] [data-testid="text"]')).toMatchObject({ kind: 'value', path: '/c', value: '"丙值"', writable: 'false' });
    expect(attributes('[data-iui-id="n"] [data-testid="text"]')).toMatchObject({ kind: 'none', path: '', value: '' });
    // 当前数据里没有的地址：exists 为 false，不给值。
    expect(attributes('[data-iui-id="z"] input')).toMatchObject({ kind: 'value', path: '/missing', value: '', exists: 'false' });
    // 他人字段与未绑定字段的值都不在输入甲拿到的切片里。
    for (const secret of ['乙值', '丁值', '"丙值"']) {
      expect(attributes('[data-iui-id="a"] input')['value']).not.toContain(secret);
    }
  });

  it('同址可用：输入与表单声明同一个地址时，双方都能读写它', () => {
    const fake = new FakeSurfaceController(
      snapshot(
        [
          { id: 'g', type: 'Group', children: ['f', 't'] },
          { id: 'f', type: 'Form', bind: '/invoice', schema: { type: 'object', properties: { title: { type: 'string' } } } },
          { id: 't', type: 'TextInput', label: '标题', bind: '/invoice/title' },
        ],
        { data: { invoice: { title: '原题' } } },
      ),
    );
    const edit = vi.spyOn(fake, 'edit').mockReturnValue({ ok: true, changed: true });
    const { container, attributes } = mount(fake);
    expect(formPaths(container, 'f')).toEqual([['/invoice/title', 'true']]);
    expect((container.querySelector('[data-testid="form-input"]') as HTMLInputElement).defaultValue).toBe('"原题"');
    expect(attributes('[data-iui-id="t"] input')).toMatchObject({ path: '/invoice/title', value: '"原题"', writable: 'true' });

    expect(emitters.get('form:f')?.({ type: 'edit', path: '/invoice/title', value: '新题' })).toEqual({ ok: true, changed: true });
    expect(emitters.get('/invoice/title')?.({ type: 'edit', path: '/invoice/title', value: '新题' })).toEqual({ ok: true, changed: true });
    expect(edit.mock.calls).toEqual([
      ['/invoice/title', '新题'],
      ['/invoice/title', '新题'],
    ]);
  });

  it('同前缀不同表：表单只拿到本表声明的地址，另一张表声明的地址即使可写也不归它', () => {
    const fake = new FakeSurfaceController(
      snapshot(
        [
          { id: 'g', type: 'Group', children: ['fa', 'fb'] },
          { id: 'fa', type: 'Form', bind: '/sheet', schema: { type: 'object', properties: { a: { type: 'string' } } } },
          { id: 'fb', type: 'Form', bind: '/sheet', schema: { type: 'object', properties: { b: { type: 'string' } } } },
        ],
        { data: { sheet: { a: '甲', b: '乙', c: '丙' } } },
      ),
    );
    const edit = vi.spyOn(fake, 'edit').mockReturnValue({ ok: true, changed: true });
    const { container } = mount(fake);
    expect(formPaths(container, 'fa')).toEqual([['/sheet/a', 'true']]);
    expect(formPaths(container, 'fb')).toEqual([['/sheet/b', 'true']]);
    expect(container.querySelector('[data-iui-id="fa"]')?.textContent).not.toContain('丙');

    const emit = emitters.get('form:fa') as RendererContext['emit'];
    expect(emit({ type: 'edit', path: '/sheet/a', value: '改甲' })).toEqual({ ok: true, changed: true });
    // /sheet/b 在全视图本人可写清单里，但声明它的是另一张表。
    expect(emit({ type: 'edit', path: '/sheet/b', value: '改乙' })).toEqual(REFUSED);
    // 数据里有、没有任何表单声明的地址。
    expect(emit({ type: 'reset', path: '/sheet/c' })).toEqual(REFUSED);
    expect(edit.mock.calls).toEqual([['/sheet/a', '改甲']]);
  });

  it('过期行：当前数据里已不存在的行地址不进入切片，也不可写', () => {
    const fake = new FakeSurfaceController(
      snapshot(
        [
          {
            id: 'f',
            type: 'Form',
            bind: '/doc',
            schema: { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } } } } },
            fieldMeta: [
              { path: '/doc/rows/0/name', label: '第 1 行', writable: 'user', materialized: true },
              { path: '/doc/rows/1/name', label: '第 2 行', writable: 'user', materialized: true },
              { path: '/doc/rows/2/name', label: '第 3 行', writable: 'user', materialized: true },
            ],
          },
        ],
        { data: { doc: { rows: [{ name: '甲' }, { name: '乙' }] } } },
      ),
    );
    const edit = vi.spyOn(fake, 'edit').mockReturnValue({ ok: true, changed: true });
    const { container } = mount(fake);
    expect(formPaths(container, 'f')).toEqual([
      ['/doc/rows/0/name', 'true'],
      ['/doc/rows/1/name', 'true'],
    ]);
    const emit = emitters.get('form:f') as RendererContext['emit'];
    expect(emit({ type: 'edit', path: '/doc/rows/1/name', value: '改乙' })).toEqual({ ok: true, changed: true });
    // 第 3 行的声明还在，但当前数据只剩两行。
    expect(emit({ type: 'edit', path: '/doc/rows/2/name', value: '改丙' })).toEqual(REFUSED);
    expect(edit.mock.calls).toEqual([['/doc/rows/1/name', '改乙']]);
  });

  it('父集合元数据不让表单拿到整个集合：只保留本表的真实叶字段，未声明的列不外露', () => {
    const fake = new FakeSurfaceController(
      snapshot(
        [
          {
            id: 'f',
            type: 'Form',
            bind: '/doc',
            schema: { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } } } } },
            // 展开后的常见形态：父集合一条物化元数据，加上每个行叶字段自己的物化元数据。
            fieldMeta: [
              { path: '/doc/rows', label: '行', writable: 'user', materialized: true },
              { path: '/doc/rows/0/name', label: '第 1 行', writable: 'user', materialized: true },
              { path: '/doc/rows/1/name', label: '第 2 行', writable: 'user', materialized: true },
            ],
          },
        ],
        { data: { doc: { rows: [{ name: '甲', secret: '不外露的列' }, { name: '乙', secret: '同样不外露' }] } } },
      ),
    );
    const edit = vi.spyOn(fake, 'edit').mockReturnValue({ ok: true, changed: true });
    const { container, attributes } = mount(fake);
    expect(formPaths(container, 'f')).toEqual([
      ['/doc/rows/0/name', 'true'],
      ['/doc/rows/1/name', 'true'],
    ]);
    for (const hidden of ['不外露', 'secret']) {
      expect(attributes('[data-testid="form"]').slice).not.toContain(hidden);
      expect(container.textContent).not.toContain(hidden);
    }
    // 整个集合地址与未声明的列既不在切片里也不可写；本表的真实叶字段照常可写。
    const emit = emitters.get('form:f') as RendererContext['emit'];
    expect(emit({ type: 'edit', path: '/doc/rows', value: [] })).toEqual(REFUSED);
    expect(emit({ type: 'edit', path: '/doc/rows/0/secret', value: 'x' })).toEqual(REFUSED);
    expect(emit({ type: 'edit', path: '/doc/rows/1/name', value: '改乙' })).toEqual({ ok: true, changed: true });
    expect(edit.mock.calls).toEqual([['/doc/rows/1/name', '改乙']]);
  });

  it('表格只读：只投影声明列；宿主可信页到位前不给行，组件页码与绑定字典都不能自授权', () => {
    const tables: Array<[Component, string]> = [
      [{ id: 't', type: 'Table', bind: '/items', columns: ['name', 'qty'], page: 0, pageSize: 2 }, 'name,qty'],
      [{ id: 't', type: 'Table', bind: '/items', columns: ['name'] }, 'name'],
      [{ id: 't', type: 'Table', bind: '/list', columns: ['name'], page: 0 }, 'name'],
      [{ id: 't', type: 'Table', bind: '/items' }, ''],
      // 没有绑定的表格没有数据切片，声明列仍在它自己的配置里。
      [{ id: 't', type: 'Table', columns: ['name'], page: 0 }, ''],
    ];
    for (const [component, columns] of tables) {
      cleanup();
      const fake = new FakeSurfaceController(
        snapshot([component], {
          data: { items: { k2: { name: '乙', qty: 2, secret: '不外露的列' }, k1: { name: '甲', qty: 1 } }, list: [{ name: '丙' }] },
        }),
      );
      const edit = vi.spyOn(fake, 'edit').mockReturnValue({ ok: true, changed: true });
      const { container, attributes } = mount(fake);
      // 声明列照常投影；行要等宿主交付可信页，组件自己的页码、页大小与绑定字典都换不来行。
      expect(attributes('[data-testid="table"]').columns).toBe(columns);
      expect(container.querySelectorAll('[data-key]')).toHaveLength(0);
      for (const hidden of ['甲', '乙', '丙', '不外露']) {
        expect(attributes('[data-testid="table"]').slice).not.toContain(hidden);
        expect(container.textContent).not.toContain(hidden);
      }
      // 表格不写：任何地址的写意图都不到达控制器。
      expect(emitters.get('table:t')?.({ type: 'edit', path: '/items/k1/name', value: 'x' })).toEqual(REFUSED);
      expect(emitters.get('table:t')?.({ type: 'edit', path: '/items', value: {} })).toEqual(REFUSED);
      expect(edit).not.toHaveBeenCalled();
    }
  });

  it('跨域拒绝：输入只能写自己的精确地址，越界意图与整卡意图不到达控制器', () => {
    const fake = new FakeSurfaceController(
      snapshot([
        { id: 'g', type: 'Group', children: ['a', 'b', 'n'] },
        { id: 'a', type: 'TextInput', label: '甲', bind: '/a' },
        { id: 'b', type: 'TextInput', label: '乙', bind: '/b' },
        text('n', '说明'),
      ]),
    );
    const edit = vi.spyOn(fake, 'edit').mockReturnValue({ ok: true, changed: true });
    const reset = vi.spyOn(fake, 'reset').mockReturnValue({ ok: true, changed: true });
    const flush = vi.spyOn(fake, 'flush').mockResolvedValue({ ok: true });
    const confirmResetAll = vi.spyOn(fake, 'confirmResetAll').mockResolvedValue({ ok: true });
    const closeView = vi.spyOn(fake, 'closeView');
    const onLocalIntent = vi.fn();
    mount(fake, onLocalIntent);
    const emit = emitters.get('/a') as RendererContext['emit'];
    const anything = emit as (intent: unknown) => unknown;

    expect(emit({ type: 'edit', path: '/a', value: '甲' })).toEqual({ ok: true, changed: true });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledWith('/a', '甲');
    expect(emit({ type: 'reset', path: '/a' })).toEqual({ ok: true, changed: true });

    // 同卡另一个可写地址、没人声明的地址、整卡命令、节点没有声明的本地动作：一律拒绝。
    expect(emit({ type: 'edit', path: '/b', value: '越界' })).toEqual(REFUSED);
    expect(emit({ type: 'reset', path: '/b' })).toEqual(REFUSED);
    expect(emit({ type: 'blur', path: '/b' })).toBeUndefined();
    expect(emit({ type: 'composition-start', path: '/b' })).toBeUndefined();
    expect(emit({ type: 'edit', path: '/c', value: '未声明' })).toEqual(REFUSED);
    expect(emit({ type: 'local-action', actionId: 'explain' })).toBeUndefined();
    expect(anything({ type: 'flush' })).toBeUndefined();
    expect(anything({ type: 'reset-all-request' })).toBeUndefined();
    expect(anything({ type: 'reset-all-confirm', request: { token: 't', count: 1, revision: 1, generation: 1 } })).toBeUndefined();
    expect(anything({ type: 'close-view' })).toBeUndefined();

    expect(edit).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(flush).not.toHaveBeenCalled();
    expect(confirmResetAll).not.toHaveBeenCalled();
    expect(closeView).not.toHaveBeenCalled();
    expect(onLocalIntent).not.toHaveBeenCalled();
  });
});

describe('意图发送者', () => {
  const mount = (fake: FakeSurfaceController, onLocalIntent: Mock) => {
    render(<SurfaceView controller={asController(fake)} mode="inline" onLocalIntent={onLocalIntent} />);
    return emitters.get('actions:actions') as RendererContext['emit'];
  };
  const action = { id: 'actions', type: 'ActionBar', actionId: 'explain' } as Component;

  it('本地动作在节点声明的 actionId 与申请、有效描述符一致且可执行时才转交宿主', () => {
    const onLocalIntent = vi.fn().mockReturnValue('已受理');
    const emit = mount(new FakeSurfaceController(localCard({ explain: {}, pick: {} })), onLocalIntent);
    // 合法：节点声明了 explain，申请与有效描述符都是 local 且可执行。
    expect(emit({ type: 'local-action', actionId: 'explain', payload: { id: 7 } })).toBe('已受理');
    expect(onLocalIntent).toHaveBeenCalledWith('explain', { id: 7 });
    // 错号：pick 同样是获准的本地动作，但不是这个节点声明的。
    expect(emit({ type: 'local-action', actionId: 'pick' })).toBeUndefined();
    expect(onLocalIntent).toHaveBeenCalledTimes(1);
  });

  it('申请或有效描述符不是 local、不可执行，或卡片里没有这个动作时不转交', () => {
    const variants: Array<[Record<string, { request?: Partial<ActionRequest>; descriptor?: Partial<ActionDescriptor> }>, Component]> = [
      [{ explain: { request: { kind: 'tool' } } }, action],
      [{ explain: { descriptor: { kind: 'tool' } } }, action],
      [{ explain: { descriptor: { executable: false } } }, action],
      [{ explain: {} }, { id: 'actions', type: 'ActionBar' }],
      [{ explain: {} }, { id: 'actions', type: 'ActionBar', actionId: 'other' }],
    ];
    for (const [actions, component] of variants) {
      const onLocalIntent = vi.fn();
      const emit = mount(new FakeSurfaceController(localCard(actions, component)), onLocalIntent);
      expect(emit({ type: 'local-action', actionId: component.actionId ?? 'explain' })).toBeUndefined();
      expect(onLocalIntent).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('只读回退发出的本地动作不转交宿主', () => {
    const onLocalIntent = vi.fn();
    render(
      <SurfaceView
        controller={asController(
          new FakeSurfaceController(
            localCard({ explain: {} }, { id: 'c', type: 'Choice', label: '类型', bind: '/kind', writable: 'none', actionId: 'explain' }),
          ),
        )}
        mode="inline"
        onLocalIntent={onLocalIntent}
      />,
    );
    expect(screen.getByTestId('choice-readonly')).not.toBeNull();
    const emit = emitters.get('readonly:/kind') as RendererContext['emit'];
    expect(emit).toBeTypeOf('function');
    expect(emit({ type: 'local-action', actionId: 'explain' })).toBeUndefined();
    expect(emit({ type: 'edit', path: '/kind', value: 'x' })).toEqual(REFUSED);
    expect(onLocalIntent).not.toHaveBeenCalled();
  });

  const refusedEdit = { ok: false, changed: false, reason: 'read-only' as const };
  const acceptedEdit = { ok: true, changed: true };
  /** 单节点的姓名输入，路径可以换，用来构造换绑往返。 */
  const bound = (path: string, patch: Partial<SurfaceSnapshot> = {}): SurfaceSnapshot =>
    snapshot([{ id: 'name', type: 'TextInput', label: '姓名', bind: path }], patch);
  /** 姓名输入挂在分组下面；分组的孩子列表决定它是否还在树上。 */
  const grouped = (children: string[]): SurfaceSnapshot => snapshot([{ id: 'g', type: 'Group', children }, input('name', '姓名')]);
  /** 渲染后取姓名输入的回调并确认它可用。 */
  const mounted = (fake: FakeSurfaceController, mode: 'inline' | 'fullscreen' = 'inline') => {
    const view = render(<SurfaceView controller={asController(fake)} mode={mode} />);
    const emit = emitters.get('/name') as RendererContext['emit'];
    return { ...view, emit };
  };

  it('离开 open、撤权、冲突、换绑、改声明或移除节点后再恢复，旧回调永久失效且新回调可用', () => {
    const conflict: ConflictState = { remote: null, paths: [], errors: [] };
    const declaredReadonly = snapshot([{ id: 'name', type: 'TextInput', label: '姓名', bind: '/name', writable: 'none' }]);
    const roundTrips: Array<[string, (fake: FakeSurfaceController) => void]> = [
      [
        'open → submitting → open',
        (fake) => {
          fake.update({ snapshot: bound('/name', { status: 'submitting' }) });
          fake.update({ snapshot: bound('/name') });
        },
      ],
      [
        '撤权 → 恢复',
        (fake) => {
          fake.update({ revoked: true });
          fake.update({ revoked: false });
        },
      ],
      [
        '冲突 → 解决',
        (fake) => {
          fake.update({ conflict });
          fake.update({ conflict: null });
        },
      ],
      [
        '/name → /other → /name',
        (fake) => {
          fake.update({ snapshot: bound('/other') });
          fake.update({ snapshot: bound('/name') });
        },
      ],
      [
        '改写声明 → 改回',
        (fake) => {
          fake.update({ snapshot: declaredReadonly });
          fake.update({ snapshot: bound('/name') });
        },
      ],
      [
        '移除节点 → 加回',
        (fake) => {
          fake.update({ snapshot: grouped([]) });
          fake.update({ snapshot: grouped(['name']) });
        },
      ],
    ];
    for (const [name, roundTrip] of roundTrips) {
      cleanup();
      const fake = new FakeSurfaceController(name === '移除节点 → 加回' ? grouped(['name']) : bound('/name'));
      const edit = vi.spyOn(fake, 'edit').mockReturnValue(acceptedEdit);
      const { emit: before } = mounted(fake);
      expect(before({ type: 'edit', path: '/name', value: '往返前' }), name).toEqual(acceptedEdit);

      // 两次通知之间不渲染：界面只看到恢复后的状态，旧回调仍必须作废。
      act(() => roundTrip(fake));
      expect(before({ type: 'edit', path: '/name', value: '往返后' }), name).toEqual(refusedEdit);
      const after = emitters.get('/name') as RendererContext['emit'];
      expect(after, name).not.toBe(before);
      expect(after({ type: 'edit', path: '/name', value: '新回调' }), name).toEqual(acceptedEdit);
      expect(edit.mock.calls, name).toEqual([
        ['/name', '往返前'],
        ['/name', '新回调'],
      ]);
    }
  });

  it('全屏关闭后旧回调永久失效；重新展开得到的新回调可用', () => {
    const fake = new FakeSurfaceController(bound('/name'));
    const edit = vi.spyOn(fake, 'edit').mockReturnValue(acceptedEdit);
    const view = render(<SurfaceView controller={asController(fake)} mode="fullscreen" />);
    const before = emitters.get('/name') as RendererContext['emit'];
    expect(before({ type: 'edit', path: '/name', value: '展开中' })).toEqual(acceptedEdit);

    // 关闭：对话框自己收起，外壳还挂着。关闭前交出的回调作废。
    fireEvent.click(screen.getByRole('button', { name: '关闭全屏' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(before({ type: 'edit', path: '/name', value: '关闭后' })).toEqual(refusedEdit);
    expect(edit).toHaveBeenCalledTimes(1);

    // 宿主再次展开：重新挂载的全屏视图交出新的回调，旧的仍无效。
    view.unmount();
    render(<SurfaceView controller={asController(fake)} mode="fullscreen" />);
    expect(emitters.get('/name')?.({ type: 'edit', path: '/name', value: '重新展开' })).toEqual(acceptedEdit);
    expect(before({ type: 'edit', path: '/name', value: '再次尝试' })).toEqual(refusedEdit);
    expect(edit.mock.calls).toEqual([
      ['/name', '展开中'],
      ['/name', '重新展开'],
    ]);
  });

  it('全屏切回内嵌再展开后，切换前的回调永久失效', () => {
    const fake = new FakeSurfaceController(bound('/name'));
    const edit = vi.spyOn(fake, 'edit').mockReturnValue(acceptedEdit);
    const { emit: before, rerender } = mounted(fake, 'fullscreen');
    expect(before({ type: 'edit', path: '/name', value: '全屏中' })).toEqual(acceptedEdit);

    rerender(<SurfaceView controller={asController(fake)} mode="inline" />);
    rerender(<SurfaceView controller={asController(fake)} mode="fullscreen" />);
    expect(before({ type: 'edit', path: '/name', value: '再展开后' })).toEqual(refusedEdit);
    expect(emitters.get('/name')?.({ type: 'edit', path: '/name', value: '新回调' })).toEqual(acceptedEdit);
    expect(edit.mock.calls).toEqual([
      ['/name', '全屏中'],
      ['/name', '新回调'],
    ]);
  });

  it('主题更新与不改变声明或授权的数据刷新保留当前回调', () => {
    const fake = new FakeSurfaceController(bound('/name'));
    const edit = vi.spyOn(fake, 'edit').mockReturnValue(acceptedEdit);
    const { emit: before, rerender } = mounted(fake);

    rerender(<SurfaceView controller={asController(fake)} mode="inline" theme={{ className: 'studio-theme' }} />);
    expect(before({ type: 'edit', path: '/name', value: '换主题后' })).toEqual(acceptedEdit);
    // 新的快照对象、同样的声明：只是数据刷新。
    act(() => fake.update({ snapshot: bound('/name', { revision: 2 }), unsaved: true }));
    expect(before({ type: 'edit', path: '/name', value: '数据刷新后' })).toEqual(acceptedEdit);
    // 别的节点换了声明，与本节点无关。
    act(() => fake.update({ snapshot: snapshot([input('name', '姓名'), text('note', '说明')]) }));
    expect(before({ type: 'edit', path: '/name', value: '旁节点变化后' })).toEqual(acceptedEdit);
    expect(edit.mock.calls).toEqual([
      ['/name', '换主题后'],
      ['/name', '数据刷新后'],
      ['/name', '旁节点变化后'],
    ]);
  });

  it('换同 ID 控制器、卸载或重挂之后，旧回调不再到达控制器', () => {
    const first = new FakeSurfaceController(bound('/name'));
    const editFirst = vi.spyOn(first, 'edit').mockReturnValue(acceptedEdit);
    const { emit: afterFirstMount, rerender, unmount } = mounted(first);

    // 换成同一张卡的另一个控制器：旧回调属于旧实例，两个控制器都不被调用。
    const second = new FakeSurfaceController(bound('/name'));
    const editSecond = vi.spyOn(second, 'edit').mockReturnValue(acceptedEdit);
    rerender(<SurfaceView controller={asController(second)} mode="inline" />);
    expect(afterFirstMount({ type: 'edit', path: '/name', value: '旧实例' })).toEqual(refusedEdit);
    expect(editFirst).not.toHaveBeenCalled();
    expect(editSecond).not.toHaveBeenCalled();
    expect(emitters.get('/name')?.({ type: 'edit', path: '/name', value: '新实例' })).toEqual(acceptedEdit);

    // 卸载后失效；重挂得到的是新的回调，旧回调仍无效。
    const beforeUnmount = emitters.get('/name') as RendererContext['emit'];
    unmount();
    expect(beforeUnmount({ type: 'edit', path: '/name', value: '卸载后' })).toEqual(refusedEdit);
    const third = new FakeSurfaceController(bound('/name'));
    const editThird = vi.spyOn(third, 'edit').mockReturnValue(acceptedEdit);
    render(<SurfaceView controller={asController(third)} mode="inline" />);
    expect(beforeUnmount({ type: 'edit', path: '/name', value: '重挂后' })).toEqual(refusedEdit);
    expect(afterFirstMount({ type: 'edit', path: '/name', value: '重挂后' })).toEqual(refusedEdit);
    expect(emitters.get('/name')?.({ type: 'edit', path: '/name', value: '新挂载' })).toEqual(acceptedEdit);
    expect(editSecond).toHaveBeenCalledTimes(1);
    expect(editThird).toHaveBeenCalledTimes(1);
  });
});

describe('内容安全', () => {
  it('脚本与 HTML 内容只落为文本节点，不执行', () => {
    const pwn = vi.fn();
    Object.assign(window, { __pwn: pwn });
    const { container } = render(
      <SurfaceView
        controller={asController(
          inline([
            { id: 'g', type: 'Group', children: ['t1', 'm1'] },
            {
              id: 't1',
              type: 'Text',
              label: '<script>window.__pwn(1)</script>',
              text: '<img src=x onerror="window.__pwn(2)">',
              html: '<a href="javascript:window.__pwn(3)">点我</a>',
            },
            { id: 'm1', type: 'Metric', label: '<img src=x onerror="window.__pwn(4)">' },
          ]),
        )}
        mode="inline"
      />,
    );
    expect(container.querySelectorAll('script, img, a, iframe, object, embed, [href], [src], [onerror]')).toHaveLength(0);
    expect(pwn).not.toHaveBeenCalled();
    expect(container.querySelector('[data-iui-id="t1"]')?.textContent).toBe(
      '<script>window.__pwn(1)</script><img src=x onerror="window.__pwn(2)"><a href="javascript:window.__pwn(3)">点我</a>',
    );
    expect([...container.querySelectorAll('[data-iui-id="t1"] *')].map((node) => node.tagName)).toEqual(['P']);
    expect(container.querySelector('[data-iui-id="m1"] .iui-unknown')?.textContent).toBe(
      '<img src=x onerror="window.__pwn(4)">：暂不支持的内容',
    );
  });

  it('源码对 @iui/core 只有类型引用', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          if (line.includes('@iui/core') && !/^import type\b/.test(line)) {
            offenders.push(`${at(file, index)} ${line.trim()}`);
          }
        });
    }
    expect(offenders).toEqual([]);
  });

  it('源码不含禁止的接口', () => {
    const FORBIDDEN: readonly [RegExp, string][] = [
      [/dangerouslySetInnerHTML/, 'dangerouslySetInnerHTML'],
      [/<script\b/i, '<script>'],
      [/\beval\s*\(/, 'eval'],
      [/new Function\b/, 'new Function'],
      [/\bfetch\s*\(/, 'fetch'],
      [/XMLHttpRequest/, 'XMLHttpRequest'],
      [/<select\b/i, '原生 <select>'],
      [/window\.(confirm|alert)\b/, 'window.confirm/alert'],
    ];
    const found: string[] = [];
    for (const file of sourceFiles()) {
      const lines = readFileSync(file, 'utf8').split('\n');
      for (const [pattern, name] of FORBIDDEN) {
        lines.forEach((line, index) => {
          if (pattern.test(line)) {
            found.push(`${name} @ ${at(file, index)}`);
          }
        });
      }
    }
    expect(found).toEqual([]);
  });
});

describe('主题', () => {
  it('defaultTheme 的 17 个变量与字体栈应用到根元素', () => {
    const container = render(<SurfaceView controller={asController(inline([]))} mode="inline" />).container;
    const element = container.firstElementChild as HTMLElement;
    expect(element.classList.contains('iui-surface')).toBe(true);
    expect(element.classList.contains('iui-surface--inline')).toBe(true);
    for (const [name, value] of Object.entries(defaultTheme.variables ?? {})) {
      expect(customProperty(element, name)).toBe(value);
    }
    expect(customProperty(element, '--ink')).toBe('#1f2430');
    expect(customProperty(element, '--iui-font')).toBe('"PingFang SC","Microsoft YaHei",sans-serif');
  });

  it('传入 theme.variables 与 className 时覆盖默认值', () => {
    const theme: Theme = { variables: { '--ink': '#101820', '--bg': 'rgb(1, 2, 3)' }, className: 'studio-theme' };
    const container = render(<SurfaceView controller={asController(inline([]))} mode="inline" theme={theme} />).container;
    const element = container.firstElementChild as HTMLElement;
    expect(element.classList.contains('studio-theme')).toBe(true);
    expect(element.classList.contains('iui-surface')).toBe(true);
    expect(customProperty(element, '--ink')).toBe('#101820');
    expect(customProperty(element, '--bg')).toBe('rgb(1, 2, 3)');
    // 未给出的变量沿用默认值。
    expect(customProperty(element, '--line')).toBe('#e3e6ee');
  });
});

describe('全屏', () => {
  const dialog = (): HTMLElement => screen.getByRole('dialog');

  it('打开后焦点进入对话框、滚动锁定，并带 dialog 语义', () => {
    const { container, open } = fullscreenHost([{ id: 'actions', type: 'ActionBar' }]);
    open();
    expect(dialog().getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog().getAttribute('aria-labelledby') ?? '')?.textContent).toBe('费用报销');
    expect(dialog().contains(document.activeElement)).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');
    // 对话框挂在 body 上，不在卡片容器里；主题变量随根元素带过去。
    expect(container.contains(dialog())).toBe(false);
    const element = document.querySelector('.iui-surface--fullscreen') as HTMLElement;
    expect(element.classList.contains('iui-surface')).toBe(true);
    expect(customProperty(element, '--ink')).toBe('#1f2430');
  });

  it('Tab 与 Shift+Tab 在对话框内循环', () => {
    fullscreenHost([{ id: 'actions', type: 'ActionBar' }]).open();
    const buttons = [...dialog().querySelectorAll<HTMLElement>('button')];
    const [close, , , last] = buttons;
    expect(document.activeElement).toBe(close);
    last?.focus();
    fireEvent.keyDown(last as HTMLElement, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close as HTMLElement, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    // 中间项不拦截，交给浏览器按默认顺序移动。
    buttons[2]?.focus();
    expect(fireEvent.keyDown(buttons[2] as HTMLElement, { key: 'Tab' })).toBe(true);
    expect(fireEvent.keyDown(buttons[2] as HTMLElement, { key: 'Tab', shiftKey: true })).toBe(true);
  });

  it('Esc 关闭并把焦点还给触发器，卡片状态与数据不变', () => {
    const { fake, trigger, open } = fullscreenHost([{ id: 'actions', type: 'ActionBar' }]);
    const before = fake.snapshot;
    const data = fake.data;
    open();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(fake.closeViewCalls).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe('');
    expect(fake.snapshot).toBe(before);
    expect(fake.snapshot.status).toBe('open');
    expect(fake.data).toBe(data);
  });

  it('Esc 关闭全屏时通知宿主收起为内联，卡片留在会话里', () => {
    const fake = new FakeSurfaceController(snapshot([{ id: 'actions', type: 'ActionBar' }]));
    const seen: string[] = [];
    function Host() {
      const [mode, setMode] = useState<'inline' | 'fullscreen'>('inline');
      return (
        <>
          <button type="button" onClick={() => setMode('fullscreen')}>
            展开全屏
          </button>
          <SurfaceView
            controller={asController(fake)}
            mode={mode}
            onLocalIntent={(actionId) => {
              seen.push(actionId);
              if (actionId === 'collapse') setMode('inline');
            }}
          />
        </>
      );
    }
    const view = render(<Host />);
    fireEvent.click(screen.getByText('展开全屏'));
    expect(screen.getByRole('dialog')).not.toBeNull();
    // 全屏模式下外壳只渲染弹层：关掉弹窗要靠宿主切回 inline，内联卡片才会重新出现。
    expect(view.container.querySelector('.iui-surface--inline')).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(seen).toContain('collapse');
    expect(fake.closeViewCalls).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(view.container.querySelector('.iui-surface--inline')).not.toBeNull();
  });

  it('点击遮罩不关闭；关闭按钮才发出关闭请求', () => {
    const { fake, open } = fullscreenHost([{ id: 'actions', type: 'ActionBar' }]);
    open();
    fireEvent.click(document.querySelector('.iui-surface--fullscreen') as HTMLElement);
    fireEvent.click(dialog());
    fireEvent.click(dialog().querySelector('[data-testid="actions"]') as HTMLElement);
    expect(fake.closeViewCalls).toBe(0);
    expect(screen.queryByRole('dialog')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '关闭全屏' }));
    expect(fake.closeViewCalls).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('打开期间背景不可交互，焦点落到对话框外时收回，关闭后恢复', () => {
    const { container, trigger, open } = fullscreenHost([{ id: 'actions', type: 'ActionBar' }]);
    open();
    expect(container.hasAttribute('inert')).toBe(true);
    expect(document.querySelector('.iui-surface--fullscreen')?.hasAttribute('inert')).toBe(false);

    // 焦点被程序移到背景：收回对话框容器，键盘处理不丢。
    trigger.focus();
    expect(document.activeElement).toBe(dialog());
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    expect(container.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it('焦点节点被卸载后焦点回到对话框，Tab 与 Esc 仍被处理', async () => {
    const card = (): Component[] => [input('name', '姓名')];
    const { fake, trigger, open } = fullscreenHost(card());
    open();
    screen.getByTestId('input').focus();
    expect(document.activeElement).toBe(screen.getByTestId('input'));

    // 卡片变为只读：输入控件被卸载，对话框保留。
    await act(async () => fake.update({ snapshot: snapshot(card(), { status: 'submitted' }) }));
    expect(document.querySelector('[data-testid="input"]')).toBeNull();
    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(document.activeElement).toBe(dialog());

    fireEvent.keyDown(dialog(), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭全屏' }));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(fake.closeViewCalls).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('只读', () => {
  it('revoked 时不渲染组件树，只显示安全摘要', () => {
    const privateCard = (): Component[] => [
      { id: 'g', type: 'Group', children: ['t', 'i', 'actions'] },
      text('t', '私有内容'),
      input('i', '私有字段'),
      { id: 'actions', type: 'ActionBar' },
    ];
    for (const mode of ['inline', 'fullscreen'] as const) {
      const fake = inline(privateCard(), { revoked: true });
      const { container, unmount } = render(<SurfaceView controller={asController(fake)} mode={mode} />);
      expect(document.querySelector('.iui-node')).toBeNull();
      expect(container.querySelector(EDITABLE)).toBeNull();
      expect(document.querySelector('[data-testid="actions"]')).toBeNull();
      expect(document.body.textContent).not.toContain('私有');
      // 全屏时标题已在对话框头部，摘要里不再重复。
      expect(document.querySelector('.iui-surface__summary')?.textContent).toBe(
        mode === 'inline' ? '费用报销已撤权请核对发票信息' : '已撤权请核对发票信息',
      );
      unmount();
    }
  });

  it('状态非 open 时不渲染可编辑控件，只显示摘要', () => {
    const card = (): Component[] => [
      { id: 'g', type: 'Group', children: ['t', 'i', 'n', 'actions'] },
      text('t', '说明文字'),
      input('i', '可改字段'),
      { id: 'n', type: 'NumberInput', label: '数量', bind: '/n' },
      { id: 'actions', type: 'ActionBar' },
    ];
    for (const status of READONLY_STATUSES) {
      const fake = inline(card(), {});
      act(() => fake.update({ snapshot: snapshot(card(), { status }) }));
      const { container, unmount } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
      expect(container.querySelector('.iui-node')).toBeNull();
      expect(container.querySelector(EDITABLE)).toBeNull();
      expect(container.querySelector('.iui-surface__status')?.textContent).toBe(STATUS_LABEL[status]);
      expect(container.querySelector('.iui-surface__summary')?.textContent).toBe(`费用报销${STATUS_LABEL[status]}请核对发票信息`);
      unmount();
    }
  });
});

describe('播报', () => {
  it('状态变化写入 aria-live 区域', () => {
    const conflict: ConflictState = { remote: null, paths: [], errors: [] };
    const fake = inline([text('t', '说明文字')]);
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
    expect(live().getAttribute('aria-live')).toBe('polite');
    // 挂载时不播报。
    expect(live().textContent).toBe('');

    act(() => fake.update({ unsaved: true, validationFresh: false }));
    expect(live().textContent).toBe('有未保存的修改');
    act(() => fake.update({ inFlight: [{ op: 'resetAll' }] }));
    expect(live().textContent).toBe('正在保存修改');
    act(() => fake.update({ unsaved: false, inFlight: null }));
    expect(live().textContent).toBe('修改已保存。预检已过期，提交前需要重新预检');
    act(() => fake.update({ validationFresh: true }));
    expect(live().textContent).toBe('预检已更新');
    act(() => fake.update({ conflict }));
    expect(live().textContent).toBe('检测到版本冲突，请选择重新应用或舍弃本地修改');
    act(() => fake.update({ conflict: null }));
    expect(live().textContent).toBe('冲突已解决');
    act(() => fake.update({ snapshot: snapshot([text('t', '说明文字')], { status: 'submitted' }) }));
    expect(live().textContent).toBe('卡片已提交');
    act(() => fake.update({ revoked: true }));
    expect(live().textContent).toBe('访问已撤回，卡片内容不再可用');
    // 播报区始终在卡片根元素内。
    expect(container.querySelector('[aria-live="polite"]')).toBe(live());
  });

  it('渲染器经 ctx.announce 播报，相同消息重复播报也会写入', () => {
    render(<SurfaceView controller={asController(inline([{ id: 'actions', type: 'ActionBar' }]))} mode="inline" />);
    const first = live().firstElementChild;
    fireEvent.click(screen.getByText('播报'));
    expect(live().textContent).toBe('已展开说明');
    const once = live().firstElementChild;
    fireEvent.click(screen.getByText('播报'));
    expect(live().textContent).toBe('已展开说明');
    expect(live().firstElementChild).not.toBe(once);
    expect(once).not.toBe(first);
  });
});

describe('订阅', () => {
  it('控制器通知后重渲染，换控制器时改订，卸载后退订', () => {
    const fake = inline([text('t', '旧内容')]);
    const other = inline([text('t', '另一张卡')]);
    const { container, rerender, unmount } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
    expect(fake.listenerCount).toBe(1);
    expect(container.textContent).toContain('旧内容');

    act(() => fake.update({ snapshot: snapshot([text('t', '新内容')]) }));
    expect(container.textContent).toContain('新内容');
    expect(container.textContent).not.toContain('旧内容');

    rerender(<SurfaceView controller={asController(other)} mode="inline" />);
    expect(fake.listenerCount).toBe(0);
    expect(other.listenerCount).toBe(1);

    unmount();
    expect(other.listenerCount).toBe(0);
    expect(() => other.update({ unsaved: true })).not.toThrow();
  });

  it('本地动作按钮只在节点声明的范围内转交给宿主', () => {
    const onLocalIntent = vi.fn();
    render(<SurfaceView controller={asController(new FakeSurfaceController(localCard({ explain: {}, pick: {} })))} mode="inline" onLocalIntent={onLocalIntent} />);
    fireEvent.click(screen.getByText('解释'));
    expect(onLocalIntent.mock.calls).toEqual([['explain', undefined]]);
    // 选择按钮发出的是 pick：卡片里获准，但不是这个节点声明的动作。
    fireEvent.click(screen.getByText('选择'));
    expect(onLocalIntent.mock.calls).toEqual([['explain', undefined]]);
  });

  it('订阅建立前发生的状态变化不会漏掉', () => {
    const card = (): Component[] => [input('name', '姓名')];
    const fake = inline(card());
    const other = inline(card());
    // 宿主的布局 effect：在卡片挂载（或换到新控制器）的同一次提交里把它切成只读，之后不再发通知。
    function Host({ target }: { target: FakeSurfaceController }) {
      useLayoutEffect(() => {
        target.update({ snapshot: snapshot(card(), { status: 'submitted' }) });
      }, [target]);
      return <SurfaceView controller={asController(target)} mode="inline" />;
    }
    const { container, rerender } = render(<Host target={fake} />);
    expect(fake.listenerCount).toBe(1);
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('.iui-surface__status')?.textContent).toBe('已提交');

    rerender(<Host target={other} />);
    expect(fake.listenerCount).toBe(0);
    expect(other.listenerCount).toBe(1);
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('.iui-surface__status')?.textContent).toBe('已提交');
  });
});

describe('组字状态', () => {
  it('组字中进入冲突：composition-end 仍到达控制器并清除组字状态，冲突解决后同一字段可正常编辑、canSubmit 恢复', async () => {
    // 带来源与预检的内联卡：排空保存后预检仍然新鲜，canSubmit 才可能为真。
    const origin = { templateFingerprint: 'tf-1', sourceVersion: 'sv-1' };
    const validation = (dataRevision: number): ValidationState => ({
      dataRevision,
      templateFingerprint: 'tf-1',
      sourceVersion: 'sv-1',
      ruleVersion: 'r-1',
      issues: [],
    });
    let current: SurfaceSnapshot = {
      ...snapshot([input('name', '姓名'), input('age', '年龄')], { data: { name: '张三', age: '30' } }),
      origin,
      validation: validation(1),
    };
    const port: HostPort = {
      load: async () => current,
      save: async (_id, mutation) => {
        const data = { ...current.data };
        for (const change of mutation.changes) {
          if (change.op === 'set') {
            data[change.path.slice(1)] = change.value;
          }
        }
        current = { ...current, revision: current.revision + 1, data, validation: validation(current.revision + 1) };
        return current;
      },
      dispatch: async () => {
        throw new Error('用例不派发动作');
      },
      getOperation: async () => {
        throw new Error('用例不查询操作');
      },
      subscribe: () => () => {},
      pickFile: async () => [],
      openFile: async () => {},
    };
    // 不自动保存：由用例显式排空。
    const controller = new SurfaceController(port, current, { initialData: current.data, schedule: () => () => {} });
    render(<SurfaceView controller={controller} mode="inline" />);
    /** 每次都取姓名输入当前这一轮渲染交出的回调：状态往返之后旧回调已作废。 */
    const emitName = (intent: SurfaceIntent): unknown => {
      const emit = emitters.get('/name') as RendererContext['emit'];
      let result: unknown;
      act(() => {
        result = emit(intent);
      });
      return result;
    };

    // 年龄上有一处未保存的修改；姓名正在组字。
    act(() => {
      expect(controller.edit('/age', '31')).toEqual({ ok: true, changed: true });
    });
    expect(emitName({ type: 'composition-start', path: '/name' })).toBeUndefined();
    expect(emitName({ type: 'composition-update', path: '/name', text: 'zhang' })).toBeUndefined();
    expect(controller.composing).toBe('/name');

    // 组字进行中宿主推来更新的版本：本地有未保存修改，卡片进入冲突。
    const remote: SurfaceSnapshot = { ...current, revision: 2, data: { name: '张三', age: '30', city: '北京' }, validation: validation(2) };
    act(() => {
      controller.applyRemote(remote);
    });
    current = remote;
    expect(controller.conflict).not.toBeNull();
    const endComposition = vi.spyOn(controller, 'endComposition');
    expect(emitName({ type: 'composition-end', path: '/name', text: '张四' })).toMatchObject({ ok: false, changed: false, reason: 'conflict' });
    // composition-end 不被外壳拦下：到达控制器，由控制器按自己的门禁拒绝这次写入并清除组字状态。
    expect(endComposition).toHaveBeenCalledWith('/name', '张四');
    expect(controller.composing).toBeNull();
    expect(controller.edit('/name', '李四')).toMatchObject({ ok: false, reason: 'conflict' });
    expect(controller.data['name']).toBe('张三');

    // 冲突解决：同一字段恢复正常编辑，排空保存后可以提交。
    await act(async () => {
      expect(await controller.resolveConflict('discard')).toEqual({ ok: true });
    });
    expect(controller.conflict).toBeNull();
    expect(emitName({ type: 'edit', path: '/name', value: '李四' })).toEqual({ ok: true, changed: true });
    expect(controller.data['name']).toBe('李四');
    expect(controller.canSubmit).toBe(false);
    await act(async () => {
      expect(await controller.flush()).toEqual({ ok: true });
    });
    expect(controller.canSubmit).toBe(true);
  });
});
