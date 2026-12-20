/**
 * 卡片视图组装：把模板、案例与文案拼成协议组件树。
 *
 * 一条原型消息就是一张卡；组件 ID 同时是主题选择器与测试锚点，不要随意改名。
 * 布局事实全部留给主题：这里只描述内容与顺序。
 */
import type { ActionRequest, Component, View } from '@iui/protocol';
import { COPY, type CopySegment, type ReceiptState } from './data/copy.js';
import type { CaseInfo } from './data/cases.js';
import type { CheckLine, FieldStatus } from './data/checks.js';
import type { Template } from './data/templates.js';

/** 渲染器 Text 接受的富文本分段：文本、加粗、等宽代码、换行。 */
export type Segment =
  | string
  | { readonly text: string; readonly strong?: true }
  | { readonly text: string; readonly code?: true }
  | { readonly br: true };

/** 把文案模块的展示分段转成渲染器分段；加载动画属于宿主消息，不进卡片。 */
export function toSegments(line: readonly CopySegment[]): Segment[] {
  return line.map((segment): Segment => {
    if (typeof segment === 'string') return segment;
    if (segment.kind === 'strong') return { text: segment.text, strong: true };
    if (segment.kind === 'code') return { text: segment.text, code: true };
    return { br: true };
  });
}

type Extras = Readonly<Record<string, unknown>>;

const text = (id: string, segments: readonly Segment[], extra: Extras = {}): Component => ({ id, type: 'Text', segments, ...extra });
const stack = (id: string, children: readonly string[], extra: Extras = {}): Component => ({ id, type: 'Stack', children: [...children], ...extra });
const grid = (id: string, columns: number, children: readonly string[]): Component => ({ id, type: 'Grid', columns, children: [...children] });
const button = (id: string, actionId: string, label: string, extra: Extras = {}): Component => ({ id, type: 'Button', label, actionId, ...extra });
const issues = (id: string, items: readonly IssueItem[]): Component => ({ id, type: 'Issues', items });
const actionBar = (id: string, children: readonly string[], label?: string): Component => ({
  id, type: 'ActionBar', children: [...children], ...(label === undefined ? {} : { label }),
});

/** 问题条目：severity 直接用协议的严重级别，文案已带 ✓ ! ✗ 前缀。 */
export interface IssueItem {
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
}

const severityOf: Readonly<Record<FieldStatus, IssueItem['severity']>> = { err: 'error', warn: 'warning', ok: 'info' };

export function issueItems(lines: readonly CheckLine[]): IssueItem[] {
  return lines.map((line) => ({ severity: severityOf[line.status], message: COPY.preflight.line(line.status, line.text) }));
}

export const localAction = (id: string): ActionRequest => ({ id, kind: 'local' });

/** 组件 ID 清单：主题与对照用例按这些 ID 定位。 */
export const ID = {
  ra: 'ra', raIntro: 'ra-intro', raOptions: 'ra-options', raOption: (key: string) => `ra-opt-${key}`,
  raHint: 'ra-hint', raAuto: 'ra-auto',
  rb: 'rb', rbIntro: 'rb-intro', rbCase: 'rb-case', rbGap: 'rb-gap', rbUpload: 'rb-upload',
  rc: 'rc', rcIntro: 'rc-intro', rcCase: 'rc-case', rcCaseTitle: 'rc-case-title', rcCaseMeta: 'rc-case-meta',
  rcCaseView: 'rc-case-view', rcCaseFiles: 'rc-case-files', rcFile: (index: number) => `rc-file-${index}`,
  rcForm: 'rc-form', rcOpen: 'rc-open', rcCheckGap: 'rc-check-gap', rcCheckTitle: 'rc-check-title', rcChecks: 'rc-checks', fsForm: 'fs-form',
  rcConclusion: 'rc-conclusion', rcConfirm: 'rc-confirm', rcSubmit: 'rc-submit', rcEdit: 'rc-edit', rcSource: 'rc-source',
  fsHead: 'fs-head', fsIcon: 'fs-icon', fsTitle: 'fs-title', fsTitleMain: 'fs-title-main', fsTitleSub: 'fs-title-sub',
  fsSpacer: 'fs-spacer', fsPillEdit: 'fs-pill-edit', fsPillCount: 'fs-pill-count', fsPillScore: 'fs-pill-score', fsMain: 'fs-main',
  fsLegend: 'fs-legend', fsLegendOk: 'fs-legend-ok', fsLegendWarn: 'fs-legend-warn', fsLegendErr: 'fs-legend-err',
  fsLegendHint: 'fs-legend-hint', fsSide: 'fs-side', fsCase: 'fs-case', fsCaseTitle: 'fs-case-title',
  fsCaseName: 'fs-case-name', fsCaseMeta: 'fs-case-meta', fsCaseView: 'fs-case-view', fsFile: (index: number) => `fs-file-${index}`,
  fsExtras: 'fs-extras', fsCheck: 'fs-check', fsCheckHead: 'fs-check-head', fsCheckTitle: 'fs-check-title',
  fsRecheck: 'fs-recheck', fsChecks: 'fs-checks', fsFooter: 'fs-footer', fsResetAll: 'fs-reset-all', fsClose: 'fs-close',
  fsSubmit: 'fs-submit',
  rd: 'rd', rdHd: 'rd-hd', rdIcon: 'rd-icon', rdHeading: 'rd-heading', rdBadge: 'rd-badge', rdBody: 'rd-body',
  rdTitle: 'rd-title', rdMeta: 'rd-meta', rdCells: 'rd-cells', rdCell: (index: number) => `rd-cell-${index}`,
  rdCellLabel: (index: number) => `rd-cell-${index}-label`, rdCellValue: (index: number) => `rd-cell-${index}-value`,
  rdBar: 'rd-bar', rdBarIn: 'rd-bar-in', rdPct: 'rd-pct', rdApprove: 'rd-approve', rdApt: 'rd-apt',
  rdApproveOps: 'rd-approve-ops', rdApproveButton: (index: number) => `rd-approve-btn-${index}`, rdOps: 'rd-ops',
  rdQuery: 'rd-query', rdOpenFlow: 'rd-open-flow', rdSource: 'rd-source',
} as const;

/** 动作 ID：按钮的本地动作，由示例提供方处理。 */
export const ACTION = {
  pick: (key: string) => `pick-${key}`,
  autoDetect: 'auto-detect',
  uploadCase: 'upload-case',
  openFullscreen: 'open-fullscreen',
  submit: 'submit',
  resetAll: 'reset-all',
  close: 'close',
  recheck: 'recheck',
} as const;

/** 协议的 modes 是可变数组：每次给一份新数组。 */
const inlineModes = (): ('inline' | 'fullscreen')[] => ['inline'];

/** 卡片标题：读屏与全屏对话框用，不参与像素对比。 */
const TITLE = {
  ra: '选择单据类型',
  rb: '案例文档包',
  rc: 'AI 自动填写草稿',
  rd: '审批单提交回执',
} as const;

/** R-A 选择类型卡：说明文字 + 九类选项 + 自动识别提示 + 上传按钮。 */
export function typePickView(types: readonly Template[], infoOf: (key: string) => Pick<CaseInfo, 'id' | 'prov' | 'files'>): View {
  const options = types.map((type) => {
    const option = COPY.ra.option(type, infoOf(type.key));
    return button(ID.raOption(type.key), ACTION.pick(type.key), option.name, { icon: option.icon, description: option.subtitle });
  });
  const components: Component[] = [
    stack(ID.ra, [ID.raIntro, ID.raOptions, ID.raHint, ID.raAuto]),
    text(ID.raIntro, toSegments(COPY.ra.intro)),
    grid(ID.raOptions, 3, options.map((option) => option.id)),
    ...options,
    text(ID.raHint, [COPY.ra.hint]),
    button(ID.raAuto, ACTION.autoDetect, COPY.ra.autoUpload),
  ];
  return {
    modes: inlineModes(),
    root: ID.ra,
    components,
    actions: [...types.map((type) => localAction(ACTION.pick(type.key))), localAction(ACTION.autoDetect)],
  };
}

/** R-B 案例上传卡：已选模板说明 + 案例提示块 + 模拟上传按钮。 */
export function caseUploadView(type: { icon: string; name: string }, info: CaseInfo): View {
  const details = COPY.rb.caseDetails(info);
  const components: Component[] = [
    stack(ID.rb, [ID.rbIntro, ID.rbCase, ID.rbGap, ID.rbUpload]),
    text(ID.rbIntro, [...toSegments(COPY.rb.intro(type)), { br: true }]),
    stack(ID.rbCase, [`${ID.rbCase}-text`]),
    text(`${ID.rbCase}-text`, [details[0], { br: true }, details[1]]),
    text(ID.rbGap, [{ br: true }]),
    button(ID.rbUpload, ACTION.uploadCase, COPY.rb.upload),
  ];
  return { modes: inlineModes(), root: ID.rb, components, actions: [localAction(ACTION.uploadCase)] };
}

/** 草稿卡里一个字段的展示状态；由提供方在每次保存后重算。 */
export interface FieldProjection {
  readonly path: string;
  readonly label: string;
  readonly group: string;
  /** 数据状态：值被人工改过后为 ok，否则是模板的初始标记。 */
  readonly status: FieldStatus;
  /** 值被人工改过。 */
  readonly edited: boolean;
  /** 未改值的失焦留下的显示标记：原型只把它留在当时渲染着的内嵌卡上，不进按数据重建的全屏视图。 */
  readonly marked: boolean;
}

export interface DraftViewInput {
  readonly type: Template;
  readonly info: CaseInfo;
  readonly note: string;
  readonly fields: readonly FieldProjection[];
  readonly groups: readonly string[];
  /** 内嵌草稿卡头的修改计数徽标。 */
  readonly badge: string;
  /** 全屏头部的修改计数胶囊。 */
  readonly pill: string;
  /** 内嵌预检行（不含重新预检前置行）。 */
  readonly checks: readonly IssueItem[];
  /** 全屏预检行（可含重新预检前置行）。 */
  readonly screenChecks: readonly IssueItem[];
  readonly score: number;
  readonly verdict: string;
  /** 全屏侧栏「案例补充信息」的逐行文字，形如「键：值」。 */
  readonly extras: readonly string[];
}

/** 字段的数据键：定位键里的点换成下划线，保持唯一与可读。 */
export function fieldKey(rowKey: string): string {
  return rowKey.replace(/\./g, '_');
}

export function fieldPath(rowKey: string): string {
  return `/fields/${fieldKey(rowKey)}`;
}

/** R-C 草稿核对卡：同一棵组件树在内嵌与全屏两种模式下由主题分别布局。 */
export function draftView(input: DraftViewInput): View {
  const { type } = input;
  const info = input.info;
  const fs = COPY.rc.fullscreen;
  const fieldCount = input.fields.length;
  const [caseMetaLine, applicantLine] = fs.caseMeta(info);
  const components: Component[] = [
    // 内嵌部分
    stack(ID.rc, [
      ID.rcIntro, ID.rcCase, ID.rcForm, ID.fsHead, ID.fsLegend, ID.fsMain,
      ID.rcOpen, ID.rcCheckGap, ID.rcCheckTitle, ID.rcChecks, ID.rcConclusion, ID.rcConfirm, ID.rcSource, ID.fsFooter,
    ]),
    text(ID.rcIntro, toSegments(COPY.rc.intro(type))),
    stack(ID.rcCase, [ID.rcCaseTitle, ID.rcCaseMeta, ID.rcCaseView, ID.rcCaseFiles]),
    text(ID.rcCaseTitle, [COPY.rc.caseTitle(info.title)]),
    text(ID.rcCaseMeta, toSegments(COPY.rc.caseMeta(info))),
    text(ID.rcCaseView, [COPY.rc.casePerspective(input.note)]),
    stack(ID.rcCaseFiles, info.files.map((_, index) => ID.rcFile(index))),
    ...info.files.map((file, index) => text(ID.rcFile(index), [COPY.rc.file(file)])),
    button(ID.rcOpen, ACTION.openFullscreen, COPY.rc.openFullscreen(fieldCount)),
    text(ID.rcCheckGap, [' ']),
    text(ID.rcCheckTitle, [COPY.rc.preflightTitle(type.name).text]),
    issues(ID.rcChecks, input.checks),
    text(ID.rcConclusion, [...toSegments(COPY.rc.conclusion(input.score, input.verdict)), ' ']),
    actionBar(ID.rcConfirm, [ID.rcSubmit, ID.rcEdit]),
    button(ID.rcSubmit, ACTION.submit, COPY.rc.confirm),
    button(ID.rcEdit, ACTION.openFullscreen, COPY.rc.continueEditing),
    text(ID.rcSource, [COPY.rc.source(info.title, info.files.length)]),
    // 全屏部分
    stack(ID.fsHead, [ID.fsIcon, ID.fsTitle, ID.fsSpacer, ID.fsPillEdit, ID.fsPillCount, ID.fsPillScore]),
    text(ID.fsIcon, [type.icon]),
    stack(ID.fsTitle, [ID.fsTitleMain, ID.fsTitleSub]),
    text(ID.fsTitleMain, [fs.title(type.name)]),
    text(ID.fsTitleSub, [fs.meta(info)]),
    stack(ID.fsSpacer, []),
    text(ID.fsPillEdit, [input.pill]),
    text(ID.fsPillCount, [fs.fieldCount(input.groups.length, fieldCount)]),
    text(ID.fsPillScore, [fs.score(input.score)]),
    stack(ID.fsLegend, [ID.fsLegendOk, ID.fsLegendWarn, ID.fsLegendErr, ID.fsLegendHint]),
    text(ID.fsLegendOk, [fs.legend.ok]),
    text(ID.fsLegendWarn, [fs.legend.warn]),
    text(ID.fsLegendErr, [fs.legend.err]),
    text(ID.fsLegendHint, [fs.legendHint]),
    stack(ID.fsMain, [ID.fsForm, ID.fsSide]),
    stack(ID.fsSide, [ID.fsCase, ID.fsCheck]),
    stack(ID.fsCase, [
      ID.fsCaseTitle, ID.fsCaseName, ID.fsCaseMeta, ID.fsCaseView,
      ...info.files.map((_, index) => ID.fsFile(index)), ID.fsExtras,
    ]),
    text(ID.fsCaseTitle, [fs.caseTitle]),
    text(ID.fsCaseName, [info.title]),
    text(ID.fsCaseMeta, [...toSegments(caseMetaLine), { br: true }, applicantLine]),
    text(ID.fsCaseView, [fs.casePerspective(input.note)]),
    ...info.files.map((file, index) => text(ID.fsFile(index), [COPY.rc.file(file)])),
    stack(ID.fsExtras, [`${ID.fsExtras}-text`]),
    text(`${ID.fsExtras}-text`, extrasSegments(input.extras)),
    stack(ID.fsCheck, [ID.fsCheckHead, ID.fsChecks]),
    stack(ID.fsCheckHead, [ID.fsCheckTitle, ID.fsRecheck]),
    text(ID.fsCheckTitle, [fs.preflightTitle]),
    button(ID.fsRecheck, ACTION.recheck, fs.recheck),
    issues(ID.fsChecks, input.screenChecks),
    actionBar(ID.fsFooter, [ID.fsResetAll, ID.fsClose, ID.fsSubmit], fs.footerNote),
    button(ID.fsResetAll, ACTION.resetAll, fs.resetAll),
    button(ID.fsClose, ACTION.close, fs.returnToChat),
    button(ID.fsSubmit, ACTION.submit, fs.confirm, { variant: 'primary' }),
    // 表单：内嵌与全屏各一份，绑定同一份数据；每种模式只显示自己的一份。
    formComponent(input, 'inline'),
    formComponent(input, 'fullscreen'),
  ];
  return {
    modes: ['inline', 'fullscreen'],
    root: ID.rc,
    components,
    actions: [
      localAction(ACTION.openFullscreen), localAction(ACTION.submit), localAction(ACTION.resetAll),
      localAction(ACTION.close), localAction(ACTION.recheck),
    ],
  };
}

/** 全屏侧栏的「案例补充信息」：未映射到字段的提取键逐行列出。 */
function extrasSegments(extras: readonly string[]): Segment[] {
  // 文案模块的加粗分段带 kind 字段：渲染器只认 strong 标记，原样传入会被当成普通文字。
  const segments: Segment[] = [{ text: COPY.rc.fullscreen.extrasTitle.text, strong: true }, { br: true }];
  extras.forEach((line, index) => {
    if (index > 0) segments.push({ br: true });
    segments.push(line);
  });
  return segments;
}

function formComponent(input: DraftViewInput, mode: 'inline' | 'fullscreen'): Component {
  const properties = Object.fromEntries(input.fields.map((field) => [field.path.slice('/fields/'.length), { type: 'string' }]));
  return {
    id: mode === 'inline' ? ID.rcForm : ID.fsForm,
    type: 'Form',
    bind: '/fields',
    label: COPY.rc.draftTitle(input.type.name, input.fields.length),
    badge: input.badge,
    hint: COPY.rc.editHint,
    resetTitle: COPY.rc.resetField.title,
    emptyText: COPY.rc.emptyValue,
    schema: { type: 'object', properties },
    fieldMeta: input.fields.map((field) => {
      // 未改值失焦的显示标记只在内嵌卡上生效：全屏视图和原型一样按数据重建。
      const marked = mode === 'inline' && field.marked;
      return {
        path: field.path, label: field.label, group: field.group, writable: 'user',
        status: marked ? ('ok' as const) : field.status, edited: field.edited || marked,
      };
    }),
  };
}

export interface ReceiptViewInput {
  readonly type: { readonly icon: string; readonly name: string };
  readonly info: CaseInfo;
  readonly state: ReceiptState;
  readonly edits: number;
  readonly submittedAt: string;
  readonly decisionAt: string | null;
  readonly percent: number;
  readonly approvalText: string;
  /** 回执审批块的按钮：动作 ID 与文案。 */
  readonly approveActions: readonly { readonly actionId: string; readonly label: string }[];
}

/** R-D 提交回执卡：回执头 + 标题 + 元信息 + 七格摘要 + 进度条 + 审批提示块 + 操作按钮 + 来源行。 */
export function receiptView(input: ReceiptViewInput): View {
  const { rd } = COPY;
  const cells = rd.cells(input.state, {
    id: input.info.id, name: input.type.name, submittedAt: input.submittedAt, decisionAt: input.decisionAt,
    attachmentCount: input.info.files.length,
  });
  const cellIds = cells.map((_, index) => ID.rdCell(index));
  const approveIds = input.approveActions.map((_, index) => ID.rdApproveButton(index));
  const components: Component[] = [
    stack(ID.rd, [ID.rdHd, ID.rdBody, ID.rdSource]),
    stack(ID.rdHd, [ID.rdIcon, ID.rdHeading, ID.rdBadge]),
    text(ID.rdIcon, [rd.icon]),
    text(ID.rdHeading, [rd.heading]),
    text(ID.rdBadge, [rd.states[input.state].badge]),
    stack(ID.rdBody, [ID.rdTitle, ID.rdMeta, ID.rdCells, ID.rdBar, ID.rdPct, ID.rdApprove, ID.rdOps]),
    text(ID.rdTitle, [input.info.title]),
    text(ID.rdMeta, [rd.meta(input.type, input.edits)]),
    grid(ID.rdCells, 6, cellIds),
    ...cells.map((cell, index) => stack(ID.rdCell(index), [ID.rdCellLabel(index), ID.rdCellValue(index)])),
    ...cells.flatMap((cell, index) => [
      text(ID.rdCellLabel(index), [cell.label]),
      text(ID.rdCellValue(index), [cell.value]),
    ]),
    stack(ID.rdBar, [ID.rdBarIn]),
    stack(ID.rdBarIn, []),
    text(ID.rdPct, [rd.progress(input.state, input.percent)]),
    stack(ID.rdApprove, [ID.rdApt, ID.rdApproveOps]),
    text(ID.rdApt, [input.approvalText]),
    actionBar(ID.rdApproveOps, approveIds),
    ...input.approveActions.map((action, index) => button(ID.rdApproveButton(index), action.actionId, action.label, index === 0 ? { variant: 'primary' } : {})),
    actionBar(ID.rdOps, [ID.rdQuery, ID.rdOpenFlow]),
    button(ID.rdQuery, 'query-flow', rd.queryProgress, { variant: 'primary' }),
    button(ID.rdOpenFlow, 'open-flow', rd.openProgress),
    text(ID.rdSource, [rd.source]),
  ];
  const actions = [...input.approveActions.map((action) => localAction(action.actionId)), localAction('query-flow'), localAction('open-flow')];
  return { modes: inlineModes(), root: ID.rd, components, actions };
}

export const CARD_TITLE = TITLE;
