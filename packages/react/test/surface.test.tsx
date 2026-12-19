// @vitest-environment jsdom
/**
 * 渲染器登记与外壳 SurfaceView 的行为用例。
 *
 * 控制器是内存假控制器（fake-controller.ts）；对 @iui/core 只做类型引用。
 * 渲染器在 beforeAll 里各登记一次：同一 type 重复登记会抛错，用例之间共享同一份定义。
 */
import { readFileSync } from 'node:fs';
import { useLayoutEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConflictState } from '@iui/core';
import type { Component, ComponentType, SurfaceSnapshot, SurfaceStatus, Writable } from '@iui/protocol';
import {
  SurfaceView,
  defaultTheme,
  hasRenderer,
  registerRenderer,
  type RendererDefinition,
  type SurfaceIntent,
  type Theme,
} from '../src/index.js';
import { FakeSurfaceController, asController, type FakeFlags } from './fake-controller.js';
import { at, sourceFiles } from './sources.js';

// ---------- 测试渲染器 ----------

/** 内容字段一律作为 React 子节点输出：转义由 React 负责。 */
const TEXT: RendererDefinition = {
  type: 'Text',
  version: '1.0.0',
  validateProps: () => true,
  render: (props) => (
    <p data-testid="text">
      {String(props.label ?? '')}
      {String(props.text ?? '')}
      {String(props.html ?? '')}
    </p>
  ),
};

/** 非受控输入：DOM 值留在节点上，用来验证组件 ID 是稳定 key。 */
const INPUT: RendererDefinition = {
  type: 'TextInput',
  version: '1.0.0',
  validateProps: () => true,
  render: (props, ctx) => (
    <label>
      <span>{props.label}</span>
      <input id={`${ctx.idPrefix}-input`} data-testid="input" defaultValue="" />
    </label>
  ),
  readonlyFallback: (props, ctx) => (
    <span data-testid="readonly-input">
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
  render: (_props, ctx) => (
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
  ),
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

/** 记录渲染与只读回退各自拿到的上下文形状。 */
const probes: Array<{ path: 'render' | 'readonlyFallback'; keys: string[]; stateKeys: string[] }> = [];
/** 渲染路径上要发出的意图及其结果。 */
const pendingIntents: SurfaceIntent[] = [];
const emitResults: unknown[] = [];

const PROBE: RendererDefinition = {
  type: 'Choice',
  version: '1.0.0',
  validateProps: () => true,
  render: (_props, ctx) => {
    probes.push({ path: 'render', keys: Object.keys(ctx), stateKeys: 'state' in ctx ? Object.keys(ctx.state) : [] });
    return (
      <button
        type="button"
        data-testid="choice"
        onClick={() => {
          for (const intent of pendingIntents) emitResults.push(ctx.emit(intent));
        }}
      >
        选项
      </button>
    );
  },
  readonlyFallback: (_props, ctx) => {
    probes.push({ path: 'readonlyFallback', keys: Object.keys(ctx), stateKeys: 'state' in ctx ? Object.keys(ctx.state) : [] });
    for (const intent of pendingIntents) emitResults.push(ctx.emit(intent));
    return <span data-testid="choice-readonly">选项（只读）</span>;
  },
};

/** 忽略坏字段、照样输出控件的渲染器：只有外壳在调用前拒绝坏数据，坏组件才渲染不出控件。 */
const FORM: RendererDefinition = {
  type: 'Form',
  version: '1.0.0',
  validateProps: () => true,
  render: () => <input data-testid="form-input" />,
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
  for (const definition of [TEXT, INPUT, NUMBER, GROUP, ACTIONS, CHART, PROBE, FORM, DATE]) {
    registerRenderer(definition);
  }
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = '';
  vi.restoreAllMocks();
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
    expect(hasRenderer('Table')).toBe(false);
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
      { id: 't4', type: 'TextInput', label: '字段', schema: {} },
      { id: 't5', type: 'TextInput', label: '字段', uiSchema: {} },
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

  it('渲染器与只读回退的上下文不含任何控制器命令', () => {
    probes.length = 0;
    const fake = inline([
      { id: 'g', type: 'Group', children: ['c', 'r'] },
      { id: 'c', type: 'Choice', label: '类型', bind: '/kind', writable: 'user' },
      { id: 'r', type: 'Choice', label: '系统给定', bind: '/given', writable: 'none' },
    ]);
    render(<SurfaceView controller={asController(fake)} mode="inline" />);
    const COMMANDS = ['edit', 'flush', 'dispose', 'applyRemote', 'confirmResetAll', 'controller'];
    expect(probes.map((probe) => probe.path)).toEqual(expect.arrayContaining(['readonlyFallback', 'render']));
    for (const probe of probes) {
      expect(COMMANDS.filter((name) => probe.keys.includes(name))).toEqual([]);
      expect(COMMANDS.filter((name) => probe.stateKeys.includes(name))).toEqual([]);
      expect(probe.stateKeys).toEqual(expect.arrayContaining(['data', 'snapshot', 'unsaved', 'revoked']));
    }
  });

  it('渲染器经 emit 提交的意图映射到控制器方法并原样返回结果', async () => {
    pendingIntents.splice(0);
    emitResults.length = 0;
    const fake = inline([{ id: 'c', type: 'Choice', label: '类型', bind: '/kind', writable: 'user' }]);
    const edited = { ok: true, changed: true };
    const saved = { ok: true };
    const edit = vi.spyOn(fake, 'edit').mockReturnValue(edited);
    const flush = vi.spyOn(fake, 'flush').mockResolvedValue(saved);
    render(<SurfaceView controller={asController(fake)} mode="inline" />);
    pendingIntents.push({ type: 'edit', path: '/kind', value: 'A' }, { type: 'flush' });
    fireEvent.click(screen.getByTestId('choice'));
    expect(edit).toHaveBeenCalledWith('/kind', 'A');
    expect(flush).toHaveBeenCalledTimes(1);
    expect(emitResults[0]).toBe(edited);
    await expect(emitResults[1]).resolves.toBe(saved);
  });

  it('只读回退发出的写意图被拒绝，不会触发保存或还原', async () => {
    pendingIntents.splice(0);
    emitResults.length = 0;
    pendingIntents.push(
      { type: 'flush' },
      { type: 'edit', path: '/given', value: 'x' },
      { type: 'reset', path: '/given' },
      { type: 'reset-all-confirm', request: { token: 't', count: 1, revision: 1, generation: 1 } },
      { type: 'local-action', actionId: 'explain' },
    );
    const fake = inline([{ id: 'r', type: 'Choice', label: '系统给定', bind: '/given', writable: 'none' }]);
    const flush = vi.spyOn(fake, 'flush').mockResolvedValue({ ok: true });
    const edit = vi.spyOn(fake, 'edit').mockReturnValue({ ok: true, changed: true });
    const reset = vi.spyOn(fake, 'reset').mockReturnValue({ ok: true, changed: true });
    const confirmResetAll = vi.spyOn(fake, 'confirmResetAll').mockResolvedValue({ ok: true });
    const onLocalIntent = vi.fn();
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" onLocalIntent={onLocalIntent} />);

    expect(container.querySelector('[data-testid="choice-readonly"]')).not.toBeNull();
    expect(flush).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(confirmResetAll).not.toHaveBeenCalled();
    // 拒绝的结果沿用控制器只读时的形状。
    await expect(emitResults[0]).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
    expect(emitResults[1]).toEqual({ ok: false, changed: false, reason: 'read-only' });
    await expect(emitResults[3]).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
    // 非写意图照常转交。
    expect(onLocalIntent).toHaveBeenCalledWith('explain', undefined);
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

  it('本地动作意图经 onLocalIntent 转交给宿主', () => {
    const onLocalIntent = vi.fn();
    render(<SurfaceView controller={asController(inline([{ id: 'actions', type: 'ActionBar' }]))} mode="inline" onLocalIntent={onLocalIntent} />);
    fireEvent.click(screen.getByText('解释'));
    fireEvent.click(screen.getByText('选择'));
    expect(onLocalIntent.mock.calls).toEqual([
      ['explain', undefined],
      ['pick', { id: 7 }],
    ]);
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
