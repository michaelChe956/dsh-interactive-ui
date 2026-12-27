// @vitest-environment jsdom
/**
 * 内置渲染器的行为用例。
 *
 * 经公共入口引入：导入即登记全部内置渲染器，用例不再自己登记。控制器是内存假控制器；可写用例把
 * edit / reset / 组字方法换成会改快照的实现，这样「输入能写回」是真的经外壳回到数据。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_TYPES, type Component, type FieldMeta, type HostPort, type SurfaceSnapshot, type ValidationState } from '@iui/protocol';
import { SurfaceController } from '@iui/core';
import { SurfaceView, hasRenderer } from '../src/index.js';
import { forgetRefusedInputs, refusedCount } from '../src/catalog.js';
import { FakeSurfaceController, asController, type FakeFlags } from './fake-controller.js';
import { SRC, colorLiterals } from './sources.js';

const LONG_CN = '这是一段用来确认长中文不会撑破布局的很长很长的文本内容，'.repeat(6);
const LONG_EN = 'Supercalifragilisticexpialidocious'.repeat(8);

// ---------- 夹具 ----------

const text = (id: string, content: string, extra: Record<string, unknown> = {}): Component => ({ id, type: 'Text', text: content, ...extra });
const input = (id: string, label: string, extra: Record<string, unknown> = {}): Component => ({ id, type: 'TextInput', label, bind: `/${id}`, ...extra });

/** 多个互不引用的顶层组件时自动套一层 Stack：外壳只渲染从根可达的节点。 */
function snapshot(components: Component[], data: Record<string, unknown> = {}, patch: Partial<SurfaceSnapshot> = {}): SurfaceSnapshot {
  const linked = components.some((component) => Array.isArray(component.children) && component.children.some((id) => components.some((other) => other.id === id)));
  const tree: Component[] = !linked && components.length > 1 ? [{ id: 'root', type: 'Stack', children: components.map((component) => component.id) }, ...components] : components;
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'surface-1',
    revision: 1,
    status: 'open',
    title: '图鉴卡片',
    summary: '',
    view: { modes: ['inline', 'fullscreen'], root: tree[0]?.id ?? '', components: tree, actions: [] },
    data,
    actions: [],
    ...patch,
  };
}

interface Mounted {
  readonly fake: FakeSurfaceController;
  readonly container: HTMLElement;
}

function mount(components: Component[], data: Record<string, unknown> = {}, flags: Partial<FakeFlags> = {}): Mounted {
  const fake = new FakeSurfaceController(snapshot(components, data), flags);
  const view = render(<SurfaceView controller={asController(fake)} mode="inline" />);
  return { fake, container: view.container };
}

/** 声明了本地动作的卡片：申请与有效描述符都可执行。 */
function localCard(component: Component, data: Record<string, unknown> = {}): SurfaceSnapshot {
  return {
    ...snapshot([component], data),
    view: {
          modes: ['inline', 'fullscreen'],
          root: component.id,
          components: [component],
          actions: [{ id: 'go', kind: 'local' }],
        },
        actions: [{ id: 'go', kind: 'local', prepare: 'none', executable: true, terminal: false, label: '执行' }],
      };
}

function setPointer(data: Record<string, unknown>, pointer: string, value: unknown): Record<string, unknown> {
  const root: Record<string, unknown> = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
  const segments = pointer.slice(1).split('/');
  let node: Record<string, unknown> = root;
  for (const [index, segment] of segments.entries()) {
    if (index === segments.length - 1) {
      node[segment] = value;
      break;
    }
    const next = node[segment];
    if (typeof next !== 'object' || next === null) {
      node[segment] = {};
    }
    node = node[segment] as Record<string, unknown>;
  }
  return root;
}

const readPointer = (data: Record<string, unknown>, pointer: string): unknown =>
  pointer
    .slice(1)
    .split('/')
    .reduce<unknown>((node, segment) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[segment] : undefined), data);

/** 让假控制器像真实控制器一样受理编辑与还原：改快照里的数据并通知订阅者。 */
function editable(fake: FakeSurfaceController): void {
  const initial = JSON.parse(JSON.stringify(fake.snapshot.data)) as Record<string, unknown>;
  // 与真实控制器同一口径：受理的编辑进入人工保护，受理的还原移出保护。
  vi.spyOn(fake, 'edit').mockImplementation((path, value) => {
    fake.update({ snapshot: { ...fake.snapshot, data: setPointer(fake.data, path, value) }, unsaved: true, protected: [...new Set([...fake.humanTouched, path])] });
    return { ok: true, changed: true };
  });
  vi.spyOn(fake, 'reset').mockImplementation((path) => {
    fake.update({ snapshot: { ...fake.snapshot, data: setPointer(fake.data, path, readPointer(initial, path)) }, unsaved: true, protected: fake.humanTouched.filter((item) => item !== path) });
    return { ok: true, changed: true };
  });
  vi.spyOn(fake, 'beginComposition').mockImplementation(() => undefined);
  vi.spyOn(fake, 'updateComposition').mockImplementation(() => undefined);
  vi.spyOn(fake, 'endComposition').mockImplementation((path, text) => fake.edit(path, text));
  vi.spyOn(fake, 'blur').mockImplementation(() => undefined);
}

/** 组字用例的真实控制器：端口只提供保存，保存由用例显式排空。 */
function realController(components: Component[], data: Record<string, unknown>): SurfaceController {
  const validation: ValidationState = {
    dataRevision: 1,
    templateFingerprint: 'tf-1',
    sourceVersion: 'sv-1',
    ruleVersion: 'r-1',
    issues: [],
  };
  let current: SurfaceSnapshot = {
    ...snapshot(components, data),
    origin: { templateFingerprint: 'tf-1', sourceVersion: 'sv-1' },
    validation,
  };
  const port: HostPort = {
    load: async () => current,
    save: async (_id, mutation) => {
      const next = { ...current.data };
      for (const change of mutation.changes) {
        if (change.op === 'set') {
          next[change.path.slice(1)] = change.value;
        }
      }
      current = {
        ...current,
        revision: current.revision + 1,
        data: next,
        validation: { ...validation, dataRevision: current.revision + 1 },
      };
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
  return new SurfaceController(port, current, { initialData: current.data, schedule: () => () => {} });
}

/** 没有装 jest-dom：按钮的禁用状态直接读 disabled 属性。 */
const isDisabled = (element: HTMLElement): boolean => (element as HTMLButtonElement).disabled === true;
const unknownText = (container: HTMLElement): string | null => container.querySelector('.iui-unknown')?.textContent ?? null;
const nodeOf = (container: HTMLElement, id: string): HTMLElement => container.querySelector(`[data-iui-id="${id}"]`) as HTMLElement;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // 被拒的输入按卡暂存在模块里：用例共用同一个卡片标识，逐个用例清空，互不串扰。
  forgetRefusedInputs('surface-1');
});

// ---------- 登记 ----------

describe('内置渲染器登记', () => {
  it('组件目录的 22 个类型在导入公共入口后都有渲染器', () => {
    expect(COMPONENT_TYPES).toHaveLength(22);
    for (const type of COMPONENT_TYPES) {
      expect(hasRenderer(type), type).toBe(true);
    }
  });

  it('渲染器源码没有硬编码色值、网络调用与全局状态访问', () => {
    const files = readdirSync(SRC, { recursive: true })
      .map(String)
      .filter((file) => /\.(ts|tsx)$/.test(file))
      .map((file) => join(SRC, file));
    expect(files.length).toBeGreaterThan(8);
    const colors = files.flatMap((file) => colorLiterals(readFileSync(file, 'utf8'), 'ts').map((hit) => `${file}:${hit.line} ${hit.text}`));
    expect(colors).toEqual([]);
    expect(colorLiterals(readFileSync(join(SRC, 'theme.css'), 'utf8'), 'css')).toEqual([]);

    const forbidden: readonly [RegExp, string][] = [
      [/\bfetch\s*\(/, 'fetch'],
      [/XMLHttpRequest/, 'XMLHttpRequest'],
      [/\bWebSocket\b/, 'WebSocket'],
      [/sendBeacon/, 'sendBeacon'],
      [/\bEventSource\b/, 'EventSource'],
      [/\bnavigator\./, 'navigator'],
      [/\bwindow\./, 'window'],
      [/localStorage|sessionStorage/, '本地存储'],
      [/globalThis/, 'globalThis'],
    ];
    const found: string[] = [];
    for (const file of files) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          for (const [pattern, name] of forbidden) {
            if (pattern.test(line)) {
              found.push(`${name} @ ${file}:${index + 1}`);
            }
          }
        });
    }
    expect(found).toEqual([]);
  });
});

// ---------- 布局 ----------

describe('Stack', () => {
  it('默认纵向排列：标记在最前，子组件按声明顺序跟在后面；横向与间距用修饰类', () => {
    const { container } = mount([
      { id: 's', type: 'Stack', children: ['a', 'b'] },
      text('a', '甲'),
      text('b', '乙'),
    ]);
    const node = nodeOf(container, 's');
    const marker = node.querySelector('.iui-stack') as HTMLElement;
    expect(marker.className).toBe('iui-stack iui-stack--gap-8');
    const ids = [...node.children].map((child) => child.getAttribute('data-iui-id'));
    expect(ids).toEqual([null, 'a', 'b']);
    cleanup();

    const horizontal = mount([{ id: 's', type: 'Stack', children: ['a'], direction: 'horizontal', gap: 16, label: '标题' }, text('a', '甲')]).container;
    const marker2 = horizontal.querySelector('.iui-stack') as HTMLElement;
    expect(marker2.className).toContain('iui-stack--horizontal');
    expect(marker2.className).toContain('iui-stack--gap-16');
    expect(marker2.querySelector('.iui-stack__label')?.textContent).toBe('标题');
  });

  it('没有子组件时不输出标记；声明不合法时落成安全文本', () => {
    expect(mount([{ id: 's', type: 'Stack' }]).container.querySelector('.iui-stack')).toBeNull();
    expect(unknownText(mount([{ id: 's', type: 'Stack', direction: 'diagonal' } as Component]).container)).toBe('无法显示的内容');
  });
});

describe('Grid', () => {
  it('列数落在修饰类上，默认两列，上限六列；标题与间距同样可声明', () => {
    const { container } = mount([
      { id: 'g', type: 'Grid', children: ['a', 'b'], columns: 4, gap: 16, label: '栅格' },
      text('a', '甲'),
      text('b', '乙'),
    ]);
    const marker = nodeOf(container, 'g').querySelector('.iui-grid') as HTMLElement;
    expect(marker.className).toBe('iui-grid iui-grid--columns-4 iui-grid--gap-16');
    expect(marker.querySelector('.iui-grid__label')?.textContent).toBe('栅格');
    cleanup();
    expect(mount([{ id: 'g', type: 'Grid', children: ['a'] }, text('a', '甲')]).container.querySelector('.iui-grid')?.className).toBe(
      'iui-grid iui-grid--columns-2 iui-grid--gap-12',
    );
  });

  it('列数越界时落成安全文本', () => {
    expect(unknownText(mount([{ id: 'g', type: 'Grid', children: ['a'], columns: 7 }, text('a', '甲')]).container)).toBe('无法显示的内容');
  });

  it('声明列宽权重时写到网格容器的模板列上；长度不符时落成安全文本', () => {
    const { container } = mount([
      { id: 'g', type: 'Grid', children: ['a', 'b'], columns: 2, widths: [3, 1] },
      text('a', '左'),
      text('b', '右'),
    ]);
    expect(nodeOf(container, 'g').style.gridTemplateColumns).toBe('minmax(0, 3fr) minmax(0, 1fr)');
    cleanup();
    expect(unknownText(mount([{ id: 'g', type: 'Grid', children: ['a'], columns: 2, widths: [1] }, text('a', '甲')]).container)).toBe('无法显示的内容');
  });
});

describe('showIn', () => {
  const card = (): Component[] => [
    { id: 'main', type: 'Stack', children: ['both', 'inlineOnly', 'fsOnly'] },
    text('both', '两种模式都显示'),
    text('inlineOnly', '只在内嵌显示', { showIn: ['inline'] }),
    text('fsOnly', '只在全屏显示', { showIn: ['fullscreen'] }),
  ];

  it('按视图模式只渲染对应的子树', () => {
    const fake = new FakeSurfaceController(snapshot(card()), {});
    const { rerender } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
    expect(document.body.textContent).toContain('两种模式都显示');
    expect(document.body.textContent).toContain('只在内嵌显示');
    expect(document.body.textContent).not.toContain('只在全屏显示');
    rerender(<SurfaceView controller={asController(fake)} mode="fullscreen" />);
    expect(document.body.textContent).toContain('只在全屏显示');
    expect(document.body.textContent).not.toContain('只在内嵌显示');
  });
});

describe('Group', () => {
  it('标题与说明在分组头部，子组件跟在后面', () => {
    const { container } = mount([
      { id: 'g', type: 'Group', label: '基本信息', description: '请如实填写', children: ['a'] },
      text('a', '甲'),
    ]);
    const node = nodeOf(container, 'g');
    expect(node.querySelector('.iui-group__title')?.textContent).toBe('基本信息');
    expect(node.querySelector('.iui-group__desc')?.textContent).toBe('请如实填写');
    expect([...node.children].map((child) => child.getAttribute('data-iui-id'))).toEqual([null, 'a']);
  });
});

describe('Tabs', () => {
  const tabsCard = (): Component[] => [
    {
      id: 't',
      type: 'Tabs',
      label: '分类',
      options: [
        { value: 'a', label: '基本信息' },
        { value: 'b', label: '附件' },
        { value: 'c', label: '备注' },
      ],
      children: ['a', 'b', 'c'],
    },
    text('a', '内容甲'),
    text('b', '内容乙'),
    text('c', '内容丙'),
  ];

  it('按 options 出页签，点击切换当前页并用序号类标出', () => {
    const { container } = mount(tabsCard());
    const list = screen.getByRole('tablist', { name: '分类' });
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['基本信息', '附件', '备注']);
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(container.querySelector('.iui-tabs')?.className).toBe('iui-tabs iui-tabs--at-0');
    fireEvent.click(tabs[1] as HTMLElement);
    expect(within(list).getAllByRole('tab').map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    expect(container.querySelector('.iui-tabs')?.className).toBe('iui-tabs iui-tabs--at-1');
  });

  it('方向键与首尾键切换页签，焦点跟着移动', () => {
    mount(tabsCard());
    const tabs = screen.getAllByRole('tab');
    (tabs[0] as HTMLElement).focus();
    fireEvent.keyDown(tabs[0] as HTMLElement, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(tabs[1] as HTMLElement, { key: 'End' });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2] as HTMLElement, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0] as HTMLElement, { key: 'Home' });
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
  });

  it('options 与子组件对不上时落成安全文本；没有 options 时以子组件 ID 为页签', () => {
    expect(unknownText(mount([{ id: 't', type: 'Tabs', options: [{ value: 'x', label: '多余' }], children: ['a'] }, text('a', '甲')]).container)).toBe('无法显示的内容');
    cleanup();
    mount([{ id: 't', type: 'Tabs', children: ['a'] }, text('a', '甲')]);
    expect(screen.getByRole('tab').textContent).toBe('a');
  });
});

describe('Divider', () => {
  it('没有标题是分隔线；有标题时带分隔语义与文字', () => {
    const { container } = mount([{ id: 'd', type: 'Divider' }]);
    const rule = container.querySelector('hr.iui-divider') as HTMLElement;
    expect(rule).not.toBeNull();
    cleanup();
    const labelled = mount([{ id: 'd', type: 'Divider', label: '以下为附件' }]).container;
    const separator = labelled.querySelector('[role="separator"]') as HTMLElement;
    expect(separator.textContent).toBe('以下为附件');
    expect(separator.getAttribute('aria-labelledby')).toBe(separator.querySelector('.iui-divider__label')?.id);
  });
});

// ---------- 信息 ----------

describe('Text', () => {
  it('默认输出文字；长中文与长英文原样保留；富文本标记落成对应元素', () => {
    const { container } = mount([text('t', '你好，世界'), text('cn', LONG_CN), text('en', LONG_EN)]);
    expect(container.querySelector('.iui-text')?.textContent).toBe('你好，世界');
    expect(container.textContent).toContain(LONG_CN);
    expect(container.textContent).toContain(LONG_EN);
    cleanup();
    const rich = mount([
      {
        id: 't',
        type: 'Text',
        segments: ['金额 ', { text: '1,200.00', strong: true }, { br: true }, { text: 'CNY', code: true }],
      },
    ]).container;
    expect(rich.querySelector('strong.iui-text__strong')?.textContent).toBe('1,200.00');
    expect(rich.querySelector('code.iui-text__code')?.textContent).toBe('CNY');
    expect(rich.querySelector('br')).not.toBeNull();
    expect(rich.querySelector('.iui-text')?.textContent).toBe('金额 1,200.00CNY');
  });

  it('来自数据的标记一律当文字输出，不生成任何元素', () => {
    const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const { container } = mount([text('t', payload)]);
    expect(container.querySelector('img, script')).toBeNull();
    expect(container.querySelector('.iui-text')?.textContent).toBe(payload);
  });

  it('绑定值：字符串与数字转文字，空值显示占位，结构化值转 JSON 并用等宽样式', () => {
    const { container } = mount(
      [
        { id: 'a', type: 'Text', bind: '/name' },
        { id: 'b', type: 'Text', bind: '/count' },
        { id: 'c', type: 'Text', bind: '/missing' },
        { id: 'd', type: 'Text', bind: '/nested' },
      ],
      { name: '张三', count: 3, missing: null, nested: { a: 1 } },
    );
    expect(nodeOf(container, 'a').querySelector('.iui-text')?.textContent).toBe('张三');
    expect(nodeOf(container, 'b').querySelector('.iui-text')?.textContent).toBe('3');
    expect(nodeOf(container, 'c').querySelector('.iui-text')?.textContent).toBe('—');
    expect(nodeOf(container, 'd').querySelector('.iui-text')?.className).toContain('iui-text--mono');
  });

  it('文字或片段类型不对时落成安全文本；弱化色用修饰类', () => {
    expect(unknownText(mount([{ id: 't', type: 'Text', text: 5 } as Component]).container)).toBe('无法显示的内容');
    expect(unknownText(mount([{ id: 't', type: 'Text', segments: [{ text: 1 }] } as Component]).container)).toBe('无法显示的内容');
    expect(mount([text('t', '提示', { tone: 'muted' })]).container.querySelector('.iui-text')?.className).toContain('iui-text--muted');
  });
});

describe('Badge', () => {
  it('文字、色调与读屏名称：色调不只靠颜色表达', () => {
    const { container } = mount([
      { id: 'a', type: 'Badge', label: '待审核', tone: 'warning' },
      { id: 'b', type: 'Badge', text: '已通过', tone: 'success' },
      { id: 'c', type: 'Badge', text: LONG_CN },
    ]);
    const warning = nodeOf(container, 'a').querySelector('.iui-badge') as HTMLElement;
    expect(warning.className).toBe('iui-badge iui-badge--warning');
    expect(warning.getAttribute('aria-label')).toBe('警告：待审核');
    expect(warning.textContent).toBe('!待审核');
    const success = nodeOf(container, 'b').querySelector('.iui-badge') as HTMLElement;
    expect(success.getAttribute('aria-label')).toBe('成功：已通过');
    expect(nodeOf(container, 'c').querySelector('.iui-badge')?.textContent).toBe(LONG_CN);
  });

  it('文本里的 {edited} 换成整卡当前人工修改路径数', () => {
    const { container, fake } = mount(
      [{ id: 'a', type: 'Badge', text: '已人工修改 {edited} 项' }],
      {},
      { protected: ['/draft/a', '/draft/b'] },
    );
    const badge = (): string | null | undefined => nodeOf(container, 'a').querySelector('.iui-badge')?.textContent;
    expect(badge()).toBe('已人工修改 2 项');
    act(() => fake.update({ protected: ['/draft/a'] }));
    expect(badge()).toBe('已人工修改 1 项');
  });

  it('色调不合法时落成安全文本', () => {
    expect(unknownText(mount([{ id: 'a', type: 'Badge', label: 'x', tone: 'pink' } as Component]).container)).toBe('无法显示的内容');
  });
});

describe('Alert', () => {
  it('四种色调；提示与成功是状态播报，警告与危险是即时警示', () => {
    const { container } = mount([
      { id: 'a', type: 'Alert', label: '已保存', text: '修改已写入', tone: 'success' },
      { id: 'b', type: 'Alert', label: '无法提交', text: '有 2 项未通过校验，请核对后再试。'.repeat(5), tone: 'danger' },
      { id: 'c', type: 'Alert', text: '默认色调' },
    ]);
    const success = nodeOf(container, 'a').querySelector('.iui-alert') as HTMLElement;
    expect(success.getAttribute('role')).toBe('status');
    expect(success.querySelector('.iui-alert__title')?.textContent).toBe('已保存');
    const danger = nodeOf(container, 'b').querySelector('.iui-alert') as HTMLElement;
    expect(danger.getAttribute('role')).toBe('alert');
    expect(danger.className).toContain('iui-alert--danger');
    expect(nodeOf(container, 'c').querySelector('.iui-alert')?.className).toBe('iui-alert iui-alert--info');
  });
});

describe('Metric', () => {
  it('数值、单位与变化；绑定值与空值占位', () => {
    const { container } = mount(
      [
        { id: 'a', type: 'Metric', label: '报销金额', value: 1280.5, unit: '元', delta: '+12.5%', trend: 'up' },
        { id: 'b', type: 'Metric', label: '待处理', bind: '/pending' },
        { id: 'c', type: 'Metric', label: '缺失', bind: '/none' },
      ],
      { pending: 7, none: null },
    );
    const metric = nodeOf(container, 'a').querySelector('.iui-metric') as HTMLElement;
    expect(metric.querySelector('.iui-metric__value')?.textContent).toBe('1280.5元');
    expect(metric.querySelector('.iui-metric__delta')?.className).toBe('iui-metric__delta iui-metric__delta--up');
    expect(nodeOf(container, 'b').querySelector('.iui-metric__value')?.textContent).toBe('7');
    expect(nodeOf(container, 'c').querySelector('.iui-metric__value')?.textContent).toBe('—');
  });

  it('数值类型不对时落成安全文本', () => {
    expect(unknownText(mount([{ id: 'a', type: 'Metric', value: { x: 1 } } as Component]).container)).toBe('无法显示的内容');
  });
});

describe('Table', () => {
  const rows = [
    { id: 'r1', name: '张三', code: 'C', amount: 300 },
    { id: 'r2', name: '李四', code: 'A', amount: 120 },
    { id: 'r3', name: '王五', code: 'E', amount: null },
    { id: 'r4', name: '赵六', code: 'B', amount: 1200 },
    { id: 'r5', name: LONG_CN, code: 'D', amount: 5 },
  ];
  const table = (extra: Record<string, unknown> = {}): Component => ({
    id: 't',
    type: 'Table',
    label: '报销明细',
    columns: ['name', 'code', 'amount'],
    headers: { name: '姓名', code: '编码', amount: '金额' },
    rowKey: 'id',
    rows,
    pageSize: 2,
    sortable: ['amount', 'code'],
    ...extra,
  });
  const rowKeys = (container: HTMLElement): Array<string | null> =>
    [...container.querySelectorAll('tbody tr')].map((row) => row.getAttribute('data-row-key'));
  const header = (container: HTMLElement, name: string): HTMLElement => within(container).getByRole('button', { name: new RegExp(name) });

  it('按声明列渲染，表头取 headers，每页两条', () => {
    const { container } = mount([table()]);
    expect(container.querySelector('caption')?.textContent).toBe('报销明细');
    expect([...container.querySelectorAll('thead th')].map((cell) => cell.textContent?.trim())).toEqual(['姓名', '编码⇅', '金额⇅']);
    expect(rowKeys(container)).toEqual(['r1', 'r2']);
    expect(container.textContent).toContain('张三');
  });

  it('翻页：下一页、上一页与页码播报，两端按钮禁用', () => {
    const { container } = mount([table()]);
    const next = within(container).getByRole('button', { name: '下一页' });
    const previous = within(container).getByRole('button', { name: '上一页' });
    expect(isDisabled(previous)).toBe(true);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('第 1 / 3 页，共 5 行');
    fireEvent.click(next);
    expect(rowKeys(container)).toEqual(['r3', 'r4']);
    expect(isDisabled(previous)).toBe(false);
    fireEvent.click(next);
    expect(rowKeys(container)).toEqual(['r5']);
    expect(isDisabled(next)).toBe(true);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('第 3 / 3 页，共 5 行');
    fireEvent.click(previous);
    expect(rowKeys(container)).toEqual(['r3', 'r4']);
  });

  it('排序：升序、降序、回到声明顺序；空值排在最后；翻页后回到第一页', () => {
    const { container } = mount([table()]);
    const amount = header(container, '金额');
    expect(amount.closest('th')?.getAttribute('aria-sort')).toBe('none');
    fireEvent.click(amount);
    expect(amount.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowKeys(container)).toEqual(['r5', 'r2']);
    fireEvent.click(amount);
    expect(amount.closest('th')?.getAttribute('aria-sort')).toBe('descending');
    expect(rowKeys(container)).toEqual(['r4', 'r1']);
    fireEvent.click(within(container).getByRole('button', { name: '下一页' }));
    expect(rowKeys(container)).toEqual(['r2', 'r5']);
    // 文字列：按编码升序、降序，第三次回到声明顺序。
    fireEvent.click(header(container, '编码'));
    expect(rowKeys(container)).toEqual(['r2', 'r4']);
    fireEvent.click(within(container).getByRole('button', { name: '下一页' }));
    expect(rowKeys(container)).toEqual(['r1', 'r5']);
    fireEvent.click(header(container, '编码'));
    expect(rowKeys(container)).toEqual(['r3', 'r5']);
    fireEvent.click(header(container, '编码'));
    expect(header(container, '编码').closest('th')?.getAttribute('aria-sort')).toBe('none');
    expect(rowKeys(container)).toEqual(['r1', 'r2']);
  });

  it('空数据给出空状态；没有声明行的绑定表格不拿任何行（行只来自宿主可信页）', () => {
    const empty = mount([table({ rows: [], emptyText: '本期无报销' })]).container;
    expect(empty.querySelector('.iui-table__empty')?.textContent).toBe('本期无报销');
    expect(empty.querySelectorAll('tbody tr')).toHaveLength(0);
    cleanup();
    const bound = mount([table({ bind: '/rows' })], { rows }).container;
    expect(bound.querySelectorAll('tbody tr')).toHaveLength(0);
    expect(bound.querySelector('.iui-table__empty')?.textContent).toBe('暂无数据');
  });

  it('列、行或页大小不合法时落成安全文本', () => {
    expect(unknownText(mount([table({ columns: [] })]).container)).toBe('无法显示的内容');
    expect(unknownText(mount([table({ rows: ['不是对象'] })]).container)).toBe('无法显示的内容');
    expect(unknownText(mount([table({ pageSize: 0 })]).container)).toBe('无法显示的内容');
  });
});

describe('Chart', () => {
  const chart = (extra: Record<string, unknown> = {}): Component => ({
    id: 'c',
    type: 'Chart',
    label: '月度报销',
    chart: {
      categories: ['一月', '二月', '三月'],
      series: [
        { name: '交通', values: [120, 80, 200] },
        { name: '餐饮', values: [300, 260, 310] },
      ],
    },
    ...extra,
  });

  it('SVG 带 img 语义与名称，图例列出系列，等价数据表与数据一致', () => {
    const { container } = mount([chart()]);
    const svg = container.querySelector('svg[role="img"]') as SVGElement;
    expect(svg).not.toBeNull();
    const title = document.getElementById(svg.getAttribute('aria-labelledby')?.split(' ')[0] ?? '');
    expect(title?.textContent).toBe('月度报销');
    expect([...container.querySelectorAll('.iui-chart__legend-item')].map((item) => item.textContent)).toEqual(['交通', '餐饮']);
    const cells = [...container.querySelectorAll('tbody td')].map((cell) => cell.textContent);
    expect(cells).toEqual(['120', '300', '80', '260', '200', '310']);
    expect(container.querySelectorAll('rect.iui-chart__bar')).toHaveLength(6);
    expect(container.querySelectorAll('polyline')).toHaveLength(0);
  });

  it('折线图用折线与点；绑定值同样可画；数据不合法时落成安全文本', () => {
    const line = mount([chart({ chart: { kind: 'line', categories: ['a', 'b'], series: [{ name: 's', values: [1, 2] }] } })]).container;
    expect(line.querySelectorAll('polyline.iui-chart__line')).toHaveLength(1);
    cleanup();
    const bound = mount([{ id: 'c', type: 'Chart', bind: '/chart' }], { chart: { categories: ['a'], series: [{ name: 's', values: [3] }] } }).container;
    expect(bound.querySelectorAll('rect.iui-chart__bar')).toHaveLength(1);
    cleanup();
    expect(unknownText(mount([chart({ chart: { categories: ['a'], series: [{ name: 's', values: [1, 2] }] } })]).container)).toBe('无法显示的内容');
    expect(mount([{ id: 'c', type: 'Chart', bind: '/chart' }], { chart: { categories: ['a'] } }).container.querySelector('.iui-unknown')?.textContent).toBe('无法显示的图表');
    expect(unknownText(mount([chart({ chart: { categories: [] } })]).container)).toBe('无法显示的内容');
  });
});

// ---------- 简单输入 ----------

/** 四个简单输入共用的状态用例：只读、阻断问题、本人修改与还原、空值、长标签。 */
describe('简单输入的共同行为', () => {
  const cases: ReadonlyArray<['Choice' | 'TextInput' | 'NumberInput' | 'DateInput', Record<string, unknown>, unknown, unknown]> = [
    ['TextInput', {}, '甲', '乙'],
    ['NumberInput', {}, 12, 34],
    ['DateInput', {}, '2026-12-01', '2026-12-20'],
    ['Choice', { options: [{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }, { value: 'c', label: '丙' }] }, 'a', 'b'],
  ];

  for (const [type, extra, initial, next] of cases) {
    it(`${type}：本人可写时能写回，标记已修改并能还原`, () => {
      const { fake, container } = mount([{ id: 'f', type, label: '字段', bind: '/value', ...extra } as Component], { value: initial });
      editable(fake);
      expect(fake.edit).not.toHaveBeenCalled();
      if (type === 'Choice') {
        fireEvent.click(screen.getByRole('radio', { name: next === 'b' ? '乙' : '丙' }));
      } else {
        fireEvent.input(screen.getByLabelText('字段'), { target: { value: String(next) } });
      }
      expect(fake.edit).toHaveBeenCalledWith('/value', next);
      expect(fake.data['value']).toBe(next);
      const field = container.querySelector('.iui-field') as HTMLElement;
      expect(field.className).toContain('is-edited');
      fireEvent.click(screen.getByRole('button', { name: '还原字段' }));
      expect(fake.reset).toHaveBeenCalledWith('/value');
      expect(fake.data['value']).toBe(initial);
      expect(container.querySelector('.is-edited')).toBeNull();
    });

    it(`${type}：声明只读时走只读回退，没有任何控件；空值显示占位；长标签原样保留`, () => {
      const longLabel = `很长的字段标题${LONG_CN}`;
      const { container } = mount([{ id: 'f', type, label: longLabel, bind: '/value', writable: 'none', ...extra } as Component], { value: null });
      const field = container.querySelector('.iui-field--readonly') as HTMLElement;
      expect(field).not.toBeNull();
      expect(container.querySelector('input, textarea')).toBeNull();
      const value = field.querySelector('.iui-field__value') as HTMLElement;
      expect(value.textContent).toBe('');
      expect(value.className).toContain('iui-field__value--empty');
      expect(value.getAttribute('data-placeholder')).toBe('—');
      expect(field.querySelector('.iui-field__label')?.textContent).toBe(longLabel);
      expect(field.querySelector('.iui-field__value')?.getAttribute('contenteditable')).toBe('false');
    });

    it(`${type}：阻断问题显示在字段下并经 aria-describedby 关联，宿主状态落成修饰类`, () => {
      const { container } = mount([
        {
          id: 'f',
          type,
          label: '字段',
          bind: '/value',
          status: 'err',
          issues: [
            { severity: 'error', message: '金额与发票不符' },
            { severity: 'warning', message: '备注未填写' },
          ],
          ...extra,
        } as Component,
      ], { value: initial });
      const field = container.querySelector('.iui-field') as HTMLElement;
      expect(field.className).toContain('iui-field--err');
      const issues = [...container.querySelectorAll('.iui-field__issue')].map((issue) => issue.textContent);
      expect(issues).toEqual(['错误：金额与发票不符', '警告：备注未填写']);
      const control = type === 'Choice' ? screen.getByRole('radiogroup', { name: '字段' }) : screen.getByLabelText('字段');
      const described = String(control.getAttribute('aria-describedby')).split(' ');
      expect(described.map((id) => document.getElementById(id)?.textContent)).toEqual(issues);
      expect(control.getAttribute('aria-invalid')).toBe('true');
    });

    it(`${type}：绑定缺失或不合法时落成安全文本`, () => {
      expect(unknownText(mount([{ id: 'f', type, label: '字段', ...extra } as Component]).container)).toBe('无法显示的内容');
      expect(unknownText(mount([{ id: 'f', type, label: '字段', bind: 'value', ...extra } as Component]).container)).toBe('无法显示的内容');
    });
  }
});

describe('Choice', () => {
  const options = [
    { value: 'a', label: '甲' },
    { value: 'b', label: '乙' },
    { value: 'c', label: '丙' },
  ];

  it('当前值不在选项内时照实说明，不替它选中任何一项', () => {
    const { container } = mount([{ id: 'f', type: 'Choice', label: '类型', bind: '/kind', options }], { kind: 'zzz' });
    expect(screen.getAllByRole('radio').every((radio) => (radio as HTMLInputElement).checked)).toBe(false);
    expect(container.querySelector('.iui-field__issue--warning')?.textContent).toBe('当前值不在可选项内：zzz');
  });

  it('多选：勾选与取消都把整个数组写回；只读时列出已选项标签', () => {
    const { fake } = mount([{ id: 'f', type: 'Choice', label: '范围', bind: '/kinds', options, multi: true, inline: true }], { kinds: ['a'] });
    editable(fake);
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, false, false]);
    fireEvent.click(boxes[2] as HTMLElement);
    expect(fake.edit).toHaveBeenLastCalledWith('/kinds', ['a', 'c']);
    fireEvent.click(boxes[0] as HTMLElement);
    expect(fake.edit).toHaveBeenLastCalledWith('/kinds', ['c']);
    expect(fake.data['kinds']).toEqual(['c']);
    cleanup();
    const readonly = mount([{ id: 'f', type: 'Choice', label: '范围', bind: '/kinds', options, multi: true, writable: 'none' }], { kinds: ['b', 'c', 'x'] }).container;
    expect(readonly.querySelector('.iui-field__value')?.textContent).toBe('乙、丙、x');
  });

  it('下拉显示：点开选项列表后选择写回；无值时显示“请选择”占位', () => {
    const { fake } = mount([{ id: 'f', type: 'Choice', label: '类型', bind: '/kind', options, display: 'select' }], { kind: 'b' });
    editable(fake);
    const trigger = screen.getByRole('button', { name: /类型/ });
    expect(trigger.textContent).toContain('乙');
    fireEvent.click(trigger);
    const list = screen.getByRole('listbox');
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual(['甲', '乙', '丙']);
    fireEvent.click(within(list).getAllByRole('option')[2] as HTMLElement);
    expect(fake.edit).toHaveBeenLastCalledWith('/kind', 'c');
    cleanup();
    const empty = mount([{ id: 'f', type: 'Choice', label: '类型', bind: '/kind', options, display: 'select' }], {}).container;
    expect(empty.querySelector('.iui-select__value')?.textContent).toBe('请选择');
  });

  it('没有选项或选项值重复时落成安全文本', () => {
    expect(unknownText(mount([{ id: 'f', type: 'Choice', label: '类型', bind: '/kind', options: [] }]).container)).toBe('无法显示的内容');
    expect(unknownText(mount([{ id: 'f', type: 'Choice', label: '类型', bind: '/kind', options: [...options, { value: 'a', label: '重复' }] }]).container)).toBe(
      '无法显示的内容',
    );
  });
});

describe('TextInput', () => {
  it('输入法组合：组合期间只发组字意图，结束后作为一次编辑落下；失焦通知控制器', () => {
    const { fake } = mount([input('name', '姓名', { placeholder: '请输入姓名', maxLength: 20 })], { name: '' });
    editable(fake);
    const box = screen.getByLabelText('姓名') as HTMLInputElement;
    expect(box.getAttribute('placeholder')).toBe('请输入姓名');
    expect(box.getAttribute('maxlength')).toBe('20');
    fireEvent.compositionStart(box);
    expect(fake.beginComposition).toHaveBeenCalledWith('/name');
    fireEvent.compositionUpdate(box, { target: { value: 'zhang' } });
    expect(fake.updateComposition).toHaveBeenLastCalledWith('/name', 'zhang');
    fireEvent.input(box, { target: { value: 'zhang' } });
    expect(fake.edit).not.toHaveBeenCalled();
    fireEvent.compositionEnd(box, { target: { value: '张' } });
    expect(fake.endComposition).toHaveBeenCalledWith('/name', '张');
    expect(fake.edit).toHaveBeenLastCalledWith('/name', '张');
    fireEvent.blur(box);
    expect(fake.blur).toHaveBeenCalledWith('/name');
  });

  it('组字中切换宿主视图：输入框重挂，孤立组字被取消，不写半字，之后能正常编辑与提交', async () => {
    const controller = realController([input('name', '姓名')], { name: '张三' });
    const { rerender } = render(<SurfaceView controller={controller} mode="inline" />);
    const box = screen.getByLabelText('姓名') as HTMLInputElement;
    fireEvent.compositionStart(box);
    expect(controller.composing).toBe('/name');

    // 宿主强制切到全屏：输入框重挂，这次组字不会再有 composition-end。
    rerender(<SurfaceView controller={controller} mode="fullscreen" />);
    // 失去控件的组字被取消：控制器不再卡在组字里，半段文字也没有落库。
    expect(controller.composing).toBeNull();
    expect(controller.data['name']).toBe('张三');

    // 之后能正常编辑与提交。
    const again = screen.getByLabelText('姓名') as HTMLInputElement;
    fireEvent.input(again, { target: { value: '李四' } });
    expect(controller.data['name']).toBe('李四');
    await act(async () => {
      expect(await controller.flush()).toMatchObject({ ok: true });
    });
    expect(controller.canSubmit).toBe(true);
  });

  it('组字中关闭全屏：组字被取消，再次打开能正常编辑与提交', async () => {
    const controller = realController([input('name', '姓名')], { name: '张三' });
    const { unmount } = render(<SurfaceView controller={controller} mode="fullscreen" />);
    const box = screen.getByLabelText('姓名') as HTMLInputElement;
    fireEvent.compositionStart(box);
    expect(controller.composing).toBe('/name');

    // 关闭：对话框收起，输入框卸载，组字随之取消。
    fireEvent.click(screen.getByRole('button', { name: '关闭全屏' }));
    expect(controller.composing).toBeNull();
    expect(controller.data['name']).toBe('张三');

    // 再次打开：能正常编辑与提交。
    unmount();
    render(<SurfaceView controller={controller} mode="fullscreen" />);
    const again = screen.getByLabelText('姓名') as HTMLInputElement;
    fireEvent.input(again, { target: { value: '李四' } });
    expect(controller.data['name']).toBe('李四');
    await act(async () => {
      expect(await controller.flush()).toMatchObject({ ok: true });
    });
    expect(controller.canSubmit).toBe(true);
  });

  it('组字中卡片变只读：编辑控件卸载，组字被取消，恢复可编辑后能正常编辑', () => {
    const fake = new FakeSurfaceController(snapshot([input('name', '姓名')], { name: '张三' }), {});
    editable(fake);
    // 让假控制器像真实控制器一样记住组字状态。
    vi.spyOn(fake, 'beginComposition').mockImplementation((path: string) => fake.update({ composing: path, composingText: null }));
    render(<SurfaceView controller={asController(fake)} mode="inline" />);
    fireEvent.compositionStart(screen.getByLabelText('姓名'));
    expect(fake.composing).toBe('/name');

    // 卡片变只读：编辑控件卸载，这次组字不会再有 composition-end。
    act(() => fake.update({ revoked: true }));
    expect(fake.composing).toBeNull();

    // 恢复可编辑：字段照常能写。
    act(() => fake.update({ revoked: false }));
    fireEvent.input(screen.getByLabelText('姓名'), { target: { value: '李四' } });
    expect(fake.data['name']).toBe('李四');
  });

  it('组字中卡片改版隐藏该字段：编辑控件卸载，组字被取消', () => {
    const fake = new FakeSurfaceController(snapshot([input('name', '姓名')], { name: '张三' }), {});
    // 让假控制器像真实控制器一样记住组字状态。
    vi.spyOn(fake, 'beginComposition').mockImplementation((path: string) => fake.update({ composing: path, composingText: null }));
    render(<SurfaceView controller={asController(fake)} mode="inline" />);
    fireEvent.compositionStart(screen.getByLabelText('姓名'));
    expect(fake.composing).toBe('/name');

    // 新快照把该字段改成只在全屏显示：编辑控件卸载，这次组字不会再有 composition-end。
    act(() => fake.update({ snapshot: snapshot([input('name', '姓名', { showIn: ['fullscreen'] })], { name: '张三' }) }));
    expect(fake.composing).toBeNull();
    expect(screen.queryByLabelText('姓名')).toBeNull();
  });

  it('同一地址上的另一个控件卸载：不取消这次组字', () => {
    const controller = realController(
      [input('name', '姓名'), input('alias', '别名', { bind: '/name' })],
      { name: '张三' },
    );
    render(<SurfaceView controller={controller} mode="inline" />);
    const name = screen.getByLabelText('姓名') as HTMLInputElement;
    fireEvent.compositionStart(name);
    expect(controller.composing).toBe('/name');

    // 远端只隐藏另一个控件：这次组字的主人还在，组字不该被取消。
    act(() => {
      controller.applyRemote({
        ...controller.snapshot,
        revision: controller.snapshot.revision + 1,
        view: snapshot([input('name', '姓名'), input('alias', '别名', { bind: '/name', showIn: ['fullscreen'] })], { name: '张三' }).view,
      });
    });
    expect(screen.queryByLabelText('别名')).toBeNull();
    expect(controller.composing).toBe('/name');
  });

  it('清空写回 null；多行用 textarea；意图被拒时说明原因并撤回输入', () => {
    const { fake } = mount([input('name', '姓名'), input('note', '备注', { multiline: true })], { name: '张三', note: '' });
    editable(fake);
    fireEvent.input(screen.getByLabelText('备注'), { target: { value: '第一行\n第二行' } });
    expect(fake.edit).toHaveBeenLastCalledWith('/note', '第一行\n第二行');
    fireEvent.input(screen.getByLabelText('姓名'), { target: { value: '' } });
    expect(fake.edit).toHaveBeenLastCalledWith('/name', null);
    cleanup();
    const strict = new FakeSurfaceController(snapshot([input('name', '姓名')]), {});
    const refused = vi.spyOn(strict, 'edit').mockReturnValue({ ok: false, changed: false, reason: 'invalid', error: { code: 'INVALID_FIELD', message: '长度超出限制' } });
    render(<SurfaceView controller={asController(strict)} mode="inline" />);
    const box2 = screen.getByLabelText('姓名') as HTMLInputElement;
    fireEvent.input(box2, { target: { value: '超长内容' } });
    expect(refused).toHaveBeenCalledWith('/name', '超长内容');
    expect(box2.value).toBe('');
    expect(screen.getByText('错误：长度超出限制')).not.toBeNull();
  });

  it('声明不合法（最大长度不是正整数）时落成安全文本', () => {
    expect(unknownText(mount([input('name', '姓名', { maxLength: -1 })]).container)).toBe('无法显示的内容');
  });
});

describe('NumberInput', () => {
  it('合法数字写回数字，清空写回 null，单位与范围提示显示在字段里', () => {
    const { fake, container } = mount([{ id: 'amount', type: 'NumberInput', label: '金额', bind: '/amount', min: 10, max: 1000, unit: '元' }], { amount: 1 });
    editable(fake);
    const box = screen.getByLabelText('金额') as HTMLInputElement;
    expect(box.getAttribute('inputmode')).toBe('decimal');
    expect(container.querySelector('.iui-field__unit')?.textContent).toBe('元');
    fireEvent.input(box, { target: { value: '42.5' } });
    expect(fake.edit).toHaveBeenLastCalledWith('/amount', 42.5);
    fireEvent.input(box, { target: { value: '' } });
    expect(fake.edit).toHaveBeenLastCalledWith('/amount', null);
  });

  it('不是数字或越界时不发意图，只在字段下说明', () => {
    const { fake, container } = mount([{ id: 'amount', type: 'NumberInput', label: '金额', bind: '/amount', min: 10, max: 1000, integer: true }], { amount: 50 });
    editable(fake);
    const box = screen.getByLabelText('金额');
    fireEvent.input(box, { target: { value: 'abc' } });
    expect(fake.edit).not.toHaveBeenCalled();
    expect(container.querySelector('.iui-field__issue')?.textContent).toBe('错误：请输入整数');
    fireEvent.input(box, { target: { value: '1.5' } });
    expect(container.querySelector('.iui-field__issue')?.textContent).toBe('错误：请输入整数');
    fireEvent.input(box, { target: { value: '5' } });
    expect(container.querySelector('.iui-field__issue')?.textContent).toBe('错误：不能小于 10');
    fireEvent.input(box, { target: { value: '5000' } });
    expect(container.querySelector('.iui-field__issue')?.textContent).toBe('错误：不能大于 1000');
    expect(fake.edit).not.toHaveBeenCalled();
    fireEvent.input(box, { target: { value: '60' } });
    expect(fake.edit).toHaveBeenCalledWith('/amount', 60);
    expect(container.querySelector('.iui-field__issue')).toBeNull();
  });
});

describe('DateInput', () => {
  it('date 用原生日期控件：改值写回日期文字，清空写回 null；只读时显示原值', () => {
    const { fake, container } = mount(
      [
        { id: 'day', type: 'DateInput', label: '开始日期', bind: '/day' },
        { id: 'end', type: 'DateInput', label: '结束日期', bind: '/end', writable: 'none' },
      ],
      { day: '2026-12-01', end: '2026-12-05' },
    );
    editable(fake);
    const day = screen.getByLabelText('开始日期') as HTMLInputElement;
    expect(day.getAttribute('type')).toBe('date');
    fireEvent.input(day, { target: { value: '2026-12-20' } });
    expect(fake.edit).toHaveBeenLastCalledWith('/day', '2026-12-20');
    fireEvent.input(day, { target: { value: '' } });
    expect(fake.edit).toHaveBeenLastCalledWith('/day', null);
    expect(container.querySelector('.iui-date-input:not(.iui-field--readonly) .iui-input')?.getAttribute('type')).toBe('date');
    expect(container.querySelector('.iui-field--readonly .iui-field__value')?.textContent).toBe('2026-12-05');
  });

  it('date-time 用可编辑完整偏移的文本，原样写回带秒与偏移的值，不再用无时区的日期时间控件', () => {
    const { fake, container } = mount(
      [{ id: 'at', type: 'DateInput', label: '发生时间', bind: '/at', format: 'date-time' }],
      { at: '2026-12-08T09:30:00+08:00' },
    );
    editable(fake);
    expect(container.querySelector('input[type="datetime-local"]')).toBeNull();
    const at = screen.getByRole('textbox', { name: '发生时间' }) as HTMLElement;
    expect(at.getAttribute('contenteditable')).toBe('true');
    expect(at.textContent).toBe('2026-12-08T09:30:00+08:00');
    fireEvent.focus(at);
    at.textContent = '2026-12-20T10:00:00.5+08:00';
    fireEvent.blur(at);
    expect(fake.edit).toHaveBeenLastCalledWith('/at', '2026-12-20T10:00:00.5+08:00');
    expect(fake.data['at']).toBe('2026-12-20T10:00:00.5+08:00');
  });
});

// ---------- 表单 ----------

describe('Form', () => {
  const formSchema = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string', title: '姓名', minLength: 2 },
      amount: { type: 'number', title: '金额', minimum: 0 },
      count: { type: 'integer', title: '数量' },
      urgent: { type: 'boolean', title: '急件' },
      kind: { type: 'string', title: '类型', enum: ['a', 'b'] },
      day: { type: 'string', title: '日期', format: 'date' },
      tags: { type: 'array', title: '标签', items: { type: 'string', enum: ['x', 'y'] } },
      lines: {
        type: 'array',
        title: '明细',
        items: {
          type: 'object',
          properties: { item: { type: 'string', title: '项目' }, qty: { type: 'integer', title: '行数量' } },
        },
      },
    },
  };
  const formData = {
    name: '张三',
    amount: 12.5,
    count: 3,
    urgent: true,
    kind: 'b',
    day: '2026-12-01',
    tags: ['y'],
    lines: [
      { item: '打车', qty: 2 },
      { item: '餐费', qty: 1 },
    ],
  };
  /**
   * 行叶子的物化元数据：真实宿主校验快照时会按当前数据补上这些条目，单参数的本人可写清单才列得出当前行；
   * 用例直接构造快照，不经校验，所以在这里显式给出。
   */
  const rowMeta: FieldMeta[] = [0, 1].flatMap((row): FieldMeta[] => [
    { path: `/lines/${row}/item`, label: `/lines/${row}/item`, writable: 'user', materialized: true },
    { path: `/lines/${row}/qty`, label: `/lines/${row}/qty`, writable: 'user', materialized: true },
  ]);
  const form = (extra: Record<string, unknown> = {}): Component => ({ id: 'form', type: 'Form', label: '报销信息', schema: formSchema, fieldMeta: rowMeta, ...extra });

  it('字符串字段是可编辑文本，标签、必填标记与字段地址齐全；对象数组逐行展开', () => {
    const { container } = mount([form()], formData);
    const name = screen.getByRole('textbox', { name: /姓名/ }) as HTMLElement;
    expect(name.getAttribute('contenteditable')).toBe('true');
    expect(name.getAttribute('data-placeholder')).toBe('—');
    expect(name.closest('.iui-field')?.getAttribute('data-iui-path')).toBe('/name');
    expect(name.textContent).toBe('张三');
    expect(name.closest('.iui-field')?.querySelector('.iui-field__required')?.textContent).toBe('*');
    expect(container.querySelector('[data-iui-path="/lines/0/item"] [role="textbox"]')?.textContent).toBe('打车');
    const titles = [...container.querySelectorAll('.iui-form__group-title')].map((title) => title.textContent);
    expect(titles).toEqual(['明细 1', '明细 2']);
  });

  it('失焦才提交：提交后写回、标记已修改，还原回到初值；Enter 触发失焦', () => {
    const { fake, container } = mount([form()], formData);
    editable(fake);
    const name = screen.getByRole('textbox', { name: /姓名/ });
    expect(fake.edit).not.toHaveBeenCalled();
    fireEvent.focus(name);
    name.textContent = '  李四  ';
    expect(fake.edit).not.toHaveBeenCalled();
    fireEvent.blur(name);
    // 原样交给控制器，不替用户裁剪首尾空白。
    expect(fake.edit).toHaveBeenCalledWith('/name', '  李四  ');
    expect(fake.data['name']).toBe('  李四  ');
    expect(name.textContent).toBe('  李四  ');
    expect(name.closest('.iui-field')?.className).toContain('is-edited');
    // Enter 触发失焦并提交。
    const item = container.querySelector('[data-iui-path="/lines/0/item"] [role="textbox"]') as HTMLElement;
    // 真实聚焦：Enter 里的 blur() 只对当前焦点元素派发失焦事件。
    act(() => {
      item.focus();
    });
    item.textContent = '出租车';
    fireEvent.keyDown(item, { key: 'Enter' });
    expect(fake.edit).toHaveBeenLastCalledWith('/lines/0/item', '出租车');
    fireEvent.click(screen.getByRole('button', { name: '还原姓名' }));
    expect(fake.reset).toHaveBeenCalledWith('/name');
    expect(fake.data['name']).toBe('张三');
    expect(name.textContent).toBe('张三');
  });

  it('组字中切换宿主视图：可编辑文本重挂，孤立组字被取消，不写半字，之后能正常编辑与提交', async () => {
    const controller = realController([form()], formData);
    const { rerender } = render(<SurfaceView controller={controller} mode="inline" />);
    const name = screen.getByRole('textbox', { name: /姓名/ });
    fireEvent.compositionStart(name);
    expect(controller.composing).toBe('/name');

    // 宿主强制切到全屏：可编辑文本重挂，这次组字不会再有 composition-end。
    rerender(<SurfaceView controller={controller} mode="fullscreen" />);
    // 失去控件的组字被取消：控制器不再卡在组字里，半段文字也没有落库。
    expect(controller.composing).toBeNull();
    expect(controller.data['name']).toBe('张三');

    // 之后能正常编辑与提交。
    const again = screen.getByRole('textbox', { name: /姓名/ });
    fireEvent.focus(again);
    again.textContent = '李四';
    fireEvent.blur(again);
    expect(controller.data['name']).toBe('李四');
    await act(async () => {
      expect(await controller.flush()).toMatchObject({ ok: true });
    });
    expect(controller.canSubmit).toBe(true);
  });

  it('空值留空并显示占位，清空后提交写回 null；必填字段清空后显示中文校验错误', () => {
    const { fake, container } = mount([form()], { ...formData, amount: null, count: null });
    editable(fake);
    const amount = screen.getByLabelText('金额') as HTMLInputElement;
    expect(amount.value).toBe('');
    expect((screen.getByLabelText('数量') as HTMLInputElement).getAttribute('aria-required')).toBeNull();
    const name = screen.getByRole('textbox', { name: /姓名/ });
    fireEvent.focus(name);
    name.textContent = '';
    fireEvent.blur(name);
    expect(fake.edit).toHaveBeenLastCalledWith('/name', null);
    expect(container.querySelector('[data-iui-path="/name"] .iui-field__issue')?.textContent).toBe('错误：必填');
  });

  it('数字、整数、布尔、枚举、日期与多选字段用对应控件，并能写回各自的类型', () => {
    const { fake } = mount([form()], formData);
    editable(fake);
    const amount = screen.getByLabelText('金额') as HTMLInputElement;
    expect(amount.getAttribute('inputmode')).toBe('decimal');
    fireEvent.input(amount, { target: { value: '20' } });
    expect(fake.edit).toHaveBeenLastCalledWith('/amount', 20);
    fireEvent.input(screen.getByLabelText('数量'), { target: { value: '1.5' } });
    expect(fake.edit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('checkbox', { name: '急件' }));
    expect(fake.edit).toHaveBeenLastCalledWith('/urgent', false);
    fireEvent.click(screen.getByRole('radio', { name: 'a' }));
    expect(fake.edit).toHaveBeenLastCalledWith('/kind', 'a');
    fireEvent.input(screen.getByLabelText('日期'), { target: { value: '2026-12-20' } });
    expect(fake.edit).toHaveBeenLastCalledWith('/day', '2026-12-20');
    fireEvent.click(screen.getByRole('checkbox', { name: 'x' }));
    expect(fake.edit).toHaveBeenLastCalledWith('/tags', ['y', 'x']);
    expect(fake.data['tags']).toEqual(['y', 'x']);
  });

  it('标题栏带徽标与提示；宿主声明的状态与已修改标记落到字段上；声明的问题显示在对应字段下', () => {
    const { container } = mount(
      [
        form({
          badge: '已填 3 项',
          hint: '请核对后提交',
          issues: [
            { path: '/amount', severity: 'warning', message: '金额偏高' },
            { severity: 'error', message: '整单超出本月预算' },
          ],
          fieldMeta: [
            { path: '/name', label: '姓名', writable: 'user', status: 'ok', edited: true },
            { path: '/amount', label: '金额', writable: 'user', status: 'warn' },
          ],
        }),
      ],
      formData,
    );
    expect(container.querySelector('.iui-form__title')?.textContent).toBe('报销信息');
    expect(container.querySelector('.iui-form__badge')?.textContent).toBe('已填 3 项');
    expect(container.querySelector('.iui-form__hint')?.textContent).toBe('请核对后提交');
    expect(container.querySelector('.iui-form__issues')?.textContent).toBe('整单超出本月预算');
    const name = container.querySelector('[data-iui-path="/name"]') as HTMLElement;
    expect(name.className).toContain('iui-field--ok');
    expect(name.className).toContain('is-edited');
    expect(name.querySelector('.iui-field__reset')?.getAttribute('title')).toBe('还原为原值');
    const amount = container.querySelector('[data-iui-path="/amount"]') as HTMLElement;
    expect(amount.className).toContain('iui-field--warn');
    expect(amount.querySelector('.iui-field__issue')?.textContent).toBe('警告：金额偏高');
    expect(amount.querySelector('.iui-field__reset')).toBeNull();
  });

  it('表单徽标里的 {edited} 换成绑定子树内的人工修改路径数', () => {
    const { container, fake } = mount(
      [form({ bind: '/draft', badge: '已人工修改 {edited} 项' })],
      { draft: { name: '张三' } },
      { protected: ['/draft/name'] },
    );
    const badge = (): string | null | undefined => container.querySelector('.iui-form__badge')?.textContent;
    expect(badge()).toBe('已人工修改 1 项');
    act(() => fake.update({ protected: ['/draft/name', '/other/name'] }));
    expect(badge()).toBe('已人工修改 1 项');
    act(() => fake.update({ protected: ['/draft/name', '/draft/amount'] }));
    expect(badge()).toBe('已人工修改 2 项');
  });

  it('字段元数据的标签与分组：按首次出现顺序分组并带字段数，来源作为说明', () => {
    const { container } = mount(
      [
        form({
          schema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' }, d: { type: 'string' } } },
          fieldMeta: [
            { path: '/b', label: '乙方', writable: 'user', group: '对方' },
            { path: '/a', label: '甲方', writable: 'user', origin: '合同系统' },
            { path: '/c', label: '丙方', writable: 'user', group: '对方' },
            { path: '/d', label: '丁方', writable: 'user', group: '第三方' },
          ],
        }),
      ],
      { a: '1', b: '2', c: '3', d: '4' },
    );
    const groups = [...container.querySelectorAll('.iui-form__group')].map((group) => [
      group.querySelector('.iui-form__group-title')?.textContent,
      group.querySelector('.iui-form__group-count')?.textContent,
      [...group.querySelectorAll('.iui-field__label')].map((label) => label.textContent),
    ]);
    expect(groups).toEqual([
      ['对方', '2 项', ['乙方', '丙方']],
      ['第三方', '1 项', ['丁方']],
    ]);
    const first = container.querySelector('.iui-form__fields .iui-field') as HTMLElement;
    expect(first.getAttribute('data-iui-path')).toBe('/a');
    expect(first.querySelector('.iui-field__label')?.textContent).toBe('甲方');
    expect(first.querySelector('.iui-field__hint')?.textContent).toBe('来源：合同系统');
  });

  it('协议的具名 uiSchema 并进默认布局；宿主给了标准布局就按布局走', () => {
    const named = mount(
      [form({ schema: { type: 'object', properties: { amount: { type: 'string' } } }, uiSchema: { 'ui:amount': { type: 'Control', scope: '#/amount', label: '报销金额' } } })],
      { amount: '1' },
    ).container;
    expect(named.querySelector('.iui-field__label')?.textContent).toBe('报销金额');
    cleanup();
    const laid = mount(
      [
        form({
          schema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
          uiSchema: { type: 'HorizontalLayout', elements: [{ type: 'Control', scope: '#/properties/a' }, { type: 'Control', scope: '#/properties/b' }] },
        }),
      ],
      { a: '1', b: '2' },
    ).container;
    expect(laid.querySelector('.iui-form__row')).not.toBeNull();
    expect(laid.querySelectorAll('.iui-field')).toHaveLength(2);
  });

  it('声明只读时不走编辑：值不可编辑、没有还原入口；Schema 不合法时落成安全文本', () => {
    const readonly = mount([form({ writable: 'none' })], formData).container;
    const values = [...readonly.querySelectorAll('.iui-field__value')];
    expect(values.length).toBeGreaterThan(5);
    expect(values.every((value) => value.getAttribute('contenteditable') === 'false')).toBe(true);
    expect(readonly.querySelector('input, button')).toBeNull();
    expect(values.map((value) => value.textContent)).toContain('张三');
    // 只读标题：物化元数据的标签就是地址，所以取 Schema 的 title；行叶子按行顺序平铺。
    expect([...readonly.querySelectorAll('.iui-field__label')].map((label) => label.textContent)).toEqual([
      '姓名',
      '金额',
      '数量',
      '急件',
      '类型',
      '日期',
      '标签',
      '项目',
      '行数量',
      '项目',
      '行数量',
    ]);
    expect(unknownText(mount([form({ schema: { type: 'object', properties: [] } })]).container)).toBe('无法显示的内容');
  });
});

// ---------- 格式拒写 ----------

describe('格式拒写', () => {
  /** 只认协议十进制规则的假控制器：其余值按协议错误拒收，渲染器不另判格式。 */
  const DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
  const formCard = (): Component[] => [
    {
      id: 'f',
      type: 'Form',
      label: '金额信息',
      schema: { type: 'object', properties: { amount: { type: 'string', format: 'decimal', title: '金额' } } },
    },
    { id: 'bar', type: 'ActionBar', actionId: 'go', actionLabel: '提交', requireSubmittable: false },
  ];
  function strictMount(amount: string, mode: 'inline' | 'fullscreen' = 'inline') {
    const fake = new FakeSurfaceController(snapshot(formCard()), {});
    const initial = { ...fake.snapshot.data, amount };
    fake.update({ snapshot: { ...fake.snapshot, data: initial } });
    vi.spyOn(fake, 'edit').mockImplementation((path, value) => {
      if (value === null || (typeof value === 'string' && DECIMAL.test(value))) {
        fake.update({ snapshot: { ...fake.snapshot, data: setPointer(fake.data, path, value) }, unsaved: true });
        return { ok: true, changed: true };
      }
      return { ok: false, changed: false, reason: 'invalid', error: { code: 'INVALID_FIELD', message: '请输入十进制数，例如 -12.30', path } };
    });
    vi.spyOn(fake, 'reset').mockImplementation((path) => {
      fake.update({ snapshot: { ...fake.snapshot, data: setPointer(fake.data, path, readPointer(initial, path)) }, unsaved: true });
      return { ok: true, changed: true };
    });
    vi.spyOn(fake, 'blur').mockImplementation(() => undefined);
    const view = render(<SurfaceView controller={asController(fake)} mode={mode} />);
    return { fake, ...view };
  }
  const liveText = (): string => document.querySelector('.iui-surface__live')?.textContent ?? '';

  it('控制器按格式拒写时保留原文（不裁剪、不回滚），展示并播报协议错误文案，标未保存，操作栏主按钮禁用', () => {
    const { fake, container } = strictMount('12.30');
    const amount = screen.getByRole('textbox', { name: /^金额/ }) as HTMLElement;
    const field = amount.closest('.iui-field') as HTMLElement;
    fireEvent.focus(amount);
    amount.textContent = ' 12.30 ';
    fireEvent.blur(amount);
    // 原样交给控制器，不替用户裁剪。
    expect(fake.edit).toHaveBeenLastCalledWith('/amount', ' 12.30 ');
    // 被拒后原文留在控件里。
    expect(amount.textContent).toBe(' 12.30 ');
    expect(field.className).toContain('is-unsaved');
    expect(field.querySelector('.iui-field__unsaved')?.textContent).toBe('未保存');
    expect(field.querySelector('.iui-field__issue')?.textContent).toContain('请输入十进制数，例如 -12.30');
    expect(liveText()).toContain('请输入十进制数，例如 -12.30');
    // 旧值不能被拿去提交：主按钮禁用并说明。
    const submit = screen.getByRole('button', { name: '提交' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(container.querySelector('.iui-action-bar__status')?.textContent).toBe('有未保存的输入');
  });

  it('改对或还原后清除未保存标记与错误文案', () => {
    const { fake } = strictMount('12.30');
    const amount = screen.getByRole('textbox', { name: /^金额/ }) as HTMLElement;
    const field = amount.closest('.iui-field') as HTMLElement;
    fireEvent.focus(amount);
    amount.textContent = '01';
    fireEvent.blur(amount);
    expect(field.className).toContain('is-unsaved');
    fireEvent.focus(amount);
    amount.textContent = '15.50';
    fireEvent.blur(amount);
    expect(fake.edit).toHaveBeenLastCalledWith('/amount', '15.50');
    expect(amount.textContent).toBe('15.50');
    expect(field.className).not.toContain('is-unsaved');
    expect(field.querySelector('.iui-field__issue')).toBeNull();
    expect((screen.getByRole('button', { name: '提交' }) as HTMLButtonElement).disabled).toBe(false);
    // 再次写错后用还原回到初值：标记与文案一并清除。
    fireEvent.focus(amount);
    amount.textContent = 'abc';
    fireEvent.blur(amount);
    expect(field.className).toContain('is-unsaved');
    fireEvent.click(screen.getByRole('button', { name: '还原金额' }));
    expect(fake.reset).toHaveBeenCalledWith('/amount');
    expect(amount.textContent).toBe('12.30');
    expect(field.className).not.toContain('is-unsaved');
    expect(field.querySelector('.iui-field__issue')).toBeNull();
    expect(refusedCount('surface-1')).toBe(0);
  });

  it('切换内嵌与全屏（重新挂载）后仍保留被拒的原文与错误；撤权时清空', () => {
    const first = strictMount('1');
    const amount = screen.getByRole('textbox', { name: /^金额/ }) as HTMLElement;
    fireEvent.focus(amount);
    amount.textContent = '01';
    fireEvent.blur(amount);
    expect(refusedCount('surface-1')).toBe(1);
    first.unmount();
    const second = strictMount('1', 'fullscreen');
    const dialog = screen.getByRole('dialog');
    const again = within(dialog).getByRole('textbox', { name: /^金额/ }) as HTMLElement;
    expect(again.textContent).toBe('01');
    expect(again.closest('.iui-field')?.className).toContain('is-unsaved');
    expect(within(dialog).getByText(/请输入十进制数/)).not.toBeNull();
    // 撤权：卡片只剩安全摘要，按卡暂存的原文一并清空。
    act(() => second.fake.update({ revoked: true }));
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    expect(refusedCount('surface-1')).toBe(0);
  });

  it('date-time 字段是可编辑完整偏移的文本，写回带秒与偏移的合规值；date 仍是原生日期控件', () => {
    const { fake, container } = mount(
      [
        {
          id: 'f',
          type: 'Form',
          schema: {
            type: 'object',
            properties: { at: { type: 'string', format: 'date-time', title: '发生时间' }, day: { type: 'string', format: 'date', title: '日期' } },
          },
        },
      ],
      { at: '2026-12-08T09:30:00+08:00', day: '2026-12-08' },
    );
    editable(fake);
    expect(container.querySelector('input[type="datetime-local"]')).toBeNull();
    const at = screen.getByRole('textbox', { name: '发生时间' }) as HTMLElement;
    expect(at.getAttribute('contenteditable')).toBe('true');
    expect(at.textContent).toBe('2026-12-08T09:30:00+08:00');
    fireEvent.focus(at);
    at.textContent = '2026-12-20T10:00:00Z';
    fireEvent.blur(at);
    expect(fake.edit).toHaveBeenLastCalledWith('/at', '2026-12-20T10:00:00Z');
    expect(screen.getByLabelText('日期').getAttribute('type')).toBe('date');
  });
});

// ---------- 附件与核对 ----------

const files = [
  { id: 'f1', name: '发票.pdf', mimeType: 'application/pdf', size: 204800 },
  { id: 'f2', name: '很长的附件文件名'.repeat(8) },
];

describe('FileList', () => {
  it('显示文件名、大小与类型；绑定到文件引用数组同样可显示；空清单给出空状态', () => {
    const { container } = mount([
      { id: 'a', type: 'FileList', label: '附件', files },
      { id: 'b', type: 'FileList', bind: '/files' },
      { id: 'c', type: 'FileList', files: [] },
    ], { files });
    const list = nodeOf(container, 'a');
    expect(list.querySelector('.iui-file-list__title')?.textContent).toBe('附件');
    const items = [...list.querySelectorAll('.iui-file-list__item')].map((item) => item.textContent);
    expect(items[0]).toBe('PDF发票.pdf200.0 KB · application/pdf');
    expect(items[1]).toContain('很长的附件文件名'.repeat(8));
    expect(nodeOf(container, 'b').querySelectorAll('.iui-file-list__item')).toHaveLength(2);
    expect(nodeOf(container, 'c').querySelector('.iui-file-list__empty')?.textContent).toBe('暂无附件');
  });

  it('声明了本地动作时每个文件有打开入口，点击发出带文件引用的 local-action', () => {
    const fake = new FakeSurfaceController(localCard({ id: 'a', type: 'FileList', files, actionId: 'go' }));
    const onLocalIntent = vi.fn();
    render(<SurfaceView controller={asController(fake)} mode="inline" onLocalIntent={onLocalIntent} />);
    fireEvent.click(screen.getByRole('button', { name: '打开发票.pdf' }));
    expect(onLocalIntent).toHaveBeenCalledWith('go', { fileId: 'f1', name: '发票.pdf' });
  });

  it('文件清单形状不对时落成安全文本', () => {
    expect(unknownText(mount([{ id: 'a', type: 'FileList', files: ['发票.pdf'] } as Component]).container)).toBe('无法显示的内容');
  });
});

describe('FileUpload', () => {
  const upload = (extra: Record<string, unknown> = {}): Component => ({ id: 'u', type: 'FileUpload', label: '上传附件', bind: '/files', actionId: 'go', ...extra });

  it('选择入口发出 local-action（带可接受的类型与是否多选），已选文件列在下面', () => {
    const fake = new FakeSurfaceController(localCard(upload({ accept: ['application/pdf', 'image/*'], multiple: true }), { files }));
    const onLocalIntent = vi.fn();
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" onLocalIntent={onLocalIntent} />);
    expect(container.querySelector('.iui-file-upload__hint')?.textContent).toBe('支持：application/pdf、image/*');
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }));
    expect(onLocalIntent).toHaveBeenCalledWith('go', { accept: ['application/pdf', 'image/*'], multiple: true });
    expect(container.querySelectorAll('.iui-file-list__item')).toHaveLength(2);
  });

  it('处理中禁用入口并带忙碌标记；没有声明动作时不出现入口', () => {
    const busy = mount([upload({ busy: true })], { files }).container;
    const trigger = within(busy).getByRole('button', { name: '选择文件' }) as HTMLButtonElement;
    expect(isDisabled(trigger)).toBe(true);
    expect(trigger.getAttribute('aria-busy')).toBe('true');
    expect(busy.querySelector('.iui-button__spinner')).not.toBeNull();
    expect(mount([{ id: 'u', type: 'FileUpload', files }]).container.querySelector('.iui-button')).toBeNull();
  });
});

describe('Issues', () => {
  const issues = [
    { severity: 'error', message: '发票金额与报销金额不符', path: '/amount' },
    { severity: 'warning', message: LONG_CN },
    { message: '缺省级别按错误处理' },
  ];

  it('从绑定或声明读取问题清单，按严重级别加修饰类，不加图标前缀', () => {
    const { container } = mount([
      { id: 'a', type: 'Issues', label: '待处理', bind: '/issues' },
      { id: 'b', type: 'Issues', items: [] },
    ], { issues });
    const list = nodeOf(container, 'a').querySelector('.iui-issues') as HTMLElement;
    expect(list.querySelector('.iui-issues__title')?.textContent).toBe('待处理');
    const items = [...list.querySelectorAll('.iui-issue')];
    expect(items.map((item) => item.className)).toEqual(['iui-issue iui-issue--error', 'iui-issue iui-issue--warning', 'iui-issue iui-issue--error']);
    expect(items[0]?.textContent).toBe('发票金额与报销金额不符');
    expect(items[1]?.textContent).toBe(LONG_CN);
    expect(nodeOf(container, 'b').querySelector('.iui-issues__empty')?.textContent).toBe('没有需要处理的问题');
  });

  it('开启定位后每条带地址的问题可以把焦点移到同一张卡片里的字段', () => {
    mount(
      [
        { id: 'g', type: 'Stack', children: ['i', 'amount'] },
        { id: 'i', type: 'Issues', bind: '/issues', locate: true },
        input('amount', '金额'),
      ],
      { issues, amount: '' },
    );
    const button = screen.getByRole('button', { name: '定位：发票金额与报销金额不符' });
    fireEvent.click(button);
    expect(document.activeElement).toBe(screen.getByLabelText('金额'));
    expect(button.textContent).toBe('定位');
  });

  it('实时规则按绑定数据求值，数据变化后清单与结论一起更新', () => {
    const rules = [
      { path: 'birthDate', when: 'empty', severity: 'error', message: '出生日期为空' },
      { path: 'birthDate', when: 'filled', severity: 'info', message: '出生日期已填写' },
      { path: 'pickup', when: 'empty', severity: 'warning', message: '接送人未填写' },
      { when: 'always', severity: 'info', message: '姓名已核对' },
    ];
    const verdict = {
      score: { full: 100, error: 13, warning: 5 },
      blocked: '得分 {score} 分，存在 {errors} 项阻断项',
      warn: '得分 {score} 分，存在 {warnings} 项提醒',
      pass: '得分 {score} 分，预检通过',
    };
    const { fake, container } = mount([{ id: 'checks', type: 'Issues', bind: '/draft', rules, verdict }], {
      draft: { birthDate: '', pickup: '' },
    });
    const lines = (): string[] =>
      [...container.querySelectorAll('.iui-issue')].map((item) => `${item.className.replace('iui-issue iui-issue--', '')}:${item.textContent}`);
    const verdictOf = (): string | null | undefined => container.querySelector('.iui-issues__verdict')?.textContent;
    expect(lines()).toEqual(['error:出生日期为空', 'warning:接送人未填写', 'info:姓名已核对']);
    expect(verdictOf()).toBe('得分 82 分，存在 1 项阻断项');

    act(() =>
      fake.update({
        snapshot: { ...fake.snapshot, data: { draft: { birthDate: '2026-05-12', pickup: '' } } },
      }),
    );
    expect(lines()).toEqual(['info:出生日期已填写', 'warning:接送人未填写', 'info:姓名已核对']);
    expect(verdictOf()).toBe('得分 95 分，存在 1 项提醒');

    act(() =>
      fake.update({
        snapshot: { ...fake.snapshot, data: { draft: { birthDate: '2026-05-12', pickup: '王秀兰' } } },
      }),
    );
    expect(lines()).toEqual(['info:出生日期已填写', 'info:姓名已核对']);
    expect(verdictOf()).toBe('得分 100 分，预检通过');
  });

  it('实时规则与结论声明形状不对时落成安全文本', () => {
    expect(unknownText(mount([{ id: 'a', type: 'Issues', rules: [{ path: 'x', when: 'empty', severity: 'error', message: 'm' }] }]).container)).toBe('无法显示的内容');
    expect(
      unknownText(mount([{ id: 'a', type: 'Issues', bind: '/draft', rules: [{ when: 'empty', severity: 'error', message: '缺路径' }] }], { draft: {} }).container),
    ).toBe('无法显示的内容');
    expect(
      unknownText(mount([{ id: 'a', type: 'Issues', bind: '/draft', rules: [], verdict: { blocked: 1 } }], { draft: {} }).container),
    ).toBe('无法显示的内容');
  });

  it('问题清单形状不对时落成安全文本', () => {
    expect(unknownText(mount([{ id: 'a', type: 'Issues', items: [{ message: 1 }] } as Component]).container)).toBe('无法显示的内容');
  });
});

describe('ActionBar', () => {
  const bar = (extra: Record<string, unknown> = {}): Component => ({ id: 'bar', type: 'ActionBar', ...extra });

  it('只有标题时只输出说明；有未保存修改时多出状态文字', () => {
    const plain = mount([bar({ label: '请确认以上信息' })]).container;
    const root = plain.querySelector('.iui-action-bar') as HTMLElement;
    expect([...root.children].map((child) => [child.className, child.textContent])).toEqual([['iui-action-bar__note', '请确认以上信息']]);
    expect(mount([bar()]).container.querySelector('.iui-action-bar')?.children).toHaveLength(0);
    cleanup();
    const unsaved = mount([bar({ label: '提示' })], {}, { unsaved: true }).container;
    expect(unsaved.querySelector('.iui-action-bar__status')?.textContent).toBe('有未保存的修改');
  });

  it('声明了本地动作时给出主按钮：可提交才可点，点击发出 local-action；不可提交时禁用并说明原因', () => {
    const ready = new FakeSurfaceController(localCard(bar({ actionId: 'go', actionLabel: '提交报销' })));
    const onLocalIntent = vi.fn();
    const { container } = render(<SurfaceView controller={asController(ready)} mode="inline" onLocalIntent={onLocalIntent} />);
    const button = within(container).getByRole('button', { name: '提交报销' }) as HTMLButtonElement;
    expect(isDisabled(button)).toBe(false);
    fireEvent.click(button);
    expect(onLocalIntent).toHaveBeenCalledWith('go', undefined);
    cleanup();
    const pending = new FakeSurfaceController(localCard(bar({ actionId: 'go', actionLabel: '提交报销' })), { unsaved: true });
    const view = render(<SurfaceView controller={asController(pending)} mode="inline" />);
    const disabled = within(view.container).getByRole('button', { name: '提交报销' }) as HTMLButtonElement;
    expect(isDisabled(disabled)).toBe(true);
    expect(document.getElementById(disabled.getAttribute('aria-describedby') ?? '')?.textContent).toBe('有未保存的修改');
  });

  it('宿主声明不要求可提交时按钮保持可点', () => {
    const fake = new FakeSurfaceController(localCard(bar({ actionId: 'go', requireSubmittable: false })), { unsaved: true });
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" />);
    expect(isDisabled(within(container).getByRole('button', { name: '继续' }))).toBe(false);
  });
});

describe('Button', () => {
  it('结构固定：图标、主体、文字与副文本；四种外观；点击发出带负载的 local-action', () => {
    const fake = new FakeSurfaceController(localCard({ id: 'b', type: 'Button', label: '继续分析', actionId: 'go', icon: '▶', description: '近三十天', variant: 'primary', payload: { id: 7 } }));
    const onLocalIntent = vi.fn();
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" onLocalIntent={onLocalIntent} />);
    const button = container.querySelector('button.iui-button') as HTMLElement;
    expect(button.getAttribute('type')).toBe('button');
    expect(button.className).toBe('iui-button iui-button--primary');
    expect([...button.children].map((child) => child.className)).toEqual(['iui-button__icon', 'iui-button__body']);
    expect([...button.querySelectorAll('.iui-button__body > span')].map((span) => span.textContent)).toEqual(['继续分析', '近三十天']);
    fireEvent.click(button);
    expect(onLocalIntent).toHaveBeenCalledWith('go', { id: 7 });
  });

  it('禁用与处理中：都不可点，处理中带忙碌标记；外观不合法或缺动作时落成安全文本', () => {
    const disabled = mount([{ id: 'b', type: 'Button', label: '继续', actionId: 'go', variant: 'ghost', disabled: true }]).container.querySelector('button') as HTMLButtonElement;
    expect(isDisabled(disabled)).toBe(true);
    expect(disabled.className).toContain('iui-button--ghost');
    cleanup();
    const loading = mount([{ id: 'b', type: 'Button', label: '继续', actionId: 'go', loading: true, icon: '▶' }]).container;
    const busy = loading.querySelector('button') as HTMLButtonElement;
    expect(isDisabled(busy)).toBe(true);
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(loading.querySelector('.iui-button__spinner')).not.toBeNull();
    expect(loading.querySelector('.iui-button__icon')).toBeNull();
    expect(unknownText(mount([{ id: 'b', type: 'Button', label: '继续', actionId: 'go', variant: 'huge' } as Component]).container)).toBe('无法显示的内容');
    expect(unknownText(mount([{ id: 'b', type: 'Button', label: '没有动作' }]).container)).toBe('无法显示的内容');
  });
});

describe('Receipt', () => {
  it('五种操作状态各有文字与修饰类；明细与关联入口按钮', () => {
    const { container } = mount([
      {
        id: 'r',
        type: 'Receipt',
        label: '报销单 BX-2026-1208',
        status: 'succeeded',
        summary: '已提交至财务审核',
        meta: '2026-12-08 10:20',
        items: [
          { label: '报销金额', value: '1,280.50 元', highlight: true },
          { label: '发票数', value: 3 },
          { label: '备注', value: null },
          { label: '说明', value: LONG_EN },
        ],
        actionId: 'go',
        actionLabel: '查看进度',
      },
      { id: 'r2', type: 'Receipt', status: 'failed' },
      { id: 'r3', type: 'Receipt', status: 'partial' },
      { id: 'r4', type: 'Receipt', status: 'pending' },
      { id: 'r5', type: 'Receipt', status: 'unknown' },
    ]);
    const receipt = nodeOf(container, 'r').querySelector('.iui-receipt') as HTMLElement;
    expect(receipt.className).toBe('iui-receipt iui-receipt--succeeded');
    expect(receipt.querySelector('.iui-receipt__title')?.textContent).toBe('报销单 BX-2026-1208');
    expect(receipt.querySelector('.iui-receipt__status')?.textContent).toBe('成功');
    expect([...receipt.querySelectorAll('.iui-receipt__item-value')].map((value) => value.textContent)).toEqual(['1,280.50 元', '3', '—', LONG_EN]);
    expect(receipt.querySelector('.iui-receipt__item--highlight .iui-receipt__item-label')?.textContent).toBe('报销金额');
    for (const [id, status, name] of [
      ['r2', 'failed', '失败'],
      ['r3', 'partial', '部分生效'],
      ['r4', 'pending', '处理中'],
      ['r5', 'unknown', '结果待核对'],
    ] as const) {
      const node = nodeOf(container, id).querySelector('.iui-receipt') as HTMLElement;
      expect(node.className).toContain(`iui-receipt--${status}`);
      expect(node.querySelector('.iui-receipt__status')?.textContent).toBe(name);
    }
  });

  it('关联入口发出 local-action；状态不合法时落成安全文本', () => {
    const fake = new FakeSurfaceController(localCard({ id: 'r', type: 'Receipt', label: '回执', actionId: 'go' }));
    const onLocalIntent = vi.fn();
    render(<SurfaceView controller={asController(fake)} mode="inline" onLocalIntent={onLocalIntent} />);
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    expect(onLocalIntent).toHaveBeenCalledWith('go', undefined);
    cleanup();
    expect(unknownText(mount([{ id: 'r', type: 'Receipt', status: 'done' } as Component]).container)).toBe('无法显示的内容');
  });
});

// ---------- 已改标记跟随控制器 ----------

describe('已改标记', () => {
  const nameField = (): HTMLElement => document.querySelector('[data-iui-path="/name"]') as HTMLElement;
  const marked = (): boolean => nameField().classList.contains('is-edited');
  const resetEntry = (): HTMLElement | null => screen.queryByRole('button', { name: '还原姓名' });
  /** 简单文本输入：输入即提交。 */
  const typeName = (value: string): void => {
    fireEvent.input(screen.getByLabelText('姓名'), { target: { value } });
  };
  const mountName = (): FakeSurfaceController => {
    const fake = new FakeSurfaceController(snapshot([input('name', '姓名')], { name: '张三' }));
    editable(fake);
    render(<SurfaceView controller={asController(fake)} mode="inline" />);
    return fake;
  };

  it('外壳发起全量还原后不再显示已改与还原入口；再次编辑重新标记', () => {
    const fake = mountName();
    typeName('李四');
    expect(marked()).toBe(true);
    expect(resetEntry()).not.toBeNull();

    // 底栏的全量还原：控制器清空人工保护，值回到初值。
    act(() => fake.update({ snapshot: { ...fake.snapshot, data: { name: '张三' } }, protected: [], unsaved: false }));

    expect(marked()).toBe(false);
    expect(resetEntry()).toBeNull();
    typeName('王五');
    expect(marked()).toBe(true);
  });

  it('手工输入回原值时保留标记，全量还原后才清除', () => {
    const fake = mountName();
    typeName('李四');
    // 手工输回原值：保护标志还在，标记保留到明确还原。
    typeName('张三');
    expect(fake.humanTouched).toEqual(['/name']);
    expect(marked()).toBe(true);
    act(() => fake.update({ protected: [], unsaved: false }));
    expect(marked()).toBe(false);
    expect(resetEntry()).toBeNull();
  });

  it('单项还原后不再显示已改与还原入口；再次编辑重新标记', () => {
    mountName();
    typeName('李四');
    expect(marked()).toBe(true);
    fireEvent.click(resetEntry() as HTMLElement);
    expect(marked()).toBe(false);
    expect(resetEntry()).toBeNull();
    typeName('王五');
    expect(marked()).toBe(true);
  });

  it('远端把值改回初值但保护标志仍在时保留标记，明确还原后才清除', () => {
    const fake = mountName();
    typeName('李四');
    // 远端把值改回初值，宿主仍保留这个字段的人工保护标志。
    act(() => fake.update({ snapshot: { ...fake.snapshot, data: { name: '张三' } }, protected: ['/name'] }));
    expect(marked()).toBe(true);
    expect(resetEntry()).not.toBeNull();
    fireEvent.click(resetEntry() as HTMLElement);
    expect(marked()).toBe(false);
    expect(resetEntry()).toBeNull();
  });

  it('宿主保存后没有带回保护标志时，字段上还是本人写的值就保留标记；值被换成别的就清除', () => {
    const fake = mountName();
    typeName('李四');
    act(() => fake.update({ protected: [] }));
    expect(marked()).toBe(true);
    act(() => fake.update({ snapshot: { ...fake.snapshot, data: { name: '王五' } } }));
    expect(marked()).toBe(false);
    expect(resetEntry()).toBeNull();
  });

  it('真实控制器：全量还原与单项还原即时清除已改，保存后保留，冲突重新应用后不变，舍弃后以远端为准', async () => {
    const initial: Record<string, unknown> = { name: '张三' };
    let current: SurfaceSnapshot = { ...snapshot([input('name', '姓名')], initial), protected: [] };
    /** 像真实宿主一样保存并维护人工保护：set 加入、reset 移除、resetAll 清空。 */
    const port: HostPort = {
      load: async () => current,
      save: async (_id, mutation) => {
        let data: Record<string, unknown> = { ...current.data };
        const protectedPaths = new Set(current.protected ?? []);
        for (const change of mutation.changes) {
          if (change.op === 'resetAll') {
            data = { ...initial };
            protectedPaths.clear();
          } else if (change.op === 'reset') {
            data[change.path.slice(1)] = initial[change.path.slice(1)];
            protectedPaths.delete(change.path);
          } else {
            data[change.path.slice(1)] = change.value;
            protectedPaths.add(change.path);
          }
        }
        current = { ...current, revision: current.revision + 1, data, protected: [...protectedPaths] };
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

    typeName('李四');
    expect(marked()).toBe(true);
    expect(controller.humanTouched).toEqual(['/name']);
    await act(async () => {
      expect(await controller.flush()).toMatchObject({ ok: true });
    });
    // 保存后宿主带回保护标志：标记保留。
    expect(marked()).toBe(true);
    // 手工输回原值并保存：保护标志还在，标记保留到明确还原。
    typeName('张三');
    await act(async () => {
      await controller.flush();
    });
    expect(controller.snapshot.data['name']).toBe('张三');
    expect(controller.snapshot.protected).toEqual(['/name']);
    expect(marked()).toBe(true);

    await act(async () => {
      expect(await controller.confirmResetAll(controller.requestResetAll())).toMatchObject({ ok: true });
    });
    expect(controller.data['name']).toBe('张三');
    expect(controller.humanTouched).toEqual([]);
    expect(marked()).toBe(false);
    expect(resetEntry()).toBeNull();

    typeName('王五');
    expect(marked()).toBe(true);
    await act(async () => {
      await controller.flush();
    });
    fireEvent.click(resetEntry() as HTMLElement);
    expect(marked()).toBe(false);
    await act(async () => {
      await controller.flush();
    });
    expect(controller.snapshot.protected).toEqual([]);
    expect(marked()).toBe(false);

    // 未保存的修改遇到远端更新：进入冲突，标记保留；重新应用后并入新版本，标记不变。
    typeName('赵六');
    const stale: SurfaceSnapshot = { ...controller.snapshot, revision: controller.snapshot.revision + 1, data: { name: '张三', city: '北京' } };
    act(() => {
      controller.applyRemote(stale);
    });
    current = stale;
    expect(controller.conflict).not.toBeNull();
    expect(marked()).toBe(true);
    await act(async () => {
      expect(await controller.resolveConflict('reapply')).toMatchObject({ ok: true });
    });
    expect(controller.conflict).toBeNull();
    expect(controller.snapshot.data['name']).toBe('赵六');
    expect(controller.snapshot.protected).toEqual(['/name']);
    expect(marked()).toBe(true);

    // 舍弃本地修改：保护标志以远端为准。
    typeName('钱七');
    const fresh: SurfaceSnapshot = { ...controller.snapshot, revision: controller.snapshot.revision + 1, data: { name: '张三', city: '北京' }, protected: [] };
    act(() => {
      controller.applyRemote(fresh);
    });
    current = fresh;
    expect(marked()).toBe(true);
    await act(async () => {
      expect(await controller.resolveConflict('discard')).toEqual({ ok: true });
    });
    expect(controller.snapshot.data['name']).toBe('张三');
    expect(marked()).toBe(false);
  });
});
