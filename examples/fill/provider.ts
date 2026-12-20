/**
 * 智能填单技能的隔离演示提供方。
 *
 * 只用 @iui/protocol 与 @iui/core 的公开类型：对话推进、卡片快照、内存宿主端口都在这里；
 * 不接生产业务工具、不执行原型脚本、不产生真实写入。真实业务写入次数由 writes.business 计数，演示里恒为 0。
 */
import type {
  Confirmation, DispatchIntent, FileRef, HostEvent, HostPort, Issue, Mutation, Receipt, SurfaceSnapshot, ValidationState,
} from '@iui/protocol';
import type { SurfaceController } from '@iui/core';
import {
  FLOW_NODES, QA_COPY, actOnNode, flowPercent, initialFlowState, qaScriptOf, type FlowStage, type FlowState,
} from './data/approval.js';
import { getCase, type CaseBundle, type FlowCase, getFlowCase } from './data/bundles.js';
import { applyCase, listExtras, type CaseInfo, type ReferenceCases } from './data/cases.js';
import type { CheckLine } from './data/checks.js';
import { COPY, type CopySegment, type ReceiptState } from './data/copy.js';
import { getTemplate, TEMPLATE_KEYS, type ReferenceTemplates, type Row, type Template, type TemplateKey } from './data/templates.js';
import { DEMO_PRESENTATION, type DraftSummary, type EditCause, type Presentation } from './presentation.js';
import {
  ACTION, CARD_TITLE, caseUploadView, draftView, fieldKey, fieldPath, issueItems, receiptView, typePickView,
  type Segment,
} from './views.js';

/** 外部像素对照入口注入的原型数据：DOC_TPL、CASE_BUNDLE 与 CASES 的同形结构，只在内存里经过。 */
export interface ReferenceInput {
  readonly templates: ReferenceTemplates;
  readonly bundles: Readonly<Partial<Record<TemplateKey, CaseBundle>>>;
  readonly cases: ReferenceCases;
}

/** 对照入口通过页面初始化脚本挂上的全局变量名。 */
export const REFERENCE_GLOBAL = '__IUI_FILL_REFERENCE__';

function isReferenceInput(value: unknown): value is ReferenceInput {
  return typeof value === 'object' && value !== null && 'templates' in value && 'bundles' in value && 'cases' in value;
}

/** 读取对照入口注入的原型数据；没有注入时返回 undefined，示例改用仓库内的脱敏演示夹具。 */
export function readReferenceInput(source: object = globalThis): ReferenceInput | undefined {
  const candidate = (source as Record<string, unknown>)[REFERENCE_GLOBAL];
  return isReferenceInput(candidate) ? candidate : undefined;
}

/** 定时器注入点：默认 setTimeout；单元测试换成假定时器。 */
export type Scheduler = (fn: () => void, ms: number) => () => void;

const defaultScheduler: Scheduler = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

/** 原型时序：解析、识别、提交、提示条、通用回答与进度查询的毫秒数。 */
export const TIMING = { parse: 1200, recognize: 600, recognizeToParse: 450, submit: 620, toast: 2200, answer: 650, query: 720 } as const;

export type HostSegment = string | { readonly strong: string } | { readonly code: string } | { readonly br: true } | { readonly loading: true };

/** 宿主自己渲染的审批与流程卡片；只用于把回执推进到已通过或已驳回，不参与区域像素对比。 */
export type Block =
  | { readonly kind: 'intro'; readonly nodeId: string; readonly intro: readonly Segment[] }
  /** live：是否还在跟随当前草稿；确认后消息留在对话里，按脚本默认结论与默认意见显示。 */
  | { readonly kind: 'qstep'; readonly nodeId: string; readonly live: boolean }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'answered'; readonly text: string }
  | { readonly kind: 'flow-action'; readonly nodeId: string; readonly operation: 'next' | 'reject'; readonly surfaceId: string; readonly time: string }
  | { readonly kind: 'flow-card'; readonly surfaceId: string };

export type Message =
  | { readonly id: string; readonly role: 'me'; readonly kind: 'text'; readonly text: string }
  | { readonly id: string; readonly role: 'ai'; readonly kind: 'welcome' }
  | { readonly id: string; readonly role: 'ai'; kind: 'rich'; readonly segments: readonly HostSegment[] }
  | { readonly id: string; readonly role: 'ai'; readonly kind: 'card'; readonly surfaceId: string; readonly wide: boolean }
  | { readonly id: string; readonly role: 'ai'; readonly kind: 'block'; readonly block: Block; readonly wide: boolean };

/** 生产策略下全量还原前的确认请求；界面确认后由宿主调用 confirmResetAll。 */
export interface ResetAllConfirmation {
  readonly surfaceId: string;
  readonly count: number;
  readonly summary: string;
}

export interface QaState {
  readonly nodeId: string;
  /** 选中的结论；空串表示还没点过选项，卡片高亮的脚本默认结论不算选过（原型 qaVerdict）。 */
  readonly option: string;
  readonly opinion: string;
}

export interface DemoState {
  readonly messages: readonly Message[];
  /** 每张卡的当前快照；宿主据此建控制器，之后的更新经控制器自己的保存与回源。 */
  readonly cards: ReadonlyMap<string, SurfaceSnapshot>;
  /** 处于全屏核对模式的草稿卡；没有则为 null。 */
  readonly fullscreen: string | null;
  readonly toast: { readonly text: string; readonly seq: number } | null;
  readonly skillMounted: boolean;
  readonly title: string;
  /** 每次对话需要滚到底部时加一，宿主据此模仿原型的 renderChatAll。 */
  readonly scrollTick: number;
  readonly flowPopup: boolean;
  readonly confirmResetAll: ResetAllConfirmation | null;
  /** 正在进行中的审批问答：选中的结论与处理意见。 */
  readonly qa: QaState | null;
  /** 进度卡上点选高亮的阶段（原型 QF_STAGE_HL）；没有则为 null。 */
  readonly flowStage: string | null;
}

/* ---------- 内存宿主端口 ---------- */

/**
 * 内存宿主：保存只改内存数据并抬高版本；派发一律记为业务写入，演示里从不会被调用。
 * 快照的更新规则由提供方通过 onSave 注入（重算徽标、状态等演示投影）。
 */
export class DemoHost implements HostPort {
  private readonly snapshots = new Map<string, SurfaceSnapshot>();
  private readonly listeners = new Set<(event: HostEvent) => void>();
  /** 写入账本：saves 是草稿保存次数，business 是真实业务写入次数（演示恒为 0）。 */
  readonly writes = { saves: 0, business: 0, dispatched: [] as DispatchIntent[] };
  onSave: ((surfaceId: string, mutation: Mutation) => SurfaceSnapshot) | null = null;

  current(surfaceId: string): SurfaceSnapshot {
    const snapshot = this.snapshots.get(surfaceId);
    if (snapshot === undefined) throw new Error(`卡片不存在：${surfaceId}`);
    return structuredClone(snapshot);
  }

  /** 登记或替换一张卡的当前快照，并向订阅者广播版本变化。 */
  publish(snapshot: SurfaceSnapshot): void {
    this.snapshots.set(snapshot.surfaceId, snapshot);
    const event: HostEvent = { type: 'ui_updated', surfaceId: snapshot.surfaceId, revision: snapshot.revision };
    for (const listener of [...this.listeners]) listener(event);
  }

  load(surfaceId: string): Promise<SurfaceSnapshot> {
    return Promise.resolve(this.current(surfaceId));
  }

  save(surfaceId: string, mutation: Mutation): Promise<SurfaceSnapshot> {
    this.writes.saves += 1;
    const next = this.onSave === null ? this.current(surfaceId) : this.onSave(surfaceId, mutation);
    this.snapshots.set(surfaceId, next);
    return Promise.resolve(structuredClone(next));
  }

  dispatch(_surfaceId: string, intent: DispatchIntent): Promise<Confirmation | Receipt> {
    this.writes.business += 1;
    this.writes.dispatched.push(intent);
    return Promise.reject(new Error('演示提供方不执行任何业务动作'));
  }

  getOperation(): Promise<Receipt> {
    return Promise.reject(new Error('演示提供方没有业务操作'));
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  pickFile(): Promise<FileRef[]> {
    // 演示不接真实文件：上传一律走页面上的模拟入口。
    return Promise.resolve([]);
  }

  openFile(): Promise<void> {
    return Promise.resolve();
  }
}

/* ---------- 记录 ---------- */

/** 一行字段及其所属分组；applyCase 之后的值即初始值。 */
interface DraftRow {
  readonly row: Row;
  readonly groupLabel: string;
}

interface DraftRecord {
  readonly surfaceId: string;
  readonly template: Template;
  readonly info: CaseInfo;
  readonly note: string;
  readonly rows: readonly DraftRow[];
  readonly groupLabels: readonly string[];
  readonly initial: Record<string, string | null>;
  readonly checks: readonly CheckLine[];
  /** 带人工修改标记的路径：原型 r[4]，决定计数与状态。 */
  readonly edited: Set<string>;
  /** 只改显示类的路径：原型失焦时无条件给字段加 edited、去掉 warn/err，但不改数据。 */
  readonly marks: Set<string>;
  /** 全屏头部胶囊的文字：原型 #fvEditCnt，只在编辑与单项还原时刷新。 */
  pill: string;
  /** 重新预检的前置行；全部还原后清空。 */
  head: CheckLine | null;
}

interface ReceiptRecord {
  readonly surfaceId: string;
  readonly template: Template;
  readonly info: CaseInfo;
  /** 提交时的人工修改数。 */
  readonly edits: number;
  readonly submittedAt: string;
}

/** 草稿卡的来源标识：预检结果只有与它和当前数据版本同时匹配才算有效。 */
const ORIGIN = { templateFingerprint: 'fill-demo-template@1', sourceVersion: 'fill-demo-case@1' } as const;
const RULE_VERSION = 'fill-demo-rules@1';
const WELCOME_TITLE = '新对话';

const HOST_COPY = {
  analyzing: [{ loading: true } as const, ' 正在分析…'],
  fallback: [
    '已收到你的问题。当前挂载能力：', { strong: '智能填单' }, '。', { br: true },
    '你可以：① 挂载「智能填单」并上传文档；② 问"帮我预检广西融合产品工单"；③ 问"给我审批摘要"。',
  ] as const,
} as const;

const nowReceiptTime = (date = new Date()): string =>
  date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** 与原型 detectDocType 同一规则：按 DOC_TPL 键序取首个命中词，缺省 basic。 */
export function detectType(text: string, templates: readonly { key: TemplateKey; detect: readonly string[] }[]): TemplateKey {
  for (const template of templates) {
    if (template.detect.some((word) => text.includes(word))) return template.key;
  }
  return 'basic';
}

/** 宿主收窄后的有效动作清单：视图申请的本地动作一律可执行。 */
function effective(view: SurfaceSnapshot['view']): SurfaceSnapshot['actions'] {
  if (view === undefined || !('actions' in view) || view.actions === undefined) return [];
  return view.actions.map((action) => ({ ...action, prepare: 'none' as const, executable: true, terminal: false }));
}

function summaryOf(record: DraftRecord): DraftSummary {
  return {
    blockers: record.checks.filter((line) => line.status === 'err').length,
    warnings: record.checks.filter((line) => line.status === 'warn').length,
    edits: record.edited.size,
  };
}

/** 文案模块的展示分段转成宿主气泡分段：加粗、等宽、加载动画原样保留。 */
function hostSegments(line: readonly CopySegment[]): HostSegment[] {
  return line.flatMap((segment): HostSegment[] => {
    if (typeof segment === 'string') return [segment];
    if (segment.kind === 'strong') return [{ strong: segment.text }];
    if (segment.kind === 'code') return [{ code: segment.text }];
    return [{ loading: true }];
  });
}

const severityOf = (status: CheckLine['status']): Issue['severity'] => (status === 'err' ? 'error' : status === 'warn' ? 'warning' : 'info');

/** 把进行中的问答卡标为已确认：消息留在对话里，只是不再跟随草稿（原型 resetQA 后按脚本默认结论与默认意见重绘）。 */
function settleVerdicts(messages: readonly Message[]): readonly Message[] {
  return messages.map((message: Message): Message => (
    message.kind === 'block' && message.block.kind === 'qstep' && message.block.live ? { ...message, block: { ...message.block, live: false } } : message
  ));
}

/* ---------- 提供方 ---------- */

export interface FillDemoOptions {
  readonly reference?: ReferenceInput | undefined;
  readonly presentation?: Presentation | undefined;
  readonly schedule?: Scheduler | undefined;
}

export class FillDemo {
  readonly host = new DemoHost();
  readonly presentation: Presentation;
  private readonly schedule: Scheduler;
  private readonly reference: ReferenceInput | undefined;
  private readonly controllers = new Map<string, SurfaceController>();
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts: ReceiptRecord[] = [];
  /** 流程卡固定引用的案例，与提交的单据类型无关。 */
  private readonly flowCase: FlowCase;
  private stateValue: DemoState;
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  // 原型 fillState：step 为 1 后不再弹类型卡；hint 是触发问题，供自动识别；docType 是已选类型的上下文。
  private step = 0;
  private docType: TemplateKey | null = null;
  private hint = '';
  private approval: { state: ReceiptState; time: string | null } = { state: 'submitted', time: null };
  private flow: FlowState = initialFlowState();

  constructor(options: FillDemoOptions = {}) {
    this.presentation = options.presentation ?? DEMO_PRESENTATION;
    this.schedule = options.schedule ?? defaultScheduler;
    this.reference = options.reference;
    this.flowCase = getFlowCase(this.reference === undefined ? undefined : { bundles: this.reference.bundles, cases: this.reference.cases });
    this.host.onSave = (surfaceId, mutation) => this.save(surfaceId, mutation);
    this.stateValue = {
      messages: [{ id: 'welcome', role: 'ai', kind: 'welcome' }],
      cards: new Map(),
      fullscreen: null,
      toast: null,
      skillMounted: false,
      title: WELCOME_TITLE,
      scrollTick: 0,
      flowPopup: false,
      confirmResetAll: null,
      qa: null,
      flowStage: null,
    };
  }

  /* ---------- 存储与登记 ---------- */

  getState = (): DemoState => this.stateValue;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private update(patch: Partial<DemoState>): void {
    this.stateValue = { ...this.stateValue, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private after(ms: number, fn: () => void): void {
    this.schedule(fn, ms);
  }

  /** 宿主为每张卡建好控制器后登记：全量还原与失焦标记要经它走公开接口。 */
  attach(surfaceId: string, controller: SurfaceController): void {
    this.controllers.set(surfaceId, controller);
  }

  snapshotOf(surfaceId: string): SurfaceSnapshot {
    return this.host.current(surfaceId);
  }

  /** 当前选中的单据类型：选择上下文存在提供方状态里，重绘后不凭 CSS 判断（D4）。 */
  get selectedType(): TemplateKey | null {
    return this.docType;
  }

  /** 流程卡的数据：流程状态、固定引用的案例与点选高亮的阶段；没有这张回执就没有流程可显示。 */
  flowView(surfaceId: string): { flow: FlowState; flowCase: FlowCase; highlight: string | null } | undefined {
    if (!this.receipts.some((item) => item.surfaceId === surfaceId)) return undefined;
    return { flow: this.flow, flowCase: this.flowCase, highlight: this.stateValue.flowStage };
  }

  private template(key: TemplateKey): Template {
    return getTemplate(key, this.reference?.templates);
  }

  private caseOf(key: TemplateKey): { bundle: CaseBundle; info: CaseInfo } {
    const reference = this.reference;
    return getCase(key, reference === undefined ? undefined : { bundles: reference.bundles, cases: reference.cases });
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}${this.seq}`;
  }

  /* ---------- 对话推进（镜像原型的消息顺序与时序） ---------- */

  /** 挂载或移除技能：由宿主的能力选择弹层调用。 */
  setSkillMounted(mounted: boolean): void {
    this.update({ skillMounted: mounted });
  }

  /** 用户发送一条消息；挂了技能且尚未进入填单时给出类型卡。 */
  send(question: string): void {
    const text = question.trim();
    if (text === '') return;
    if (this.stateValue.title === WELCOME_TITLE) {
      this.update({ title: text.length > 18 ? `${text.slice(0, 18)}…` : text });
    }
    this.push({ id: this.nextId('m'), role: 'me', kind: 'text', text });
    if (this.stateValue.skillMounted && this.step === 0) {
      this.hint = text;
      const types = TEMPLATE_KEYS.map((key) => this.template(key));
      const view = typePickView(types, (key) => this.caseOf(key as TemplateKey).info);
      this.presentCard(CARD_TITLE.ra, view, {}, false);
      return;
    }
    if (this.flowIntent(text)) {
      this.queryFlow();
      return;
    }
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'rich', segments: HOST_COPY.analyzing });
    this.after(TIMING.answer, () => {
      this.pop();
      this.push({ id: this.nextId('m'), role: 'ai', kind: 'rich', segments: HOST_COPY.fallback });
    });
  }

  /** 与原型 flowIntent 相同的进度查询意图判定。 */
  private flowIntent(question: string): boolean {
    if (/进度|到哪(了)?|流转到|办到哪|处理到哪|什么状态|状态如何|哪些环节|有哪些环节|环节在处理/.test(question)) return true;
    if (/GGX\d{8,}/.test(question)) return true;
    return /查看|查一下|查下|查询|帮我看/.test(question) && /产品|工单|审批单|资费|配置单|全流程/.test(question) && /环节|状态|流转/.test(question);
  }

  /** 手选单据类型：追加用户气泡与案例上传卡；选中上下文保存在提供方状态里，不凭 CSS。 */
  private pickType(key: TemplateKey): void {
    this.docType = key;
    const template = this.template(key);
    this.push({ id: this.nextId('m'), role: 'me', kind: 'text', text: COPY.host.pickType(template) });
    this.presentCard(CARD_TITLE.rb, caseUploadView(template, this.caseOf(key).info), {}, false);
  }

  /** 自动识别的类型：按模板键序取首个命中词，缺省 basic。 */
  detect(question: string): TemplateKey {
    return detectType(question, TEMPLATE_KEYS.map((key) => this.template(key)));
  }

  /** 自动识别：按触发问句识别类型，再进入解析；没有 R-B。 */
  private autoDetect(): void {
    const key = this.hint === '' ? 'basic' : this.detect(this.hint);
    this.docType = key;
    const template = this.template(key);
    this.push({ id: this.nextId('m'), role: 'me', kind: 'text', text: COPY.host.uploadSample(template.sample) });
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'rich', segments: hostSegments(COPY.host.recognizing) });
    this.after(TIMING.recognize, () => {
      this.pop();
      this.push({ id: this.nextId('m'), role: 'ai', kind: 'rich', segments: hostSegments(COPY.host.recognized(template)) });
      this.after(TIMING.recognizeToParse, () => this.fill(key));
    });
  }

  /** 以给定单据类型进入解析：加载文案由宿主消息承担，解析完成后给出草稿卡。 */
  private fill(key: TemplateKey): void {
    const { info } = this.caseOf(key);
    this.push({ id: this.nextId('m'), role: 'me', kind: 'text', text: COPY.host.uploadCase(info.title) });
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'rich', segments: hostSegments(COPY.host.parsing(info.files.length)) });
    this.after(TIMING.parse, () => {
      this.pop();
      this.presentDraft(key);
      this.step = 1;
    });
  }

  /** 卡片上本地动作的总入口：只产生本地状态与新卡。 */
  intent(surfaceId: string, actionId: string, _payload?: unknown): void {
    if (actionId.startsWith('pick-')) {
      const key = actionId.slice('pick-'.length);
      if ((TEMPLATE_KEYS as readonly string[]).includes(key)) this.pickType(key as TemplateKey);
      return;
    }
    const record = this.drafts.get(surfaceId);
    switch (actionId) {
      case ACTION.autoDetect: this.autoDetect(); return;
      case ACTION.uploadCase: this.fill(this.docType ?? 'basic'); return;
      case ACTION.openFullscreen: this.openFullscreen(surfaceId); return;
      case ACTION.close: this.closeFullscreen(); return;
      case ACTION.submit: if (record !== undefined) this.submit(record); return;
      case ACTION.resetAll: if (record !== undefined) this.requestResetAll(record); return;
      case ACTION.recheck: if (record !== undefined) this.recheck(record); return;
      case 'leader': this.startApproval('A1'); return;
      case 'risk': this.startApproval('A2'); return;
      case 'progress':
      case 'query-flow': this.queryFlow(surfaceId); return;
      case 'open-flow': this.openFlowPopup(); return;
      case 'resubmit': this.resubmit(surfaceId); return;
      default: return;
    }
  }

  /* ---------- 全屏核对 ---------- */

  openFullscreen(surfaceId: string): void {
    if (this.drafts.has(surfaceId)) this.update({ fullscreen: surfaceId });
  }

  closeFullscreen(): void {
    if (this.stateValue.fullscreen !== null) this.update({ fullscreen: null });
  }

  /** Esc、✕ 与「返回对话」都经控制器的 closeView 到这里：收起不等于关闭卡片。 */
  requestClose(surfaceId: string): void {
    if (this.stateValue.fullscreen === surfaceId) this.closeFullscreen();
  }

  /* ---------- 草稿快照 ---------- */

  private draftSnapshot(record: DraftRecord, revision: number, data: Record<string, unknown>, validationRevision: number): SurfaceSnapshot {
    const fields = record.rows.map(({ row, groupLabel }) => {
      const path = fieldPath(row.key);
      const changed = record.edited.has(path);
      return {
        path, label: row.label, group: groupLabel,
        status: changed ? ('ok' as const) : row.status, edited: changed, marked: record.marks.has(path),
      };
    });
    const view = draftView({
      type: record.template,
      info: record.info,
      note: record.note,
      fields,
      groups: record.groupLabels,
      badge: COPY.rc.editCount(record.edited.size),
      pill: record.pill,
      checks: issueItems(record.checks),
      screenChecks: issueItems(record.head === null ? record.checks : [record.head, ...record.checks]),
      score: record.template.score,
      verdict: record.template.verdict,
      extras: listExtras(record.template, record.info).map((key) => COPY.rc.fullscreen.extra(key, record.info.extract[key] ?? '')),
    });
    const validation: ValidationState = {
      dataRevision: validationRevision,
      templateFingerprint: ORIGIN.templateFingerprint,
      sourceVersion: ORIGIN.sourceVersion,
      ruleVersion: RULE_VERSION,
      issues: record.checks.map((line) => ({ severity: severityOf(line.status), message: line.text })),
    };
    return {
      protocol: 'iui/1.0',
      catalog: 'base/1',
      surfaceId: record.surfaceId,
      revision,
      status: 'open',
      title: COPY.rc.fullscreen.title(record.template.name),
      summary: COPY.rc.editHint,
      view,
      data,
      actions: effective(view),
      validation,
      origin: ORIGIN,
      protected: [...record.edited],
    };
  }

  /** 下一份快照里预检结果所属的数据版本：演示补盖到新版本，生产停留在最初版本而让旧预检过期。 */
  private nextValidationRevision(snapshot: SurfaceSnapshot, nextRevision: number): number {
    if (this.presentation.restampsValidation) return nextRevision;
    return snapshot.validation?.dataRevision ?? nextRevision;
  }

  /** 保存钩子：应用差量并重算演示投影；返回的快照成为控制器的新基线。 */
  private save(surfaceId: string, mutation: Mutation): SurfaceSnapshot {
    const current = this.host.current(surfaceId);
    const record = this.drafts.get(surfaceId);
    if (record === undefined) return current;
    const fields = { ...(current.data.fields as Record<string, unknown>) };
    let cause: EditCause = 'edit';
    for (const change of mutation.changes) {
      if (change.op === 'resetAll') {
        for (const { row } of record.rows) fields[fieldKey(row.key)] = record.initial[fieldKey(row.key)] ?? null;
        record.edited.clear();
        record.marks.clear();
        record.head = null;
        cause = 'reset-all';
        continue;
      }
      const key = fieldKey(change.path.slice('/fields/'.length));
      if (change.op === 'reset') {
        fields[key] = record.initial[key] ?? null;
        cause = 'reset-field';
        record.edited.delete(change.path);
        record.marks.delete(change.path);
        continue;
      }
      if (fields[key] !== (change.value ?? null)) record.edited.add(change.path);
      record.marks.delete(change.path);
      fields[key] = change.value ?? null;
      cause = 'edit';
    }
    record.pill = this.presentation.editPill(record.pill, record.edited.size, cause);
    if (cause === 'reset-all') this.resetAllDone();
    return this.draftSnapshot(record, current.revision + 1, { fields }, this.nextValidationRevision(current, current.revision + 1));
  }

  /** 提供方主动换发快照：登记到宿主并广播版本变化，各视图的控制器据此回源重绘。 */
  private afterSave(snapshot: SurfaceSnapshot): void {
    this.host.publish(snapshot);
    this.update({ cards: new Map(this.stateValue.cards).set(snapshot.surfaceId, snapshot) });
  }

  private resetAllDone(): void {
    this.toast(COPY.host.restored);
    this.update({ scrollTick: this.stateValue.scrollTick + 1 });
  }

  /** 未改值的失焦：数据不变，但原型的字段框会无条件标成已改并去掉告警色（E3）。 */
  noteUnchangedBlur(surfaceId: string, path: string): void {
    const record = this.drafts.get(surfaceId);
    if (!this.presentation.marksUnchangedBlur || record === undefined || record.marks.has(path)) return;
    record.marks.add(path);
    const current = this.host.current(surfaceId);
    this.afterSave(this.draftSnapshot(record, current.revision + 1, current.data, this.nextValidationRevision(current, current.revision + 1)));
  }

  /** 单项还原：恢复原值与原状态，显示标记一并清除。 */
  noteReset(surfaceId: string, path: string): void {
    const record = this.drafts.get(surfaceId);
    if (record === undefined || !record.marks.has(path)) return;
    record.marks.delete(path);
    const current = this.host.current(surfaceId);
    this.afterSave(this.draftSnapshot(record, current.revision + 1, current.data, this.nextValidationRevision(current, current.revision + 1)));
  }

  /* ---------- 预检与还原 ---------- */

  private recheck(record: DraftRecord): void {
    record.head = this.presentation.recheck(record.edited.size).head;
    const current = this.host.current(record.surfaceId);
    this.afterSave(this.draftSnapshot(record, current.revision + 1, current.data, this.nextValidationRevision(current, current.revision + 1)));
    this.toast(COPY.host.rechecked(record.edited.size));
  }

  private requestResetAll(record: DraftRecord): void {
    const decision = this.presentation.resetAll(summaryOf(record));
    if (decision.kind === 'confirm') {
      this.update({ confirmResetAll: { surfaceId: record.surfaceId, count: decision.count, summary: decision.summary } });
      return;
    }
    void this.confirmResetAll(record.surfaceId);
  }

  /** 待确认的全量还原所属卡片；没有待确认请求时为 null。 */
  resetAllTarget(): string | null {
    return this.stateValue.confirmResetAll?.surfaceId ?? null;
  }

  /** 取消待确认的全量还原：什么都不改。 */
  cancelResetAll(): void {
    this.update({ confirmResetAll: null });
  }

  /** 生产策略下界面确认后的入口；演示策略直接走到这里。只发一笔 resetAll。 */
  async confirmResetAll(surfaceId: string): Promise<void> {
    const controller = this.controllers.get(surfaceId);
    this.update({ confirmResetAll: null });
    if (controller === undefined) return;
    await controller.confirmResetAll(controller.requestResetAll());
  }

  /* ---------- 提交与回执 ---------- */

  private submit(record: DraftRecord): void {
    const decision = this.presentation.submit(summaryOf(record));
    this.closeFullscreen();
    if (decision.kind === 'blocked') {
      this.toast(decision.reason);
      this.push({
        id: this.nextId('m'), role: 'ai', kind: 'rich',
        segments: [{ strong: '提交被拒绝' }, ...decision.issues.map((issue): HostSegment => ` ${issue.message}`)],
      });
      return;
    }
    this.approval = { state: 'submitted', time: null };
    this.flow = initialFlowState();
    const edits = record.edited.size;
    this.push({ id: this.nextId('m'), role: 'me', kind: 'text', text: COPY.host.submit(record.template.name) });
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'rich', segments: hostSegments(COPY.host.submitting) });
    this.toast(COPY.host.submitted(edits));
    this.after(TIMING.submit, () => {
      this.pop();
      this.addReceipt({ surfaceId: this.nextId('sf'), template: record.template, info: record.info, edits, submittedAt: nowReceiptTime() });
    });
  }

  private receiptSnapshot(record: ReceiptRecord, revision: number): SurfaceSnapshot {
    const { state, time } = this.approval;
    const view = receiptView({
      type: record.template,
      info: record.info,
      state,
      edits: record.edits,
      submittedAt: record.submittedAt,
      decisionAt: time,
      percent: flowPercent(this.flow),
      approvalText: COPY.rd.states[state].approval(time),
      approveActions: COPY.rd.states[state].actions.map((action) => ({ actionId: action.action, label: action.label })),
    });
    return {
      protocol: 'iui/1.0',
      catalog: 'base/1',
      surfaceId: record.surfaceId,
      revision,
      status: 'open',
      title: CARD_TITLE.rd,
      summary: record.info.title,
      view,
      data: {},
      actions: effective(view),
    };
  }

  private addReceipt(record: ReceiptRecord): void {
    this.receipts.push(record);
    const snapshot = this.receiptSnapshot(record, 1);
    this.host.publish(snapshot);
    this.update({ cards: new Map(this.stateValue.cards).set(record.surfaceId, snapshot) });
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'card', surfaceId: record.surfaceId, wide: true });
  }

  /** 审批状态变化后，会话里的每张回执都按新状态重新投影（原型 renderChatAll 的效果）。 */
  private refreshReceipts(): void {
    const cards = new Map(this.stateValue.cards);
    for (const record of this.receipts) {
      const snapshot = this.receiptSnapshot(record, this.host.current(record.surfaceId).revision + 1);
      this.host.publish(snapshot);
      cards.set(record.surfaceId, snapshot);
    }
    this.update({ cards, scrollTick: this.stateValue.scrollTick + 1 });
  }

  /* ---------- 审批问答（驱动 S11 的宿主消息） ---------- */

  /** 发起某个环节的问答（原型 flowChatNode）：示例只为 A1、A2 备了问答脚本；进行中的问答先收尾，避免串台。 */
  startApproval(nodeId: string): void {
    const node = FLOW_NODES.find((item) => item.id === nodeId);
    const script = qaScriptOf(nodeId);
    if (node === undefined || script === undefined) return;
    this.update({ messages: settleVerdicts(this.stateValue.messages) });
    this.push({ id: this.nextId('m'), role: 'me', kind: 'text', text: QA_COPY.userBubble(node.name) });
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'block', wide: false, block: { kind: 'intro', nodeId, intro: script.intro.map((part): Segment => (typeof part === 'string' ? part : { text: part.strong, strong: true })) } });
    this.update({ qa: { nodeId, option: '', opinion: script.defaultOpinion } });
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'block', wide: true, block: { kind: 'qstep', nodeId, live: true } });
  }

  chooseOption(option: string): void {
    const qa = this.stateValue.qa;
    if (qa !== null) this.update({ qa: { ...qa, option } });
  }

  setOpinion(opinion: string): void {
    const qa = this.stateValue.qa;
    if (qa !== null) this.update({ qa: { ...qa, opinion } });
  }

  /**
   * 问答卡「确认 →」：没点过结论只提示；意见为空回落脚本默认意见。
   * 结论为驳回走驳回分支，否则先压用户气泡「所选结论｜意见」再完成本环节并流转；随后原回执按新状态重绘。
   */
  confirmVerdict(): void {
    const qa = this.stateValue.qa;
    if (qa === null) return;
    const script = qaScriptOf(qa.nodeId);
    const node = FLOW_NODES.find((item) => item.id === qa.nodeId);
    if (script === undefined || node === undefined) return;
    if (qa.option === '') { this.toast(QA_COPY.missingVerdict); return; }
    const opinion = qa.opinion.trim() || script.defaultOpinion;
    const rejected = script.options.find((option) => option.label === qa.option)?.value === 'reject';
    const operation = rejected ? 'reject' : 'next';
    const time = nowReceiptTime();
    this.update({ qa: null, messages: settleVerdicts(this.stateValue.messages) });
    this.flow = actOnNode(this.flow, qa.nodeId, operation, time);
    if (qa.nodeId === 'A1') this.approval = { state: rejected ? 'reject' : 'pass', time };
    if (!rejected) {
      this.push({ id: this.nextId('m'), role: 'me', kind: 'text', text: `${qa.option}｜${opinion}` });
      this.push({ id: this.nextId('m'), role: 'ai', kind: 'block', wide: false, block: { kind: 'waiting' } });
      this.push({ id: this.nextId('m'), role: 'ai', kind: 'block', wide: false, block: { kind: 'answered', text: QA_COPY.answered(node.name) } });
    }
    this.push({
      id: this.nextId('m'), role: 'ai', kind: 'block', wide: true,
      block: { kind: 'flow-action', nodeId: qa.nodeId, operation, surfaceId: this.latestReceiptId(), time },
    });
    const next = this.flow.current === '' ? undefined : FLOW_NODES.find((item) => item.id === this.flow.current);
    this.toast(rejected ? QA_COPY.rejectedToast(node.name) : next === undefined ? '已通过（演示）' : QA_COPY.flowedToast(next.name));
    this.refreshReceipts();
  }

  /** 驳回后的「↺ 重新提交审批」：流程复位，追加一张新的待审批回执（人工修改数按 0 计）。 */
  private resubmit(surfaceId: string): void {
    const record = this.receipts.find((item) => item.surfaceId === surfaceId);
    if (record === undefined) return;
    this.flow = initialFlowState();
    this.approval = { state: 'submitted', time: null };
    this.push({ id: this.nextId('m'), role: 'me', kind: 'text', text: QA_COPY.resubmitBubble });
    this.addReceipt({ ...record, surfaceId: this.nextId('sf'), edits: 0, submittedAt: nowReceiptTime() });
    this.toast(QA_COPY.resubmitToast);
    this.refreshReceipts();
  }

  /** 最近一张回执的 surfaceId；流程卡与进度弹窗都挂在它上面。 */
  latestReceiptId(): string {
    return this.receipts.at(-1)?.surfaceId ?? '';
  }

  /**
   * 只读的进度查询：加载后给出全流程进度卡，不改任何数据或版本。
   *
   * 查询发起时记下加载提示与目标回执：期间用户可能发起审批，完成时按编号原位替换加载提示，
   * 不动最后一条消息。查询的单号与流程卡一致，都取固定的流程案例。
   */
  queryFlow(surfaceId?: string): void {
    const orderId = this.flowCase.id;
    const target = surfaceId !== undefined && this.receipts.some((item) => item.surfaceId === surfaceId)
      ? surfaceId
      : this.latestReceiptId();
    const loadingId = this.nextId('m');
    this.push({
      id: loadingId, role: 'ai', kind: 'rich',
      segments: [{ loading: true }, QA_COPY.queryLoadingLead, { strong: orderId }, QA_COPY.queryLoadingTail],
    });
    this.after(TIMING.query, () => {
      this.replace(loadingId, { id: this.nextId('m'), role: 'ai', kind: 'block', wide: true, block: { kind: 'flow-card', surfaceId: target } });
    });
  }

  closeFlowPopup(): void {
    this.update({ flowPopup: false });
  }

  openFlowPopup(): void {
    this.update({ flowPopup: true });
  }

  /** 进度卡上点阶段（原型 flowChatStage）：高亮该阶段并发起它的首个环节。 */
  openFlowStage(stage: FlowStage): void {
    this.update({ flowStage: stage });
    const first = FLOW_NODES.find((node) => node.stage === stage);
    if (first !== undefined) this.startApproval(first.id);
  }

  /* ---------- 消息原语 ---------- */

  private push(message: Message): void {
    this.update({ messages: [...this.stateValue.messages, message], scrollTick: this.stateValue.scrollTick + 1 });
  }

  private pop(): void {
    this.update({ messages: this.stateValue.messages.slice(0, -1), scrollTick: this.stateValue.scrollTick + 1 });
  }

  /** 按编号原位替换一条消息：找不到就不动，不影响期间追加的其他消息。 */
  private replace(id: string, message: Message): void {
    const index = this.stateValue.messages.findIndex((item) => item.id === id);
    if (index < 0) {
      return;
    }
    const messages = [...this.stateValue.messages];
    messages[index] = message;
    this.update({ messages, scrollTick: this.stateValue.scrollTick + 1 });
  }

  private toast(text: string): void {
    const seq = ++this.seq;
    this.update({ toast: { text, seq } });
    this.after(TIMING.toast, () => {
      if (this.stateValue.toast?.seq === seq) this.update({ toast: null });
    });
  }

  private presentCard(title: string, view: SurfaceSnapshot['view'], data: Record<string, unknown>, wide: boolean): void {
    const surfaceId = this.nextId('sf');
    const snapshot: SurfaceSnapshot = {
      protocol: 'iui/1.0', catalog: 'base/1', surfaceId, revision: 1, status: 'open', title, summary: '', view, data, actions: effective(view),
    };
    this.host.publish(snapshot);
    this.update({ cards: new Map(this.stateValue.cards).set(surfaceId, snapshot) });
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'card', surfaceId, wide });
  }

  private presentDraft(key: TemplateKey): void {
    const template = this.template(key);
    const { bundle, info } = this.caseOf(key);
    const resolved = applyCase(template, info);
    const rows: DraftRow[] = [];
    let index = 0;
    for (const group of template.groups) {
      for (const row of group.rows) {
        rows.push({ row: resolved[index] ?? row, groupLabel: group.label });
        index += 1;
      }
    }
    const initial: Record<string, string> = {};
    for (const { row } of rows) initial[fieldKey(row.key)] = row.value === '' ? '—' : row.value;
    const record: DraftRecord = {
      surfaceId: this.nextId('sf'), template, info, note: bundle.note, rows,
      groupLabels: template.groups.map((group) => group.label), initial,
      checks: [...template.checks, COPY.preflight.risk(info)],
      edited: new Set(), marks: new Set(), pill: COPY.rc.editCount(0), head: null,
    };
    this.drafts.set(record.surfaceId, record);
    const snapshot = this.draftSnapshot(record, 1, { fields: { ...initial } }, 1);
    this.host.publish(snapshot);
    this.update({ cards: new Map(this.stateValue.cards).set(record.surfaceId, snapshot) });
    this.push({ id: this.nextId('m'), role: 'ai', kind: 'card', surfaceId: record.surfaceId, wide: true });
  }
}
