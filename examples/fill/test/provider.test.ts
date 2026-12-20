import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SurfaceController } from '@iui/core';
import { COMPONENT_TYPES, validateSnapshot, type Component, type SurfaceSnapshot } from '@iui/protocol';
import { FLOW_NODES, flowActionCopy, flowCardCopy, flowPopupSub, qaScriptOf, stageClassName, verdictCardState } from '../data/approval.js';
import { COPY } from '../data/copy.js';
import { getTemplate, TEMPLATE_KEYS, type TemplateKey } from '../data/templates.js';
import {
  BLOCKED_SUBMIT_REASON, DEMO_PRESENTATION, PRODUCTION_PRESENTATION, type Presentation,
} from '../presentation.js';
import { FillDemo, TIMING, type Message } from '../provider.js';
import { ID, fieldPath } from '../views.js';

const FIRST_QUESTION = '帮我填一张审批单';
/** 仓库内夹具的首个字段：申请人。 */
const APPLICANT = fieldPath('basic.01.01');
const APPLICANT_VALUE = '演*员';
const RECEIPT_TIME_FORMAT = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' } as const;

type CardMessage = Extract<Message, { kind: 'card' }>;

const isCard = (message: Message): message is CardMessage => message.kind === 'card';

function mount(presentation: Presentation = DEMO_PRESENTATION) {
  const demo = new FillDemo({ presentation });
  const controllers = new Map<string, SurfaceController>();
  /** 宿主建控制器的方式：以当前快照为基线，20ms 合并窗口。 */
  const attach = (surfaceId: string): SurfaceController => {
    const existing = controllers.get(surfaceId);
    if (existing !== undefined) return existing;
    const snapshot = demo.snapshotOf(surfaceId);
    const controller = new SurfaceController(demo.host, snapshot, { initialData: snapshot.data, debounceMs: 20 });
    demo.attach(surfaceId, controller);
    controllers.set(surfaceId, controller);
    return controller;
  };
  return { demo, attach };
}

function cards(demo: FillDemo): CardMessage[] {
  return demo.getState().messages.filter(isCard);
}

function lastCard(demo: FillDemo): CardMessage {
  const message = cards(demo).at(-1);
  if (message === undefined) throw new Error('还没有卡片消息');
  return message;
}

/** 消息骨架：角色、种类与文字，便于逐条比对顺序。 */
function outline(demo: FillDemo): string[] {
  return demo.getState().messages.map((message) => {
    switch (message.kind) {
      case 'welcome': return 'ai:welcome';
      case 'text': return `me:${message.text}`;
      case 'card': return `ai:card(${message.wide ? 'wide' : 'auto'})`;
      case 'rich': return `ai:rich(${plain(message.segments)})`;
      default: return `ai:block(${message.block.kind})`;
    }
  });
}

type HostSegment = Extract<Message, { kind: 'rich' }>['segments'][number];

function plain(segments: readonly HostSegment[]): string {
  return segments.map((segment) => {
    if (typeof segment === 'string') return segment;
    if ('strong' in segment) return segment.strong;
    if ('code' in segment) return segment.code;
    return 'loading' in segment ? '' : '<br>';
  }).join('');
}

/** 手选路径走到草稿卡：首问 → R-A → 选类型 → R-B → 模拟上传 → 解析。 */
function toDraft(demo: FillDemo, key: TemplateKey = 'basic') {
  demo.setSkillMounted(true);
  demo.send(FIRST_QUESTION);
  const pick = lastCard(demo);
  demo.intent(pick.surfaceId, `pick-${key}`);
  const upload = lastCard(demo);
  demo.intent(upload.surfaceId, 'upload-case');
  vi.advanceTimersByTime(TIMING.parse);
  return { pick, upload, draft: lastCard(demo) };
}

/** 等合并窗口过去并让保存与回源的微任务结清。 */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(60);
}

function componentsOf(snapshot: SurfaceSnapshot): Component[] {
  const view = snapshot.view;
  if (!('components' in view)) throw new Error('不是内联视图');
  return view.components ?? [];
}

function componentOf(snapshot: SurfaceSnapshot, id: string): Component {
  const component = componentsOf(snapshot).find((item) => item.id === id);
  if (component === undefined) throw new Error(`视图里没有组件 ${id}`);
  return component;
}

type RichSegment = string | { text: string };

/** 组件上的分段文字：只接受字符串或带 text 的分段。 */
function richSegments(component: Component): RichSegment[] {
  const segments = component.segments;
  if (!Array.isArray(segments)) throw new Error(`组件 ${component.id} 没有分段`);
  return segments.map((segment): RichSegment => {
    if (typeof segment === 'string') return segment;
    if (typeof segment === 'object' && segment !== null && 'text' in segment && typeof segment.text === 'string') return { text: segment.text };
    throw new Error(`组件 ${component.id} 的分段不是富文本`);
  });
}

/** 组件显示的文字：富文本分段或按钮文字。 */
function textOf(component: Component): string {
  const label = component.label;
  return typeof label === 'string' ? label : richSegments(component).map((segment) => (typeof segment === 'string' ? segment : segment.text)).join('');
}

/** 表单组件的展示属性：徽标文字与逐字段状态，按形状逐项收窄。 */
function formOf(snapshot: SurfaceSnapshot): { badge: string; fields: { path: string; group: string; status: string; edited: boolean }[] } {
  const form = componentOf(snapshot, ID.rcForm);
  const badge = form.badge;
  const meta = form.fieldMeta;
  if (typeof badge !== 'string' || meta === undefined) throw new Error('表单缺少徽标或字段元数据');
  return {
    badge,
    fields: meta.map((item) => {
      const status = 'status' in item ? item.status : undefined;
      const edited = 'edited' in item ? item.edited : undefined;
      if (typeof status !== 'string' || typeof edited !== 'boolean' || typeof item.group !== 'string') throw new Error(`字段 ${item.path} 的展示状态不合法`);
      return { path: item.path, group: item.group, status, edited };
    }),
  };
}

const fieldOf = (snapshot: SurfaceSnapshot, path: string) => formOf(snapshot).fields.find((field) => field.path === path);

/** 问题列表组件的条目文字。 */
function issueMessages(snapshot: SurfaceSnapshot, id: string): string[] {
  const items = componentOf(snapshot, id).items;
  if (!Array.isArray(items)) throw new Error(`组件 ${id} 没有 items`);
  return items.map((item) => {
    if (typeof item !== 'object' || item === null || !('message' in item) || typeof item.message !== 'string') throw new Error(`组件 ${id} 的条目不合法`);
    return item.message;
  });
}

function childTexts(snapshot: SurfaceSnapshot, id: string): string[] {
  return (componentOf(snapshot, id).children ?? []).map((child) => textOf(componentOf(snapshot, child)));
}

/** 七格摘要的值：每个格子是「标签 + 值」两个文本，取偶数下标之外的值。 */
function cellValues(snapshot: SurfaceSnapshot): string[] {
  const values: string[] = [];
  for (const cell of componentOf(snapshot, ID.rdCells).children ?? []) {
    const texts = childTexts(snapshot, cell);
    values.push(texts[1] ?? '');
  }
  return values;
}

const CAPS = {
  protocolMajors: ['1'],
  catalogVersions: ['base/1'],
  components: [...COMPONENT_TYPES],
  layouts: ['inline', 'fullscreen'] as ('inline' | 'fullscreen')[],
  actions: TEMPLATE_KEYS.flatMap((key) => [`pick-${key}`]).concat([
    'auto-detect', 'upload-case', 'open-fullscreen', 'submit', 'reset-all', 'close', 'recheck',
    'leader', 'risk', 'progress', 'query-flow', 'open-flow', 'resubmit',
  ]),
};

const receiptTime = (): string => new Date().toLocaleString('zh-CN', RECEIPT_TIME_FORMAT);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('填单演示提供方：两条路径与九类', () => {
  it('手选路径的消息顺序、卡片宽度与时序和原型第 5 节一致', () => {
    const { demo } = mount();
    expect(outline(demo)).toEqual(['ai:welcome']);
    demo.setSkillMounted(true);
    demo.send(FIRST_QUESTION);
    expect(outline(demo)).toEqual(['ai:welcome', `me:${FIRST_QUESTION}`, 'ai:card(auto)']);
    expect(demo.getState().title).toBe(FIRST_QUESTION);

    const pick = lastCard(demo);
    demo.intent(pick.surfaceId, 'pick-basic');
    expect(outline(demo).slice(-2)).toEqual(['me:选择单据类型：📋 新增基础套餐', 'ai:card(auto)']);
    // E1 / D4：选中上下文在提供方状态里，类型卡本身没有任何选中数据。
    expect(demo.selectedType).toBe('basic');
    expect(demo.snapshotOf(pick.surfaceId).data).toEqual({});

    demo.intent(lastCard(demo).surfaceId, 'upload-case');
    const uploadBubble = outline(demo).at(-2)!;
    expect(uploadBubble).toMatch(/^me:📤 已上传案例文档包：/);
    expect(outline(demo).at(-1)).toBe('ai:rich( 正在解析 5 份案例附件并提取字段…)');
    vi.advanceTimersByTime(TIMING.parse - 1);
    expect(outline(demo).at(-1)).toBe('ai:rich( 正在解析 5 份案例附件并提取字段…)');
    vi.advanceTimersByTime(1);
    expect(outline(demo).at(-1)).toBe('ai:card(wide)');
    expect(lastCard(demo).surfaceId).not.toBe(pick.surfaceId);

    // 草稿出现后 step=1：再提问不再弹类型卡。
    demo.send('再来一张');
    expect(outline(demo).at(-2)).toBe('me:再来一张');
    expect(outline(demo).at(-1)).toBe('ai:rich( 正在分析…)');
  });

  it('空字段的草稿数据保留原型可见占位符', () => {
    const { demo } = mount();
    const { draft } = toDraft(demo);
    const data = demo.snapshotOf(draft.surfaceId).data;
    expect(data).toMatchObject({ fields: { basic_04_05: '—' } });
  });
  it('重复选择另一类型会新增一张 R-B，已出现的卡片原样保留', () => {
    const { demo } = mount();
    demo.setSkillMounted(true);
    demo.send(FIRST_QUESTION);
    const pick = lastCard(demo);
    demo.intent(pick.surfaceId, 'pick-basic');
    const first = lastCard(demo);
    const before = demo.snapshotOf(first.surfaceId);
    demo.intent(pick.surfaceId, 'pick-addon');
    expect(cards(demo).filter((card) => !card.wide).map((card) => card.surfaceId)).toEqual([pick.surfaceId, first.surfaceId, lastCard(demo).surfaceId]);
    expect(demo.snapshotOf(first.surfaceId)).toEqual(before);
    expect(outline(demo).slice(-2)).toEqual(['me:选择单据类型：➕ 新增叠加包', 'ai:card(auto)']);
  });

  it('自动识别按 DOC_TPL 键序取首个命中词，缺省 basic', () => {
    const { demo } = mount();
    const questions: [TemplateKey, string][] = [
      ['basic', '帮我新增基础套餐'], ['addon', '这个叠加包怎么填'], ['rights', '权益产品申请'],
      ['combo', '已审批资费产品组合'], ['fin', '金融合约活动'], ['fee', '资费非金融活动'],
      ['giftbiz', '赠业务活动'], ['discount', '折扣活动'], ['modify', '信息变更'],
    ];
    for (const [key, question] of questions) expect(demo.detect(question), question).toBe(key);
    expect(demo.detect('基础套餐加叠加包')).toBe('basic');
    expect(demo.detect('随便问问')).toBe('basic');
  });

  it('自动识别路径没有 R-B，消息顺序与原型第 5 节一致', () => {
    const { demo } = mount();
    demo.setSkillMounted(true);
    demo.send('新增叠加包');
    demo.intent(lastCard(demo).surfaceId, 'auto-detect');
    expect(outline(demo).slice(-2)).toEqual(['me:📤 上传文档：新增叠加包-申请单', 'ai:rich( AI 正在识别文档类型…)']);
    vi.advanceTimersByTime(TIMING.recognize);
    expect(outline(demo).at(-1)).toBe('ai:rich(🤖 已识别为 ➕ 新增叠加包（置信度 96%），自动匹配对应字段模板与预检规则。)');
    vi.advanceTimersByTime(TIMING.recognizeToParse);
    expect(outline(demo).at(-2)).toMatch(/^me:📤 已上传案例文档包：/);
    expect(outline(demo).at(-1)).toBe('ai:rich( 正在解析 3 份案例附件并提取字段…)');
    vi.advanceTimersByTime(TIMING.parse);
    const draft = lastCard(demo);
    expect(draft.wide).toBe(true);
    expect(formOf(demo.snapshotOf(draft.surfaceId)).fields).toHaveLength(68);
    expect(cards(demo).filter((card) => !card.wide)).toHaveLength(1);
  });

  it('九类模板合计 79 组 531 项，所有卡片快照都通过协议校验', () => {
    let groups = 0;
    let fields = 0;
    let validated = 0;
    for (const key of TEMPLATE_KEYS) {
      // 每类各走一份新会话。
      const { demo } = mount();
      const { pick, draft } = toDraft(demo, key);
      const upload = cards(demo)[1]!;
      for (const card of [pick, upload, draft]) {
        validated += 1;
        const result = validateSnapshot(demo.snapshotOf(card.surfaceId), CAPS);
        expect(result.ok, `${key} ${card.surfaceId}${result.ok ? '' : ` ${result.error.message}`}`).toBe(true);
      }
      const form = formOf(demo.snapshotOf(draft.surfaceId));
      groups += new Set(form.fields.map((field) => field.group)).size;
      fields += form.fields.length;
      expect(new Set(form.fields.map((field) => field.path)).size).toBe(form.fields.length);

      demo.intent(draft.surfaceId, 'submit');
      vi.advanceTimersByTime(TIMING.submit);
      const receipt = lastCard(demo);
      const receiptResult = validateSnapshot(demo.snapshotOf(receipt.surfaceId), CAPS);
      expect(receiptResult.ok, `${key} R-D${receiptResult.ok ? '' : ` ${receiptResult.error.message}`}`).toBe(true);
      expect(receipt.wide).toBe(true);
      validated += 1;
    }
    expect(groups).toBe(79);
    expect(fields).toBe(531);
    // 九类 × R-A、R-B、R-C、R-D。
    expect(validated).toBe(36);
  });
});

describe('演示策略与生产策略可区分（E1–E8）', () => {
  it('E2 / D2：全部还原后演示内嵌计数归零、全屏胶囊保留旧值；生产两处归零', async () => {
    for (const presentation of [DEMO_PRESENTATION, PRODUCTION_PRESENTATION]) {
      const { demo, attach } = mount(presentation);
      const { draft } = toDraft(demo);
      const controller = attach(draft.surfaceId);
      expect(controller.edit(APPLICANT, '王*二')).toMatchObject({ ok: true, changed: true });
      await settle();
      expect(fieldOf(demo.snapshotOf(draft.surfaceId), APPLICANT)).toMatchObject({ status: 'ok', edited: true });
      expect(formOf(demo.snapshotOf(draft.surfaceId)).badge).toBe('已人工修改 1 项');
      expect(textOf(componentOf(demo.snapshotOf(draft.surfaceId), ID.fsPillEdit))).toBe('已人工修改 1 项');

      demo.intent(draft.surfaceId, 'reset-all');
      // 生产策略先要求确认；演示直接发生。
      if (presentation.id === 'production') await demo.confirmResetAll(draft.surfaceId);
      await settle();
      expect(controller.data.fields).toMatchObject({ basic_01_01: APPLICANT_VALUE });
      expect(fieldOf(demo.snapshotOf(draft.surfaceId), APPLICANT)).toMatchObject({ edited: false });
      expect(formOf(demo.snapshotOf(draft.surfaceId)).badge).toBe('已人工修改 0 项');
      expect(textOf(componentOf(demo.snapshotOf(draft.surfaceId), ID.fsPillEdit))).toBe(presentation.id === 'demo' ? '已人工修改 1 项' : '已人工修改 0 项');
    }
  });

  it('E3 / D3：未改值失焦时演示只把字段显示成已改，计数与保存都不变；生产完全不标', async () => {
    for (const presentation of [DEMO_PRESENTATION, PRODUCTION_PRESENTATION]) {
      const { demo, attach } = mount(presentation);
      const { draft } = toDraft(demo);
      const controller = attach(draft.surfaceId);
      expect(controller.edit(APPLICANT, APPLICANT_VALUE)).toMatchObject({ ok: true, changed: false });
      await settle();
      expect(demo.host.writes.saves).toBe(0);
      // 宿主的控制器子类在未改值的失焦后转告提供方。
      demo.noteUnchangedBlur(draft.surfaceId, APPLICANT);
      expect(fieldOf(demo.snapshotOf(draft.surfaceId), APPLICANT)).toMatchObject({ status: 'ok', edited: presentation.id === 'demo' });
      expect(formOf(demo.snapshotOf(draft.surfaceId)).badge).toBe('已人工修改 0 项');
      expect(demo.host.writes.saves).toBe(0);
    }
  });

  it('未改值失焦的显示标记只进内嵌表单，全屏表单按数据重建', () => {
    const { demo } = mount();
    const { draft } = toDraft(demo);
    demo.noteUnchangedBlur(draft.surfaceId, APPLICANT);
    const snapshot = demo.snapshotOf(draft.surfaceId);
    const fullscreenForm = componentOf(snapshot, ID.fsForm);
    const fullscreenMeta = fullscreenForm.fieldMeta;
    if (!Array.isArray(fullscreenMeta)) throw new Error('全屏表单缺少字段元数据');
    expect(fieldOf(snapshot, APPLICANT)).toMatchObject({ status: 'ok', edited: true });
    expect(fullscreenMeta.find((item) => item.path === APPLICANT)).toMatchObject({ status: 'ok', edited: false });
    expect(formOf(snapshot).badge).toBe('已人工修改 0 项');
  });


  it('E4 / D7：修改后演示保留初始分数并在重检时前置一行；生产让旧预检立即过期', async () => {
    const initialLine = COPY.preflight.line('err', getTemplate('basic').checks[0]!.text);
    for (const presentation of [DEMO_PRESENTATION, PRODUCTION_PRESENTATION]) {
      const { demo, attach } = mount(presentation);
      const { draft } = toDraft(demo);
      const controller = attach(draft.surfaceId);
      expect(controller.validationFresh).toBe(true);
      controller.edit(APPLICANT, '王*二');
      await settle();
      expect(controller.validationFresh).toBe(presentation.id === 'demo');
      demo.intent(draft.surfaceId, 'recheck');
      const snapshot = demo.snapshotOf(draft.surfaceId);
      expect(issueMessages(snapshot, ID.rcChecks)).toHaveLength(6);
      expect(textOf(componentOf(snapshot, ID.rcConclusion))).toContain(`${getTemplate('basic').score} 分`);
      expect(issueMessages(snapshot, ID.fsChecks)[0]).toBe(presentation.id === 'demo' ? '✓ 已按当前 1 项人工修正字段重新预检（演示）' : initialLine);
      expect(demo.getState().toast?.text).toBe('已按人工修正重新预检');
    }
  });

  it('E5 / D1：有阻断项时演示照样出回执且真实写入为 0；生产拒绝提交并展示校验问题', () => {
    const demoRun = mount(DEMO_PRESENTATION);
    const demoDraft = toDraft(demoRun.demo).draft;
    expect(demoRun.demo.snapshotOf(demoDraft.surfaceId).validation?.issues.some((issue) => issue.severity === 'error')).toBe(true);
    demoRun.demo.intent(demoDraft.surfaceId, 'submit');
    vi.advanceTimersByTime(TIMING.submit);
    expect(outline(demoRun.demo).slice(-3)).toEqual(['ai:card(wide)', 'me:确认提交 新增基础套餐', 'ai:card(wide)']);
    expect(textOf(componentOf(demoRun.demo.snapshotOf(lastCard(demoRun.demo).surfaceId), ID.rdBadge))).toBe('已提交');
    expect(demoRun.demo.host.writes.business).toBe(0);

    const prodRun = mount(PRODUCTION_PRESENTATION);
    const prodDraft = toDraft(prodRun.demo).draft;
    prodRun.demo.intent(prodDraft.surfaceId, 'submit');
    vi.advanceTimersByTime(TIMING.submit);
    const blockers = prodRun.demo.snapshotOf(prodDraft.surfaceId).validation?.issues.filter((issue) => issue.severity === 'error').length;
    expect(blockers).toBeGreaterThan(0);
    expect(outline(prodRun.demo).at(-1)).toBe(`ai:rich(提交被拒绝 存在 ${blockers} 项阻断项，补齐后才能提交)`);
    expect(prodRun.demo.getState().toast?.text).toBe(BLOCKED_SUBMIT_REASON);
    expect(cards(prodRun.demo).some((card) => card.wide && card.surfaceId !== prodDraft.surfaceId)).toBe(false);
    expect(prodRun.demo.host.writes.business).toBe(0);
  });

  it('E6 / D6：全部还原在演示里直接发生；生产先列出影响条数、确认后才还原', async () => {
    const demoRun = mount(DEMO_PRESENTATION);
    const demoDraft = toDraft(demoRun.demo).draft;
    demoRun.attach(demoDraft.surfaceId);
    demoRun.demo.intent(demoDraft.surfaceId, 'reset-all');
    await settle();
    expect(demoRun.demo.getState().confirmResetAll).toBeNull();
    expect(demoRun.demo.getState().toast?.text).toBe('已还原全部 AI 原始值');

    const prodRun = mount(PRODUCTION_PRESENTATION);
    const prodDraft = toDraft(prodRun.demo).draft;
    const controller = prodRun.attach(prodDraft.surfaceId);
    controller.edit(APPLICANT, '王*二');
    await settle();
    const before = prodRun.demo.snapshotOf(prodDraft.surfaceId);
    prodRun.demo.intent(prodDraft.surfaceId, 'reset-all');
    expect(prodRun.demo.getState().confirmResetAll).toEqual({ surfaceId: prodDraft.surfaceId, count: 1, summary: '将还原 1 项人工修改，是否继续？' });
    expect(prodRun.demo.snapshotOf(prodDraft.surfaceId)).toEqual(before);
    await prodRun.demo.confirmResetAll(prodDraft.surfaceId);
    await settle();
    expect(controller.data.fields).toMatchObject({ basic_01_01: APPLICANT_VALUE });
    expect(prodRun.demo.getState().confirmResetAll).toBeNull();
  });

  it('E8：视图里没有原型没有 DOM 的编辑条', () => {
    const { demo } = mount();
    const { draft } = toDraft(demo);
    expect(componentsOf(demo.snapshotOf(draft.surfaceId)).some((component) => /edit-bar/.test(component.id))).toBe(false);
  });
});

describe('S11 回执的审批路径', () => {
  /** 提交后返回原回执的 surfaceId；默认基础套餐。 */
  function toReceipt(demo: FillDemo, key: TemplateKey = 'basic'): string {
    const { draft } = toDraft(demo, key);
    demo.intent(draft.surfaceId, 'submit');
    vi.advanceTimersByTime(TIMING.submit);
    return lastCard(demo).surfaceId;
  }

  /** 对话里第 index 张问答卡的消息块及其展示状态；卡片被移除时直接报错。 */
  function verdictCard(demo: FillDemo, index = 0) {
    const blocks = demo.getState().messages.flatMap((message) => (message.kind === 'block' && message.block.kind === 'qstep' ? [message.block] : []));
    const block = blocks[index];
    const script = block === undefined ? undefined : qaScriptOf(block.nodeId);
    if (block === undefined || script === undefined) throw new Error(`对话里没有第 ${index + 1} 张问答卡`);
    return { block, card: verdictCardState(script, block.live ? demo.getState().qa : null) };
  }

  /** 原型确认后的卡片：resetQA 清空草稿后回到脚本默认结论与默认意见，提示与「确认 →」照旧留在卡里。 */
  const SETTLED_A1 = {
    options: [
      { label: '同意', rejected: false, selected: true },
      { label: '退回修改', rejected: true, selected: false },
    ],
    opinion: '同意申报，按流程推进',
    tip: '结论与意见在同一卡片一次提交，无需分步',
    commit: '确认 →',
  };

  it('通过分支：原回执变为审批通过并流向客服风险审批，关联入口都是只读导航', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    const revision = demo.snapshotOf(receipt).revision;

    demo.intent(receipt, 'leader');
    expect(outline(demo).slice(-3)).toEqual(['me:处理「部门领导审批」环节', 'ai:block(intro)', 'ai:block(qstep)']);
    // 没点过选项时 option 是空串：卡片高亮的默认结论不算选过（原型 qaVerdict 的判定）。
    expect(demo.getState().qa).toEqual({ nodeId: 'A1', option: '', opinion: '同意申报，按流程推进' });
    demo.chooseOption('同意');
    demo.setOpinion('同意申报，按流程推进');
    demo.confirmVerdict();
    // 原型 qaCommit 先压用户气泡「所选结论｜意见」，再是等待、完成与流转卡。
    expect(outline(demo).slice(-4)).toEqual(['me:同意｜同意申报，按流程推进', 'ai:block(waiting)', 'ai:block(answered)', 'ai:block(flow-action)']);

    const snapshot = demo.snapshotOf(receipt);
    expect(snapshot.revision).toBe(revision + 1);
    expect(textOf(componentOf(snapshot, ID.rdBadge))).toBe('审批通过');
    expect(cellValues(snapshot)).toEqual([
      'GGX202-DEMO01', '新增基础套餐', '王*一（已脱敏）', '张*一（已脱敏）', '部门领导已通过 · 待客服风险审批', receiptTime(), '5 份',
    ]);
    // A1 完成、A2 进行中：(1 + 0.5) / 14。
    expect(textOf(componentOf(snapshot, ID.rdPct))).toBe(`整体进度 ${Math.round(((1 + 0.5) / FLOW_NODES.length) * 100)}%（部门领导已通过 · 待客服风险审批）`);
    expect(childTexts(snapshot, ID.rdApproveOps)).toEqual(['开始客服风险审批 →', '查看进度']);

    // 只读导航不改数据与版本。
    const before = demo.snapshotOf(receipt);
    demo.intent(receipt, 'risk');
    expect(outline(demo).at(-1)).toBe('ai:block(qstep)');
    demo.intent(receipt, 'progress');
    expect(outline(demo).at(-1)).toMatch(/^ai:rich\( 正在查询工单 /);
    vi.advanceTimersByTime(TIMING.query);
    expect(outline(demo).at(-1)).toBe('ai:block(flow-card)');
    demo.intent(receipt, 'open-flow');
    expect(demo.getState().flowPopup).toBe(true);
    demo.closeFlowPopup();
    expect(demo.snapshotOf(receipt)).toEqual(before);
    expect(demo.host.writes.business).toBe(0);
  });

  it('驳回分支：原回执变为已驳回，重新提交后回到待部门领导审批', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'leader');
    demo.chooseOption('退回修改');
    demo.setOpinion('材料不齐，请补充');
    demo.confirmVerdict();
    expect(outline(demo).at(-1)).toBe('ai:block(flow-action)');
    // 驳回分支（原型 qaFinalReject）没有用户气泡；问答卡留在对话里，按原型回到默认结论与默认意见。
    expect(outline(demo).slice(-2)).toEqual(['ai:block(qstep)', 'ai:block(flow-action)']);
    expect(verdictCard(demo)).toEqual({ block: { kind: 'qstep', nodeId: 'A1', live: false }, card: SETTLED_A1 });
    const rejected = demo.snapshotOf(receipt);
    expect(textOf(componentOf(rejected, ID.rdBadge))).toBe('已驳回');
    expect(textOf(componentOf(rejected, ID.rdPct))).toBe('整体进度 0%（已驳回 · 待重新提交）');
    expect(childTexts(rejected, ID.rdApproveOps)).toEqual(['↺ 重新提交审批']);

    demo.intent(receipt, 'resubmit');
    expect(outline(demo).slice(-2)).toEqual(['me:重新提交审批单', 'ai:card(wide)']);
    const fresh = lastCard(demo).surfaceId;
    expect(fresh).not.toBe(receipt);
    const snapshot = demo.snapshotOf(fresh);
    expect(textOf(componentOf(snapshot, ID.rdBadge))).toBe('已提交');
    expect(textOf(componentOf(snapshot, ID.rdMeta))).toBe('📋 新增基础套餐 · 按 AI 原值提交 · 数据已脱敏');
    expect(textOf(componentOf(snapshot, ID.rdPct))).toContain('（已提交 · 待部门领导审批）');
  });

  it('通过分支确认后：问答卡留在对话里，默认结论带选中态、意见为脚本默认文字，提示与确认按钮照旧', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'leader');
    demo.chooseOption('同意');
    demo.setOpinion('材料齐全，同意申报');
    // 确认前卡片跟随草稿。
    expect(verdictCard(demo)).toEqual({ block: { kind: 'qstep', nodeId: 'A1', live: true }, card: { ...SETTLED_A1, opinion: '材料齐全，同意申报' } });

    demo.confirmVerdict();
    expect(verdictCard(demo)).toEqual({ block: { kind: 'qstep', nodeId: 'A1', live: false }, card: SETTLED_A1 });
    expect(demo.getState().qa).toBeNull();
    // 已确认的卡片不再推进流程。
    const count = demo.getState().messages.length;
    demo.confirmVerdict();
    expect(demo.getState().messages).toHaveLength(count);
  });

  it('驳回后重新提交并再次发起同一环节：已确认的旧卡保持原状，只有新卡跟随草稿', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'leader');
    demo.chooseOption('退回修改');
    demo.setOpinion('材料不齐，请补充');
    demo.confirmVerdict();
    demo.intent(receipt, 'resubmit');
    demo.intent(lastCard(demo).surfaceId, 'leader');
    expect(verdictCard(demo, 0)).toEqual({ block: { kind: 'qstep', nodeId: 'A1', live: false }, card: SETTLED_A1 });
    expect(verdictCard(demo, 1)).toEqual({ block: { kind: 'qstep', nodeId: 'A1', live: true }, card: SETTLED_A1 });

    demo.chooseOption('退回修改');
    expect(verdictCard(demo, 0).card).toEqual(SETTLED_A1);
    expect(verdictCard(demo, 1).card.options.map((option) => option.selected)).toEqual([false, true]);
  });

  it('通过分支的用户气泡是「所选结论｜意见原文」，意见去掉首尾空白', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'leader');
    demo.chooseOption('同意');
    demo.setOpinion('  材料齐全，同意申报  ');
    demo.confirmVerdict();
    expect(outline(demo).slice(-4)).toEqual(['me:同意｜材料齐全，同意申报', 'ai:block(waiting)', 'ai:block(answered)', 'ai:block(flow-action)']);
  });

  it('意见清空后确认：回落脚本默认意见照常提交，不提示「请填写处理意见」', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'leader');
    demo.chooseOption('同意');
    demo.setOpinion('   ');
    demo.confirmVerdict();
    expect(outline(demo).slice(-4)).toEqual(['me:同意｜同意申报，按流程推进', 'ai:block(waiting)', 'ai:block(answered)', 'ai:block(flow-action)']);
    expect(textOf(componentOf(demo.snapshotOf(receipt), ID.rdBadge))).toBe('审批通过');
  });

  it('没点选项直接确认：提示「请选择处理结论」，不追加消息也不推进流程', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    const before = demo.snapshotOf(receipt);
    demo.intent(receipt, 'leader');
    demo.setOpinion('材料齐全，同意申报');
    demo.confirmVerdict();
    expect(demo.getState().toast?.text).toBe('请选择处理结论');
    expect(outline(demo).at(-1)).toBe('ai:block(qstep)');
    expect(demo.snapshotOf(receipt)).toEqual(before);
    // 卡片高亮的是脚本默认结论，但不算选过。
    expect(verdictCard(demo)).toEqual({ block: { kind: 'qstep', nodeId: 'A1', live: true }, card: { ...SETTLED_A1, opinion: '材料齐全，同意申报' } });
  });

  /* ---------- 流程卡：流转卡、进度卡、全流程弹窗（原型 flowActionCardHTML / flowCardHTML / openFlowPop） ---------- */

  /** 对话里最后一张流转卡的消息块。 */
  function flowAction(demo: FillDemo) {
    const message = demo.getState().messages.filter((item) => item.kind === 'block' && item.block.kind === 'flow-action').at(-1);
    if (message === undefined || message.kind !== 'block' || message.block.kind !== 'flow-action') throw new Error('对话里没有流转卡');
    return message.block;
  }

  /** 部门领导审批确认后，原回执的流程数据。 */
  function toFlow(demo: FillDemo, option: '同意' | '退回修改' = '同意') {
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'leader');
    demo.chooseOption(option);
    demo.setOpinion('材料齐全');
    demo.confirmVerdict();
    const view = demo.flowView(receipt);
    if (view === undefined) throw new Error('回执没有流程数据');
    return view;
  }

  /** 流转卡底部固定的两个按钮。 */
  const FLOW_QUERIES = [{ label: '查看该单全流程进度 →', primary: true }, { label: '打开全流程弹窗', primary: false }];
  /** 进度卡里还没轮到的环节。 */
  const pending = (id: string, name: string, owner: string, parallel = false) => (
    { id, name, status: 'todo', dot: '', who: owner, time: '待处理', statusLabel: '待处理', parallel }
  );
  const stageHead = (key: string, icon: string, label: string) => ({ key, icon, label, status: 'todo', statusLabel: '待处理', highlighted: false });

  it('通过分支的流转卡：副标题带环节图标与名称，单据名称是环节加固定产品名，底部有进度与弹窗两个按钮', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    const submittedAt = cellValues(demo.snapshotOf(receipt))[5];
    vi.advanceTimersByTime(5 * 60_000);
    demo.intent(receipt, 'leader');
    demo.chooseOption('同意');
    demo.setOpinion('同意，材料齐全');
    demo.confirmVerdict();
    const view = demo.flowView(receipt);
    if (view === undefined) throw new Error('回执没有流程数据');
    const action = flowAction(demo);
    expect(flowActionCopy(view.flow, action, view.flowCase)).toEqual({
      icon: '✅', title: '部门领导审批已完成并流转', badge: '已流转',
      caseTitle: '关于广西融合基础套餐的示例申请',
      meta: '👔 部门领导审批 · 环节 A1 · 人工确认执行 · 数据已脱敏',
      cells: [
        ['单号', 'GGX202-DEMO01', true],
        ['单据名称', '部门领导审批 · 新增基础套餐（两档示例）', false],
        ['发起人', '王*一（已脱敏）', false],
        ['审批人', '张*一（已脱敏）', true],
        ['当前进度', '客服风险审批（处理中）', true],
        ['处理时间', receiptTime(), false],
        ['附件', '5 份', false],
      ],
      percent: 11, doneCount: 1, total: FLOW_NODES.length,
      approve: { text: '👉 下一步：客服风险审批（张*一）— AI 将引导你逐步完成审批', action: '开始客服风险审批 →', rejected: false, target: 'A2' },
      ops: FLOW_QUERIES,
      source: '📎 工单系统 · 全流程引擎｜结论为 AI 建议，需人工确认，操作已留痕',
    });
    // 处理时间是确认那一刻，不是回执的提交时间。
    expect(action.time).toBe(receiptTime());
    expect(action.time).not.toBe(submittedAt);
  });

  it('驳回分支的流转卡：副标题、单据名称与底部两个按钮与通过分支同一规则，审批提示块是驳回内容', () => {
    const { demo } = mount();
    const view = toFlow(demo, '退回修改');
    expect(flowActionCopy(view.flow, flowAction(demo), view.flowCase)).toEqual({
      icon: '⛔', title: '部门领导审批已驳回', badge: '已驳回',
      caseTitle: '关于广西融合基础套餐的示例申请',
      meta: '👔 部门领导审批 · 环节 A1 · 人工确认执行 · 数据已脱敏',
      cells: [
        ['单号', 'GGX202-DEMO01', true],
        ['单据名称', '部门领导审批 · 新增基础套餐（两档示例）', false],
        ['发起人', '王*一（已脱敏）', false],
        ['审批人', '张*一（已脱敏）', true],
        ['当前进度', '部门领导审批 · 待重新处理', true],
        ['处理时间', receiptTime(), false],
        ['附件', '5 份', false],
      ],
      percent: 0, doneCount: 0, total: FLOW_NODES.length,
      approve: { text: '✗ 部门领导审批 已驳回，可重新处理', action: '↺ 重新处理部门领导审批 →', rejected: true, target: 'A1' },
      ops: FLOW_QUERIES,
      source: '📎 工单系统 · 全流程引擎｜结论为 AI 建议，需人工确认，操作已留痕',
    });
  });

  it('风险审批通过的流转卡：下一环节不是审批时，提示与按钮改用「处理」措辞', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'leader');
    demo.chooseOption('同意');
    demo.setOpinion('同意');
    demo.confirmVerdict();
    demo.intent(receipt, 'risk');
    demo.chooseOption('通过（附关注项）');
    demo.setOpinion('同意，关注分摊比例');
    demo.confirmVerdict();
    const view = demo.flowView(receipt);
    if (view === undefined) throw new Error('回执没有流程数据');
    expect(flowActionCopy(view.flow, flowAction(demo), view.flowCase)).toMatchObject({
      icon: '✅', title: '客服风险审批已完成并流转', badge: '已流转',
      meta: '⚖️ 客服风险审批 · 环节 A2 · 人工确认执行 · 数据已脱敏',
      cells: expect.arrayContaining([
        ['单据名称', '客服风险审批 · 新增基础套餐（两档示例）', false],
        ['审批人', '张*一（已脱敏）', true],
        ['当前进度', '评估分配（处理中）', true],
      ]),
      percent: 18, doneCount: 2,
      approve: { text: '👉 下一步：评估分配（李*一）— AI 将引导你逐步完成处理', action: '开始处理评估分配 →', rejected: false, target: 'B0' },
      ops: FLOW_QUERIES,
    });
  });

  it('流程卡固定引用基础套餐的案例：提交别的单据类型，流转卡的单号、标题与单据名称不变', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo, 'modify');
    // 回执本身仍是这次提交的单据。
    expect(cellValues(demo.snapshotOf(receipt))[0]).toBe('GBJ202-DEMO07');
    expect(demo.flowView(receipt)?.flowCase).toEqual({
      id: 'GGX202-DEMO01', title: '关于广西融合基础套餐的示例申请', product: '新增基础套餐（两档示例）', prov: '广西', files: 5,
    });
  });

  it('进度卡（部门领导审批通过后）：标题行、六个阶段与逐环节状态，底部两个按钮', () => {
    const view = toFlow(mount().demo);
    expect(flowCardCopy(view.flow, view.flowCase, view.highlight)).toEqual({
      title: '全流程进度', badge: '客服风险审批 · 处理中',
      caseTitle: '关于广西融合基础套餐的示例申请', caseId: 'GGX202-DEMO01', product: '新增基础套餐（两档示例）', prov: '广西', applicant: '王*一',
      percent: 11, doneCount: 1, total: FLOW_NODES.length,
      stat: ['✓ 已完成 1', '● 进行中 1', '○ 待处理 12', '✗ 已驳回 0'],
      steps: [
        { key: 'A', status: 'doing', dot: '●', label: '1. 政策审批' },
        { key: 'B', status: 'todo', dot: '2', label: '2. 信息化配置' },
        { key: 'C', status: 'todo', dot: '3', label: '3. 备案公示' },
        { key: 'D', status: 'todo', dot: '4', label: '4. 验证' },
        { key: 'E', status: 'todo', dot: '5', label: '5. 商用赋权' },
        { key: 'F', status: 'todo', dot: '6', label: '6. 发起人确认' },
      ],
      stages: [
        { key: 'A', icon: '📜', label: '1. 政策审批', status: 'doing', statusLabel: '进行中', highlighted: false, nodes: [
          { id: 'A1', name: '部门领导审批', status: 'done', dot: '✓', who: '张*一', time: receiptTime(), statusLabel: '已完成', parallel: false },
          { id: 'A2', name: '客服风险审批', status: 'doing', dot: '●', who: '张*一', time: '进行中', statusLabel: '进行中', parallel: false },
        ] },
        { ...stageHead('B', '⚙️', '2. 信息化配置'), nodes: [
          pending('B0', '评估分配', '李*一'), pending('B1', '资费配置', '李*一'), pending('B2', '产品配置', '李*一'),
          pending('B3', '短信配置', '李*一', true), pending('B4', '商品配置', '李*一', true), pending('B5', '分摊配置', '李*一', true), pending('B6', '收管配置', '李*一', true),
          pending('B7', '信息化审核调度', '信息化发起人（王*一）'),
        ] },
        { ...stageHead('C', '📢', '3. 备案公示'), nodes: [pending('C1', '备案公示', '业务发起人（王*一）')] },
        { ...stageHead('D', '🔬', '4. 验证'), nodes: [pending('D1', '验证', '业务发起人（王*一）')] },
        { ...stageHead('E', '🔑', '5. 商用赋权'), nodes: [pending('E1', '商用赋权', '业务发起人（王*一）')] },
        { ...stageHead('F', '✅', '6. 发起人确认'), nodes: [pending('F1', '发起人确认', '业务发起人（王*一）')] },
      ],
      currentId: 'A2',
      ops: [{ label: '查看当前环节并处理 →', primary: true }, { label: '弹窗展示全流程', primary: false }],
      source: '📎 数据来源：工单系统 · 全流程引擎｜结论为 AI 建议，需人工确认',
    });
  });

  it('进度卡（驳回后）：徽标是不带「处理中」的原环节，阶段 A 显示「有驳回」', () => {
    const view = toFlow(mount().demo, '退回修改');
    const card = flowCardCopy(view.flow, view.flowCase, view.highlight);
    expect(card.badge).toBe('部门领导审批');
    expect(card.stat).toEqual(['✓ 已完成 0', '● 进行中 0', '○ 待处理 13', '✗ 已驳回 1']);
    expect(card.currentId).toBe('A1');
    expect(card.steps.map((step) => [step.dot, step.status])).toEqual([['✗', 'reject'], ['2', 'todo'], ['3', 'todo'], ['4', 'todo'], ['5', 'todo'], ['6', 'todo']]);
    expect(card.stages[0]).toMatchObject({
      status: 'reject', statusLabel: '有驳回',
      nodes: [{ id: 'A1', dot: '✗', time: '进行中', statusLabel: '已驳回' }, { id: 'A2', dot: '', time: '待处理', statusLabel: '待处理' }],
    });
  });

  it('全流程弹窗副标题：产品名 · 整体进度 · 当前环节', () => {
    const passed = toFlow(mount().demo);
    expect(flowPopupSub(passed.flow, passed.flowCase)).toBe('新增基础套餐（两档示例） · 整体进度 11% · 当前：客服风险审批');
    const rejected = toFlow(mount().demo, '退回修改');
    expect(flowPopupSub(rejected.flow, rejected.flowCase)).toBe('新增基础套餐（两档示例） · 整体进度 0% · 当前：部门领导审批');
  });

  it('流程卡上的入口：点阶段会高亮并发起该阶段首个环节，上一张进行中的问答卡先收尾', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'leader');
    demo.openFlowStage('A');
    expect(demo.getState().flowStage).toBe('A');
    expect(outline(demo).slice(-3)).toEqual(['me:处理「部门领导审批」环节', 'ai:block(intro)', 'ai:block(qstep)']);
    expect(verdictCard(demo, 0).block).toEqual({ kind: 'qstep', nodeId: 'A1', live: false });
    expect(verdictCard(demo, 1).block).toEqual({ kind: 'qstep', nodeId: 'A1', live: true });
    const view = demo.flowView(receipt);
    if (view === undefined) throw new Error('回执没有流程数据');
    expect(flowCardCopy(view.flow, view.flowCase, view.highlight).stages[0]?.highlighted).toBe(true);

    demo.startApproval('A2');
    expect(demo.getState().qa?.nodeId).toBe('A2');
    expect(outline(demo).at(-1)).toBe('ai:block(qstep)');
  });

  it('阶段高亮：类名带 hl，样式表里有对应的高亮规则', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.openFlowStage('A');
    const view = demo.flowView(receipt);
    if (view === undefined) throw new Error('回执没有流程数据');
    const stages = flowCardCopy(view.flow, view.flowCase, view.highlight).stages;
    const highlighted = stages.find((stage) => stage.highlighted);
    if (highlighted === undefined) throw new Error('没有高亮的阶段');
    // 实际渲染用的类名：高亮阶段带 hl，其余不带
    expect(stageClassName(highlighted)).toBe('qf-stage hl');
    expect(stageClassName(stages.find((stage) => !stage.highlighted)!)).toBe('qf-stage');
  });

  it('流转卡：当前环节还没完成时不误示「全流程已处理完毕」', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    const view = demo.flowView(receipt);
    if (view === undefined) throw new Error('回执没有流程数据');
    // 流程还停在部门领导审批（进行中）：A1 的流转卡不能说全流程已处理完毕
    const copy = flowActionCopy(view.flow, { nodeId: 'A1', operation: 'next', time: '02-20 10:00' }, view.flowCase);
    expect(copy.approve.text).not.toContain('全流程已处理完毕');
    expect(copy.approve.text).toContain('下一步');
  });

  it('进度查询：加载提示原位换成进度卡，期间发起的审批不被删掉', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo);
    demo.intent(receipt, 'progress');
    expect(outline(demo).at(-1)).toMatch(/^ai:rich\( 正在查询工单 /);
    const loadingIndex = outline(demo).length - 1;
    // 查询期间用户点了「开始客服风险审批」
    demo.intent(receipt, 'risk');
    vi.advanceTimersByTime(TIMING.query);
    const after = outline(demo);
    // 加载提示原位换成进度卡，问答卡留在原处
    expect(after[loadingIndex]).toBe('ai:block(flow-card)');
    expect(after.slice(loadingIndex + 1)).toEqual(['me:处理「客服风险审批」环节', 'ai:block(intro)', 'ai:block(qstep)']);
  });

  it('进度查询的单号与流程卡一致：非基础类型也用固定流程案例的单号', () => {
    const { demo } = mount();
    const receipt = toReceipt(demo, 'modify');
    expect(cellValues(demo.snapshotOf(receipt))[0]).toBe('GBJ202-DEMO07');
    demo.intent(receipt, 'progress');
    const loading = demo.getState().messages.at(-1);
    if (loading === undefined || loading.kind !== 'rich') throw new Error('没有加载提示');
    expect(plain(loading.segments)).toContain('GGX202-DEMO01');
    expect(plain(loading.segments)).not.toContain('GBJ202-DEMO07');
    vi.advanceTimersByTime(TIMING.query);
    const view = demo.flowView(receipt);
    expect(view?.flowCase.id).toBe('GGX202-DEMO01');
    expect(flowCardCopy(view!.flow, view!.flowCase, view!.highlight).caseId).toBe('GGX202-DEMO01');
  });
});
