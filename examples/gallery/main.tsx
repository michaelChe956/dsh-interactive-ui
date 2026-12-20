/**
 * 交互组件图鉴：目录里每个组件一节（锚点是类型名），每节用 SurfaceView 渲染该组件的多种状态。
 *
 * 每张卡都是真实 SurfaceController 加内存 HostPort：输入能写回、保存能抬高版本、本地动作真的到宿主。
 * 输入组件另给一个全屏示例：同一个控制器在内嵌与全屏之间切换，收起不丢未提交的修改。
 */
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { COMPONENT_TYPES, type ActionDescriptor, type ActionSource, type Component, type ComponentType, type FieldMeta, type SurfaceSnapshot, type ValidationState } from '@iui/protocol';
import { ActionClient, type SurfaceController } from '@iui/core';
import { defaultTheme, SurfaceView, type Theme } from '@iui/react';
import { GALLERY_RULE, MemoryPort } from './memory-port.js';
import '@iui/react/theme.css';
import './gallery.css';

const port = new MemoryPort();

const contrastTheme: Theme = {
  className: 'gallery-contrast',
  variables: {
    '--ink': '#392455',
    '--ink2': '#65417e',
    '--line': '#d8c5e9',
    '--bg': '#f1e6f9',
    '--card': '#faf3ff',
    '--blue': '#713d94',
    '--blue-soft': '#e9d9f7',
  },
};

// ---------- 夹具 ----------

const LONG_CN = '这是一段用来确认长中文不会撑破卡片的很长很长的说明文字，'.repeat(4);
const LONG_EN = 'Supercalifragilisticexpialidocious'.repeat(4);
const ORIGIN = { templateFingerprint: 'gallery-template-1', sourceVersion: 'gallery-source-1' };

/** 与卡片版本对得上的预检结果：干净状态下预检仍然新鲜。 */
const validationFor = (revision: number): ValidationState => ({
  dataRevision: revision,
  templateFingerprint: ORIGIN.templateFingerprint,
  sourceVersion: ORIGIN.sourceVersion,
  ruleVersion: GALLERY_RULE,
  issues: [],
});

interface CardExtra {
  /** 声明一个可执行的本地动作，组件用 actionId 引用它。 */
  readonly action?: string;
  /** 声明 agent/tool 动作，交给共享外壳的 ActionOutlet。 */
  readonly actionDescriptors?: readonly ActionDescriptor[];
  /** 带来源与预检：排空保存后仍然可提交。 */
  readonly checked?: boolean;
  /** 动作来源：声明了 tool 动作的卡片必须标 template，协议才会按宿主视图校验。 */
  readonly actionSource?: ActionSource;
}

let serial = 0;

function card(components: Component[], data: Record<string, unknown> = {}, extra: CardExtra = {}): SurfaceSnapshot {
  serial += 1;
  const action = extra.action;
  const descriptors: readonly ActionDescriptor[] = extra.actionDescriptors ?? (action === undefined ? [] : [{ id: action, kind: 'local', prepare: 'none', executable: true, terminal: false }]);
  const requests = descriptors.map(({ id, kind, read, write }) => ({ id, kind, ...(read === undefined ? {} : { read }), ...(write === undefined ? {} : { write }) }));
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: `gallery-${serial}`,
    revision: 1,
    status: 'open',
    title: '图鉴卡片',
    summary: '',
    view: {
      modes: ['inline', 'fullscreen'],
      root: components[0]?.id ?? '',
      components,
      actions: requests,
    },
    data,
    actions: descriptors,
    ...(extra.checked ? { origin: ORIGIN, validation: validationFor(1) } : {}),
    ...(extra.actionSource === undefined ? {} : { origin: { ...ORIGIN, actionSource: extra.actionSource } }),
  };
}

const text = (id: string, content: string, extra: Record<string, unknown> = {}): Component => ({ id, type: 'Text', text: content, ...extra });
const input = (id: string, label: string, extra: Record<string, unknown> = {}): Component => ({ id, type: 'TextInput', label, bind: `/${id}`, ...extra });

/** 多个顶层组件套进一个 Stack：外壳只渲染从根可达的节点。 */
function stack(children: Component[], extra: Record<string, unknown> = {}): Component[] {
  return [{ id: 'root', type: 'Stack', children: children.map((child) => child.id), ...extra }, ...children];
}

/** 只有一个组件或一棵树、并声明了本地动作 go 的卡片。 */
const localDemo = (component: Component | Component[], data: Record<string, unknown> = {}, checked = false): SurfaceSnapshot =>
  card(Array.isArray(component) ? component : [component], data, { action: 'go', checked });

// ---------- 卡片 ----------

type Log = (line: string) => void;

/** 全屏关闭没有回调：包一层控制器，让 closeView 顺带把图鉴的全屏状态收起。 */
function withCloseHook(controller: SurfaceController, onClose: () => void): SurfaceController {
  return new Proxy(controller, {
    get(target, key) {
      if (key === 'closeView') {
        return () => {
          target.closeView();
          onClose();
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value as (...args: never[]) => unknown).bind(target) : value;
    },
  }) as SurfaceController;
}

interface CardProps {
  readonly snapshot: SurfaceSnapshot;
  readonly stateId: string;
  readonly log: Log;
  /** 给出展开入口：同一个控制器在内嵌与全屏之间切换。 */
  readonly fullscreen?: boolean;
  readonly debounceMs?: number;
  /** 页面当前选中的主题：对比主题要作用到每个渲染器。 */
  readonly theme: Theme;
  /** 宿主对本地动作的响应，可以在卡片之外改宿主数据。 */
  readonly onAction?: (actionId: string, surfaceId: string) => string;
}

function DemoCard({ snapshot, stateId, log, fullscreen = false, debounceMs, theme, onAction }: CardProps) {
  const [controller] = useState(() => port.open(snapshot, { debounceMs }));
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => () => controller.dispose(), [controller]);
  const shown = useMemo(() => (fullscreen ? withCloseHook(controller, () => setOpen(false)) : controller), [controller, fullscreen]);
  const status = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => `${controller.snapshot.revision}:${controller.unsaved ? 'unsaved' : 'saved'}`,
  );
  const [revision, state] = status.split(':') as [string, string];
  const actionClient = useMemo(() => (snapshot.actions.some((action) => action.kind !== 'local') ? new ActionClient({ port, controller }) : undefined), [controller, snapshot.actions]);
  const onLocalIntent = (actionId: string, payload?: unknown): string => {
    const reply = onAction?.(actionId, snapshot.surfaceId) ?? '已受理';
    log(`已受理本地动作 ${actionId}${payload === undefined ? '' : `，负载 ${JSON.stringify(payload)}`}`);
    return reply;
  };
  return (
    <>
      {fullscreen ? (
        <button
          ref={trigger}
          type="button"
          className="gallery-demo__expand"
          onClick={() => {
            trigger.current?.focus();
            setOpen(true);
          }}
        >
          展开全屏
        </button>
      ) : null}
      {fullscreen && open ? (
        <SurfaceView controller={shown} mode="fullscreen" theme={theme} onLocalIntent={onLocalIntent} actionClient={actionClient} />
      ) : (
        <SurfaceView controller={shown} mode="inline" theme={theme} onLocalIntent={onLocalIntent} actionClient={actionClient} />
      )}
      <p className="gallery-demo__status" data-testid={`status-${stateId}`} data-surface-state={state} data-revision={revision}>
        {state === 'unsaved' ? '未保存' : '已保存'} · 版本 {revision}
      </p>
    </>
  );
}

// ---------- 各节示例 ----------

interface Demo {
  readonly state: string;
  readonly label: string;
  /** stateId 是「类型-状态」，卡片状态行的测试标识用它。 */
  readonly render: (log: Log, stateId: string, theme: Theme) => ReactNode;
}

interface Section {
  readonly type: ComponentType;
  readonly summary: string;
  readonly demos: readonly Demo[];
}

type DemoOptions = Omit<CardProps, 'snapshot' | 'stateId' | 'log' | 'theme'>;

const demo = (state: string, label: string, snapshot: SurfaceSnapshot, options: DemoOptions = {}): Demo => ({
  state,
  label,
  render: (log, stateId, theme) => <DemoCard snapshot={snapshot} stateId={stateId} log={log} theme={theme} {...options} />,
});

const files = [
  { id: 'file-1', name: '发票.pdf', mimeType: 'application/pdf', size: 204800 },
  { id: 'file-2', name: '行程单.png', mimeType: 'image/png', size: 91234 },
  { id: 'file-3', name: `${LONG_EN}.docx`, size: 1536000 },
];

const tableRows = Array.from({ length: 12 }, (_, index) => ({
  id: `row-${index + 1}`,
  name: ['张三', '李四', '王五', '赵六', '钱七', '孙八'][index % 6] ?? '',
  amount: [300, 120, null, 1200, 5, 860][index % 6] ?? null,
  code: ['C', 'A', 'E', 'B', 'D'][index % 5] ?? '',
}));

const formSchema = {
  type: 'object',
  required: ['name'],
  properties: {
    name: { type: 'string', title: '姓名', minLength: 2 },
    amount: { type: 'string', format: 'decimal', title: '金额' },
    qty: { type: 'integer', title: '数量', minimum: 0 },
    urgent: { type: 'boolean', title: '是否加急' },
    kind: { type: 'string', title: '类型', enum: ['标准', '加急'] },
    day: { type: 'string', format: 'date', title: '日期' },
    note: { type: 'string', title: '备注', description: '不超过两百字' },
  },
};
const formData = { name: '张三', amount: '1280.50', qty: 2, urgent: true, kind: '标准', day: '2026-12-08', note: '' };

/** 字段元数据外加宿主声明的展示状态（渲染器读取，协议允许附加属性）。 */
type GalleryFieldMeta = FieldMeta & { readonly status?: 'ok' | 'warn' | 'err'; readonly edited?: boolean };

const groupedMeta: GalleryFieldMeta[] = [
  { path: '/name', label: '姓名', writable: 'user', group: '申请人' },
  { path: '/day', label: '日期', writable: 'user', group: '申请人' },
  { path: '/amount', label: '金额', writable: 'user', group: '费用', status: 'ok' },
  { path: '/qty', label: '数量', writable: 'user', group: '费用', edited: true },
  { path: '/urgent', label: '是否加急', writable: 'user', group: '费用', status: 'warn' },
  { path: '/kind', label: '类型', writable: 'user', group: '费用' },
  { path: '/note', label: '备注', writable: 'user' },
];

const blockedMeta: GalleryFieldMeta[] = [{ path: '/amount', label: '金额', writable: 'user', status: 'err' }];

const SECTIONS: readonly Section[] = [
  {
    type: 'Stack',
    summary: '纵向或横向排布子组件；间距与折行由声明决定。',
    demos: [
      demo('vertical', '默认纵向', card(stack([text('a', '第一步：核对发票信息'), text('b', '第二步：确认报销金额'), text('c', '第三步：提交审核')]))),
      demo(
        'horizontal',
        '横向排布，自动折行',
        card(
          stack(
            [
              { id: 'b1', type: 'Badge', label: '草稿', tone: 'warning' } as Component,
              { id: 'b2', type: 'Badge', label: '已核对', tone: 'success' } as Component,
              text('t', LONG_CN),
            ],
            { direction: 'horizontal', gap: 16 },
          ),
        ),
      ),
      demo('label', '带标题', card(stack([text('a', '标题下面的第一项'), text('b', '标题下面的第二项')], { label: '材料清单' }))),
    ],
  },
  {
    type: 'Grid',
    summary: '按列数排成网格，窄屏自动变成单列。',
    demos: [
      demo(
        'two',
        '默认两列',
        card(
          stack(
            [
              { id: 'm1', type: 'Metric', label: '本月报销', value: '3,280', unit: '元' } as Component,
              { id: 'm2', type: 'Metric', label: '待审批', value: 4, unit: '单' } as Component,
              { id: 'm3', type: 'Metric', label: '已通过', value: 12, unit: '单' } as Component,
              { id: 'm4', type: 'Metric', label: '驳回', value: 1, unit: '单' } as Component,
            ],
            { id: 'root', type: 'Grid' },
          ),
        ),
      ),
      demo(
        'three',
        '三列、间距 8',
        card(
          stack(
            [
              text('a', '左'),
              { id: 'b', type: 'Badge', label: '中', tone: 'info' } as Component,
              text('c', '说明文字自动折行'),
              { id: 'd', type: 'Alert', label: '提醒', text: '网格项各自收缩。', tone: 'info' } as Component,
              text('e', '右'),
              { id: 'f', type: 'Badge', label: '尾', tone: 'accent' } as Component,
            ],
            { id: 'root', type: 'Grid', columns: 3, gap: 8 },
          ),
        ),
      ),
    ],
  },
  {
    type: 'Group',
    summary: '带标题与说明的分组容器。',
    demos: [
      demo(
        'titled',
        '标题加说明',
        card([
          { id: 'g', type: 'Group', label: '基本信息', description: '请按发票原样填写。', children: ['a', 'b'] },
          text('a', '分组里的第一项'),
          { id: 'b', type: 'Badge', label: '已核对', tone: 'success' },
        ]),
      ),
      demo('untitled', '只有边框的分组', card([{ id: 'g', type: 'Group', children: ['a'] }, text('a', '没有标题的分组')])),
    ],
  },
  {
    type: 'Tabs',
    summary: '页签切换子面板；方向键与首尾键可切换。',
    demos: [
      demo(
        'default',
        '三个页签',
        card([
          {
            id: 't',
            type: 'Tabs',
            label: '报销分类',
            options: [
              { value: 'a', label: '交通' },
              { value: 'b', label: '餐饮' },
              { value: 'c', label: '住宿' },
            ],
            children: ['a', 'b', 'c'],
          },
          text('a', '交通费面板：打车、公交、地铁。'),
          text('b', '餐饮费面板：工作餐、加班餐。'),
          text('c', '住宿费面板：出差住宿。'),
        ]),
      ),
      demo(
        'initial',
        '默认停在第三个页签',
        card([
          { id: 't', type: 'Tabs', initialTab: 2, children: ['a', 'b', 'c'] },
          text('a', '面板一'),
          text('b', '面板二'),
          text('c', '面板三：默认显示这一页。'),
        ]),
      ),
    ],
  },
  {
    type: 'Divider',
    summary: '分隔线；带标题时文字居中。',
    demos: [
      demo('plain', '分隔线', card(stack([text('a', '分隔线上方的内容'), { id: 'd', type: 'Divider' }, text('b', '分隔线下方的内容')]))),
      demo('labelled', '带标题', card(stack([text('a', '正文'), { id: 'd', type: 'Divider', label: '以下为附件' }, text('b', '附件说明')]))),
    ],
  },
  {
    type: 'Text',
    summary: '文本一律按文字输出；支持强调、代码与换行的富文本片段。',
    demos: [
      demo('plain', '默认', card([text('t', '报销单已提交，等待财务审核。')])),
      demo('long', '长中文与长英文', card(stack([text('cn', LONG_CN), text('en', LONG_EN)]))),
      demo('muted', '弱化说明', card([text('t', '提交后可在三日内撤回。', { tone: 'muted' })])),
      demo(
        'bound',
        '绑定值',
        card(stack([{ id: 't', type: 'Text', bind: '/status' }, { id: 'e', type: 'Text', bind: '/empty' }]), { status: '审核中', empty: null }),
      ),
      demo(
        'rich',
        '富文本片段',
        card([
          {
            id: 't',
            type: 'Text',
            segments: [
              '共 ',
              { text: '3', strong: true },
              ' 张发票，合计 ',
              { text: '1,280.50', strong: true },
              ' 元',
              { br: true },
              { text: 'INV-2026-1208', code: true },
              ' 为其中最高的一张。',
            ],
          },
        ]),
      ),
    ],
  },
  {
    type: 'Badge',
    summary: '状态标签：色调同时用文字与图标表达。',
    demos: [
      demo(
        'tones',
        '六种色调',
        card(
          stack(
            [
              { id: 'a', type: 'Badge', label: '草稿' } as Component,
              { id: 'b', type: 'Badge', label: '审核中', tone: 'info' } as Component,
              { id: 'c', type: 'Badge', label: '已通过', tone: 'success' } as Component,
              { id: 'd', type: 'Badge', label: '待补充', tone: 'warning' } as Component,
              { id: 'e', type: 'Badge', label: '已驳回', tone: 'danger' } as Component,
              { id: 'f', type: 'Badge', label: '加急', tone: 'accent' } as Component,
            ],
            { direction: 'horizontal' },
          ),
        ),
      ),
      demo('long', '长文本', card([{ id: 'a', type: 'Badge', label: `${LONG_CN}尾注`, tone: 'warning' }])),
    ],
  },
  {
    type: 'Alert',
    summary: '提示条：提示与成功是状态播报，警告与危险是即时警示。',
    demos: [
      demo('info', '提示', card([{ id: 'a', type: 'Alert', label: '已保存', text: '修改已写入，可继续填写。' }])),
      demo('success', '成功', card([{ id: 'a', type: 'Alert', label: '提交成功', text: '单据已进入审核队列。', tone: 'success' }])),
      demo('warning', '警告（长文本）', card([{ id: 'a', type: 'Alert', label: '请留意', text: `${LONG_CN}${LONG_EN}`, tone: 'warning' }])),
      demo('danger', '危险', card([{ id: 'a', type: 'Alert', label: '无法提交', text: '有 2 项未通过校验，请核对后再试。', tone: 'danger' }])),
    ],
  },
  {
    type: 'Metric',
    summary: '关键指标：数值、单位与变化。',
    demos: [
      demo('static', '静态数值', card([{ id: 'm', type: 'Metric', label: '本月报销', value: '3,280.50', unit: '元', delta: '较上月 +12.5%', trend: 'up' }])),
      demo('bound', '绑定值', card([{ id: 'm', type: 'Metric', label: '待审批', bind: '/pending' }], { pending: 4 })),
      demo('empty', '空值显示占位', card([{ id: 'm', type: 'Metric', label: '缺失指标', bind: '/missing' }], { missing: null })),
    ],
  },
  {
    type: 'Table',
    summary: '按声明列渲染，行键稳定；可排序、翻页。绑定的表格只显示宿主交付的可信页。',
    demos: [
      demo(
        'paged',
        '排序与翻页（每页 5 行）',
        card([
          {
            id: 't',
            type: 'Table',
            label: '报销明细',
            columns: ['name', 'code', 'amount'],
            headers: { name: '姓名', code: '编码', amount: '金额' },
            rowKey: 'id',
            rows: tableRows,
            pageSize: 5,
            sortable: ['code', 'amount'],
          },
        ]),
      ),
      demo('empty', '空数据', card([{ id: 't', type: 'Table', columns: ['name'], rows: [], emptyText: '本期没有报销记录' }])),
      demo('bound', '绑定表格：行只来自宿主可信页（当前为空）', card([{ id: 't', type: 'Table', label: '远端明细', columns: ['name'], bind: '/rows' }], { rows: tableRows })),
    ],
  },
  {
    type: 'Chart',
    summary: 'SVG 图表，附带等价数据表。',
    demos: [
      demo(
        'bar',
        '柱状图（两个系列）',
        card([
          {
            id: 'c',
            type: 'Chart',
            label: '月度报销',
            chart: {
              categories: ['一月', '二月', '三月', '四月', '五月', '六月'],
              series: [
                { name: '交通', values: [120, 80, 200, 160, 140, 220] },
                { name: '餐饮', values: [300, 260, 310, 280, 330, 290] },
              ],
            },
          },
        ]),
      ),
      demo(
        'line',
        '折线图',
        card([
          {
            id: 'c',
            type: 'Chart',
            label: '待审批趋势',
            chart: { kind: 'line', categories: ['周一', '周二', '周三', '周四', '周五'], series: [{ name: '待审批', values: [4, 6, 3, 8, 5] }] },
          },
        ]),
      ),
      demo(
        'bound',
        '绑定值',
        card([{ id: 'c', type: 'Chart', bind: '/chart' }], {
          chart: { categories: ['一季度', '二季度'], series: [{ name: '差旅', values: [900, 1250] }] },
        }),
      ),
    ],
  },
  {
    type: 'Choice',
    summary: '单选用单选框、多选用复选框；写回的是选项值。',
    demos: [
      demo(
        'default',
        '单选',
        card(
          [{ id: 'c', type: 'Choice', label: '报销周期', bind: '/period', options: [{ value: '7d', label: '近七天' }, { value: '30d', label: '近三十天' }, { value: '90d', label: '近九十天' }] }],
          { period: '7d' },
        ),
      ),
      demo(
        'inline',
        '单选，同行排布',
        card(
          [{ id: 'c', type: 'Choice', label: '紧急程度', bind: '/level', inline: true, options: [{ value: 'normal', label: '普通' }, { value: 'high', label: '紧急' }] }],
          { level: 'normal' },
        ),
      ),
      demo(
        'multi',
        '多选',
        card(
          [{ id: 'c', type: 'Choice', label: '费用类型', bind: '/kinds', multi: true, options: [{ value: 'travel', label: '交通' }, { value: 'meal', label: '餐饮' }, { value: 'stay', label: '住宿' }] }],
          { kinds: ['travel'] },
        ),
      ),
      demo(
        'readonly',
        '只读（writable: none）',
        card(
          [{ id: 'c', type: 'Choice', label: '报销周期', bind: '/period', writable: 'none', options: [{ value: '7d', label: '近七天' }, { value: '30d', label: '近三十天' }] }],
          { period: '30d' },
        ),
      ),
      demo(
        'blocked',
        '阻断问题',
        card(
          [
            {
              id: 'c',
              type: 'Choice',
              label: '报销周期',
              bind: '/period',
              status: 'err',
              issues: [{ severity: 'error', message: '该周期已结账，请重新选择' }],
              options: [
                { value: '7d', label: '近七天' },
                { value: '30d', label: '近三十天' },
              ],
            },
          ],
          { period: '7d' },
        ),
      ),
      demo(
        'empty',
        '空值',
        card([{ id: 'c', type: 'Choice', label: '报销周期', bind: '/period', options: [{ value: '7d', label: '近七天' }, { value: '30d', label: '近三十天' }] }], { period: null }),
      ),
      demo(
        'long',
        '长标签与长选项',
        card(
          [{ id: 'c', type: 'Choice', label: `${LONG_CN}：请选择`, bind: '/period', options: [{ value: '7d', label: `${LONG_EN}（近七天）` }, { value: '30d', label: '近三十天' }] }],
          { period: null },
        ),
      ),
      demo(
        'fullscreen',
        '内嵌与全屏共用一份草稿',
        card(
          [{ id: 'c', type: 'Choice', label: '审批流向', bind: '/flow', options: [{ value: 'direct', label: '直接主管审批' }, { value: 'dept', label: '部门领导审批' }, { value: 'both', label: '逐级审批' }] }],
          { flow: 'direct' },
        ),
        { fullscreen: true },
      ),
    ],
  },
  {
    type: 'TextInput',
    summary: '单行或多行文本；输入法组合结束后才落下编辑。',
    demos: [
      demo('default', '默认', card([input('name', '收件人', { placeholder: '请输入收件人' })], { name: '张三' })),
      demo('readonly', '只读（writable: none）', card([input('name', '收件人', { writable: 'none' })], { name: '张三' })),
      demo(
        'blocked',
        '阻断问题',
        card(
          [
            input('name', '收件人', {
              status: 'err',
              issues: [
                { severity: 'error', message: '收件人不在通讯录中' },
                { severity: 'warning', message: '姓名含生僻字' },
              ],
            }),
          ],
          { name: '张三' },
        ),
      ),
      demo('long', '长标签与长占位', card([input('name', `${LONG_CN}：收件人`, { placeholder: LONG_EN })], { name: '' })),
      demo('multiline', '多行', card([input('note', '备注', { multiline: true, rows: 4 })], { note: '第一行\n第二行' })),
      demo('empty', '空值', card([input('name', '收件人')], { name: null })),
      demo(
        'fullscreen',
        '内嵌与全屏共用一份草稿',
        card(stack([input('name', '收件人'), input('phone', '联系电话')]), { name: '张三', phone: '' }),
        { fullscreen: true },
      ),
    ],
  },
  {
    type: 'NumberInput',
    summary: '数字与整数输入；不是数字或越界时不写回，只在字段下说明。',
    demos: [
      demo('default', '默认', card([{ id: 'n', type: 'NumberInput', label: '人数', bind: '/count' }], { count: 2 })),
      demo('range', '范围、整数与单位', card([{ id: 'n', type: 'NumberInput', label: '报销金额', bind: '/amount', min: 0, max: 5000, integer: true, unit: '元' }], { amount: 1280 })),
      demo('readonly', '只读（writable: none）', card([{ id: 'n', type: 'NumberInput', label: '人数', bind: '/count', writable: 'none' }], { count: 2 })),
      demo(
        'blocked',
        '阻断问题',
        card([{ id: 'n', type: 'NumberInput', label: '人数', bind: '/count', status: 'err', issues: [{ severity: 'error', message: '超出本次行程登记人数' }] }], { count: 2 }),
      ),
      demo('empty', '空值', card([{ id: 'n', type: 'NumberInput', label: '人数', bind: '/count' }], { count: null })),
    ],
  },
  {
    type: 'DateInput',
    summary: '日期与日期时间输入。',
    demos: [
      demo('default', '日期', card([{ id: 'd', type: 'DateInput', label: '出发日期', bind: '/day', min: '2026-01-01', max: '2026-12-31' }], { day: '2026-12-08' })),
      demo(
        'datetime',
        '日期时间：可编辑完整偏移的文本（带秒与 Z 或 ±HH:mm）',
        card([{ id: 'd', type: 'DateInput', label: '出发时间', bind: '/at', format: 'date-time' }], { at: '2026-12-08T09:30:00+08:00' }),
      ),
      demo('readonly', '只读（writable: none）', card([{ id: 'd', type: 'DateInput', label: '出发日期', bind: '/day', writable: 'none' }], { day: '2026-12-08' })),
      demo(
        'blocked',
        '阻断问题',
        card([{ id: 'd', type: 'DateInput', label: '出发日期', bind: '/day', status: 'err', issues: [{ severity: 'error', message: '出发日期晚于返程日期' }] }], { day: '2026-12-08' }),
      ),
    ],
  },
  {
    type: 'Form',
    summary: '按 Schema 渲染的表单（JSON Forms 驱动）；字符串字段失焦提交，其余类型用对应控件。',
    demos: [
      demo('flat', '平铺字段', card([{ id: 'f', type: 'Form', label: '报销信息', schema: formSchema }], formData)),
      demo(
        'grouped',
        '按字段元数据分组，带宿主声明的状态',
        card(
          [
            {
              id: 'f',
              type: 'Form',
              label: '报销信息',
              badge: '已填 5 项',
              hint: '带 ✎ 的字段已被修改',
              schema: formSchema,
              fieldMeta: groupedMeta,
            },
          ],
          formData,
        ),
      ),
      demo(
        'rows',
        '对象数组逐行展开',
        card(
          [
            {
              id: 'f',
              type: 'Form',
              label: '明细',
              schema: {
                type: 'object',
                properties: {
                  lines: {
                    type: 'array',
                    title: '明细',
                    items: {
                      type: 'object',
                      properties: { item: { type: 'string', title: '项目' }, amount: { type: 'string', format: 'decimal', title: '金额' } },
                    },
                  },
                },
              },
            },
          ],
          { lines: [{ item: '打车', amount: '46.00' }, { item: '餐费', amount: '128.00' }] },
        ),
      ),
      demo('readonly', '只读（writable: none）', card([{ id: 'f', type: 'Form', label: '报销信息', schema: formSchema, writable: 'none' }], formData)),
      demo(
        'blocked',
        '阻断问题',
        card(
          [
            {
              id: 'f',
              type: 'Form',
              label: '报销信息',
              schema: formSchema,
              issues: [
                { path: '/amount', severity: 'error', message: '金额与发票不符' },
                { severity: 'warning', message: '整单接近本月预算上限' },
              ],
              fieldMeta: blockedMeta,
            },
          ],
          formData,
        ),
      ),
      demo(
        'empty',
        '全部空值',
        card([{ id: 'f', type: 'Form', label: '报销信息', schema: formSchema }], { name: null, amount: null, qty: null, urgent: null, kind: null, day: null, note: null }),
      ),
      demo('fullscreen', '内嵌与全屏共用一份草稿', card([{ id: 'f', type: 'Form', label: '报销信息', schema: formSchema }], formData), { fullscreen: true }),
    ],
  },
  {
    type: 'FileList',
    summary: '只显示宿主给的文件引用；打开是本地动作。',
    demos: [
      demo('static', '声明里的文件', card([{ id: 'l', type: 'FileList', label: '附件', files }])),
      demo('bound', '绑定到文件引用数组', card([{ id: 'l', type: 'FileList', label: '附件', bind: '/files' }], { files })),
      demo('empty', '没有附件', card([{ id: 'l', type: 'FileList', label: '附件', files: [] }])),
      demo('open', '带打开入口', localDemo({ id: 'l', type: 'FileList', label: '附件', files, actionId: 'go' })),
    ],
  },
  {
    type: 'FileUpload',
    summary: '选择入口只申请文件引用（本地动作），上传与解析都走宿主的授权入口。',
    demos: [
      demo(
        'pick',
        '选择后宿主把文件引用写回',
        localDemo({ id: 'u', type: 'FileUpload', label: '上传发票', bind: '/files', actionId: 'go', accept: ['application/pdf', 'image/*'], multiple: true }, { files: [] }),
        {
          onAction: (_actionId, surfaceId) => {
            port.push(surfaceId, (data) => {
              data['files'] = files.slice(0, 2);
            });
            return '已受理，正在读取文件引用';
          },
        },
      ),
      demo('busy', '处理中', card([{ id: 'u', type: 'FileUpload', label: '上传发票', bind: '/files', actionId: 'go', busy: true }], { files }, { action: 'go' })),
      demo('empty', '没有声明动作时不出现入口', card([{ id: 'u', type: 'FileUpload', label: '上传发票' }], { files: [] })),
    ],
  },
  {
    type: 'Issues',
    summary: '问题清单：按严重级别着色；开启定位后可把焦点移到出问题的字段。',
    demos: [
      demo(
        'bound',
        '绑定的问题清单',
        card(
          [{ id: 'i', type: 'Issues', label: '待处理', bind: '/issues' }],
          {
            issues: [
              { severity: 'error', message: '发票金额与报销金额不符' },
              { severity: 'warning', message: LONG_CN },
              { severity: 'info', message: '补充行程单可以加快审核' },
            ],
          },
        ),
      ),
      demo(
        'locate',
        '带定位',
        card(stack([{ id: 'i', type: 'Issues', bind: '/issues', locate: true }, input('amount', '金额')]), {
          issues: [{ severity: 'error', message: '金额与发票不符', path: '/amount' }],
          amount: '',
        }),
      ),
      demo('empty', '没有问题', card([{ id: 'i', type: 'Issues', label: '校验结果', bind: '/issues' }], { issues: [] })),
    ],
  },
  {
    type: 'ActionBar',
    summary: '操作栏：说明、未保存提示与主按钮；Button 子组件排在同一行。',
    demos: [
      demo(
        'note',
        '说明加按钮',
        // Button 是 ActionBar 的子组件：单父，不能再被外层容器引用。
        localDemo([
          { id: 'bar', type: 'ActionBar', label: '确认无误后继续', children: ['b1', 'b2'] },
          { id: 'b1', type: 'Button', label: '上一步', actionId: 'go', variant: 'secondary' },
          { id: 'b2', type: 'Button', label: '继续', actionId: 'go', variant: 'primary' },
        ]),
      ),
      demo(
        'primary',
        '主按钮：可提交才可点；有未保存修改时禁用',
        card(stack([input('name', '收件人'), { id: 'bar', type: 'ActionBar', actionId: 'go', actionLabel: '提交报销' }]), { name: '张三' }, { action: 'go', checked: true }),
      ),
      demo(
        'outlet',
        'agent 与 tool 动作：先预览再确认',
        card(
          stack([
            { id: 'agent', type: 'Button', label: '发送摘要', actionId: 'gallery-agent', variant: 'primary' },
            { id: 'tool', type: 'Button', label: '执行工具', actionId: 'gallery-tool', variant: 'secondary' },
          ]),
          { name: '张三' },
          {
            actionDescriptors: [
              { id: 'gallery-agent', kind: 'agent', read: ['/name'], prepare: 'required', executable: true, terminal: false, label: '发送摘要' },
              { id: 'gallery-tool', kind: 'tool', prepare: 'required', executable: true, terminal: false, label: '执行工具' },
            ],
            actionSource: 'template',
          },
        ),
      ),
    ],
  },
  {
    type: 'Button',
    summary: '按钮：四种外观，可带图标与副文本；点击发出本地动作。',
    demos: [
      demo(
        'variants',
        '四种外观',
        localDemo(
          stack([
            { id: 'b1', type: 'Button', label: '主要操作', actionId: 'go', variant: 'primary' },
            { id: 'b2', type: 'Button', label: '次要操作', actionId: 'go', variant: 'secondary' },
            { id: 'b3', type: 'Button', label: '幽灵按钮', actionId: 'go', variant: 'ghost' },
            { id: 'b4', type: 'Button', label: '删除', actionId: 'go', variant: 'danger' },
          ], { direction: 'horizontal' }),
        ),
      ),
      demo('rich', '图标与副文本', localDemo({ id: 'b', type: 'Button', label: '继续分析', actionId: 'go', icon: '▶', description: '近三十天', variant: 'primary' })),
      demo('disabled', '禁用', card([{ id: 'b', type: 'Button', label: '继续分析', actionId: 'go', disabled: true }], {}, { action: 'go' })),
      demo('loading', '处理中', card([{ id: 'b', type: 'Button', label: '正在提交', actionId: 'go', loading: true }], {}, { action: 'go' })),
    ],
  },
  {
    type: 'Receipt',
    summary: '操作回执：五种状态各有文字与色调，明细用标签值对。',
    demos: [
      demo(
        'succeeded',
        '成功',
        card([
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
              { label: '审批人', value: '王五' },
            ],
          },
        ]),
      ),
      demo('failed', '失败', card([{ id: 'r', type: 'Receipt', label: '导入发票', status: 'failed', summary: '发票识别失败，请重新上传。' }])),
      demo('partial', '部分生效', card([{ id: 'r', type: 'Receipt', label: '批量审批', status: 'partial', summary: '12 单通过，3 单待补充材料。' }])),
      demo('pending', '处理中', card([{ id: 'r', type: 'Receipt', label: '提交报销', status: 'pending', summary: '正在等待审批系统响应。' }])),
      demo('unknown', '结果待核对', card([{ id: 'r', type: 'Receipt', label: '渠道对账', status: 'unknown', summary: '宿主响应超时，结果待核对；稍后自动重试。' }])),
    ],
  },
];

// ---------- 页面 ----------

/** 外壳安全摘要：已关闭的卡片只留摘要。 */
const summary = port.open(
  {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'gallery-summary',
    revision: 1,
    status: 'closed',
    title: '卡片摘要',
    summary: '切换主题可查看主题变量如何应用到共享外壳。',
    view: { modes: ['inline', 'fullscreen'], root: 'summary', components: [{ id: 'summary', type: 'Text', text: '已关闭的卡片不渲染组件树。' }], actions: [] },
    actions: [],
    data: {},
  },
  { debounceMs: 0 },
);

function Gallery() {
  const [contrast, setContrast] = useState(false);
  const [entries, push] = useReducer((lines: string[], line: string) => [...lines.slice(-7), line], [] as string[]);
  const theme = contrast ? contrastTheme : defaultTheme;
  return (
    <main className="gallery" data-theme={contrast ? 'contrast' : 'default'}>
      <header className="gallery-header">
        <h1>交互组件图鉴</h1>
        <button type="button" aria-pressed={contrast} onClick={() => setContrast(!contrast)}>
          切换对比主题
        </button>
      </header>
      <p className="gallery-intro">
        每张卡都是真实控制器加内存宿主端口：输入会写回并保存，版本号随之抬高；本地动作真的到达宿主，记录在页面底部。
      </p>
      <nav aria-label="组件目录" className="gallery-directory">
        {COMPONENT_TYPES.map((type) => (
          <a key={type} href={'#' + type}>
            {type}
          </a>
        ))}
      </nav>
      <SurfaceView controller={summary} mode="inline" theme={theme} />
      {SECTIONS.map((section) => (
        <section key={section.type} id={section.type} aria-labelledby={`title-${section.type}`} className="gallery-section" data-renderer={section.type}>
          <h2 id={`title-${section.type}`}>{section.type}</h2>
          <p className="gallery-section__summary">{section.summary}</p>
          <div className="gallery-demos">
            {section.demos.map((item) => (
              <figure key={item.state} className="gallery-demo" id={`${section.type}-${item.state}`} data-state={item.state}>
                <figcaption>{item.label}</figcaption>
                {item.render(push, `${section.type}-${item.state}`, theme)}
              </figure>
            ))}
          </div>
        </section>
      ))}
      <section aria-labelledby="gallery-log-title" className="gallery-section">
        <h2 id="gallery-log-title">宿主记录</h2>
        <ol className="gallery-log" aria-label="宿主收到的事件" data-testid="gallery-log">
          {entries.map((line, index) => (
            <li key={`${index}:${line}`}>{line}</li>
          ))}
        </ol>
      </section>
    </main>
  );
}

const root = document.getElementById('root');
if (root === null) throw new Error('找不到图鉴挂载点');
createRoot(root).render(<Gallery />);
