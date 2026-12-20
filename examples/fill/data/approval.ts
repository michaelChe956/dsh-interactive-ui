/**
 * 审批问答与流程卡片的演示数据。
 *
 * 只保留从回执进入部门领导审批（A1）、客服风险审批（A2）并回到原回执所需的节点与问答脚本；
 * 文案取自原型 QSCRIPTS.A1/A2 与 FLOW_* 常量。流程节点名是通用环节名，不含业务数据。
 */
import type { FlowCase } from './bundles.js';

/** 全流程阶段：A 政策审批、B 信息化配置、C 备案公示、D 验证、E 商用赋权、F 发起人确认。 */
export type FlowStage = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

export interface FlowNode {
  readonly id: string;
  readonly stage: FlowStage;
  readonly name: string;
  readonly icon: string;
  readonly owner: string;
}

/** 全流程节点总数决定整体进度：pct = round((已完成 + 进行中 × 0.5) / 总数 × 100)。 */
export const FLOW_NODES: readonly FlowNode[] = [
  { id: 'A1', stage: 'A', name: '部门领导审批', icon: '👔', owner: '张*一' },
  { id: 'A2', stage: 'A', name: '客服风险审批', icon: '⚖️', owner: '张*一' },
  { id: 'B0', stage: 'B', name: '评估分配', icon: '🧭', owner: '李*一' },
  { id: 'B1', stage: 'B', name: '资费配置', icon: '💰', owner: '李*一' },
  { id: 'B2', stage: 'B', name: '产品配置', icon: '📦', owner: '李*一' },
  { id: 'B3', stage: 'B', name: '短信配置', icon: '💬', owner: '李*一' },
  { id: 'B4', stage: 'B', name: '商品配置', icon: '🛍', owner: '李*一' },
  { id: 'B5', stage: 'B', name: '分摊配置', icon: '📊', owner: '李*一' },
  { id: 'B6', stage: 'B', name: '收管配置', icon: '🗂', owner: '李*一' },
  { id: 'B7', stage: 'B', name: '信息化审核调度', icon: '🔀', owner: '信息化发起人（王*一）' },
  { id: 'C1', stage: 'C', name: '备案公示', icon: '📢', owner: '业务发起人（王*一）' },
  { id: 'D1', stage: 'D', name: '验证', icon: '🔬', owner: '业务发起人（王*一）' },
  { id: 'E1', stage: 'E', name: '商用赋权', icon: '🔑', owner: '业务发起人（王*一）' },
  { id: 'F1', stage: 'F', name: '发起人确认', icon: '✅', owner: '业务发起人（王*一）' },
];

/** 六个阶段，与原型 FLOW_STAGES 同序。 */
export const FLOW_STAGES: readonly { readonly key: FlowStage; readonly name: string; readonly icon: string }[] = [
  { key: 'A', name: '政策审批', icon: '📜' }, { key: 'B', name: '信息化配置', icon: '⚙️' },
  { key: 'C', name: '备案公示', icon: '📢' }, { key: 'D', name: '验证', icon: '🔬' },
  { key: 'E', name: '商用赋权', icon: '🔑' }, { key: 'F', name: '发起人确认', icon: '✅' },
];

/** 并行配置子节点：进度卡的环节行带「并行」标记。 */
const PARALLEL_NODES: readonly string[] = ['B3', 'B4', 'B5', 'B6'];

/** 串行依赖：审批两关依次流转，其余节点在示例里只用于计数与进度卡。 */
const FLOW_EDGES: Readonly<Record<string, readonly string[]>> = {
  A1: ['A2'], A2: ['B0'], B0: ['B1'], B1: ['B2', 'B6'], B2: ['B3', 'B4', 'B5'],
  B3: ['B7'], B4: ['B7'], B5: ['B7'], B6: ['B7'], B7: ['C1'], C1: ['D1'], D1: ['E1'], E1: ['F1'], F1: [],
};

export type NodeStatus = 'doing' | 'done' | 'reject' | 'todo';

/** 流程引擎的演示状态：提交后 A1 进行中、其余待处理。 */
export interface FlowState {
  readonly statuses: Readonly<Record<string, NodeStatus>>;
  /** 当前环节（原型 flwCur）：驳回或没有后继可激活时保持不变。 */
  readonly current: string;
  /** 各环节的时间文字：进行中、待处理或完成时刻（MM-DD HH:mm）；驳回不改。 */
  readonly times: Readonly<Record<string, string>>;
}

export function initialFlowState(): FlowState {
  return {
    statuses: Object.fromEntries(FLOW_NODES.map((node, index) => [node.id, index === 0 ? 'doing' : 'todo'])) as Record<string, NodeStatus>,
    current: 'A1',
    times: Object.fromEntries(FLOW_NODES.map((node, index) => [node.id, index === 0 ? '进行中' : '待处理'])) as Record<string, string>,
  };
}

/**
 * 节点处理（原型 flwActData）：驳回只标记状态；通过则记下完成时刻 doneAt 并按依赖激活后继，没有后继可激活时当前环节不变。
 */
export function actOnNode(state: FlowState, nodeId: string, operation: 'next' | 'reject', doneAt: string): FlowState {
  const statuses: Record<string, NodeStatus> = { ...state.statuses };
  if (operation === 'reject') {
    statuses[nodeId] = 'reject';
    return { statuses, current: state.current, times: state.times };
  }
  statuses[nodeId] = 'done';
  const times: Record<string, string> = { ...state.times, [nodeId]: doneAt };
  const predecessors = (candidate: string): string[] =>
    Object.keys(FLOW_EDGES).filter((source) => FLOW_EDGES[source]?.includes(candidate));
  const activated: string[] = [];
  for (const successor of FLOW_EDGES[nodeId] ?? []) {
    if (statuses[successor] !== 'todo') continue;
    const settled = predecessors(successor).every((id) => statuses[id] === 'done');
    if (settled && !activated.includes(successor)) {
      statuses[successor] = 'doing';
      times[successor] = '进行中';
      activated.push(successor);
    }
  }
  return { statuses, current: activated[0] ?? state.current, times };
}

/** 整体进度百分比，与原型 flowPct 同一公式。 */
export function flowPercent(state: FlowState): number {
  const all = Object.values(state.statuses);
  const done = all.filter((status) => status === 'done').length;
  const doing = all.filter((status) => status === 'doing').length;
  return Math.round(((done + doing * 0.5) / all.length) * 100);
}

/** 已完成环节数，进度卡文案「完成 n/总数 环节」用。 */
export function flowDoneCount(state: FlowState): number {
  return Object.values(state.statuses).filter((status) => status === 'done').length;
}

export interface VerdictOption {
  readonly label: string;
  readonly value: 'pass' | 'reject';
}

export interface QaScript {
  /** 进入环节时的引导说明；b 标记加粗。 */
  readonly intro: readonly (string | { readonly strong: string })[];
  readonly question: string;
  readonly options: readonly VerdictOption[];
  /** 没点过结论时高亮的默认项；不算选过（原型 qaVerdict 只认点过的草稿）。 */
  readonly defaultOption: string;
  /** 处理意见的默认文字：输入框的初始文字，清空后确认也回落到这里。 */
  readonly defaultOpinion: string;
  /** 选项行下方的提示；没有则省略。 */
  readonly note?: string;
}

const QA_SCRIPTS: Readonly<Record<string, QaScript>> = {
  A1: {
    intro: ['已进入 ', { strong: '部门领导审批' }, '。我已从申请单核对了审批要素，请在同卡片内完成结论与意见。'],
    question: '审批结论与审批意见',
    options: [{ label: '同意', value: 'pass' }, { label: '退回修改', value: 'reject' }],
    defaultOption: '同意',
    defaultOpinion: '同意申报，按流程推进',
  },
  A2: {
    intro: ['已进入 ', { strong: '客服风险审批' }, '。系统检测到 1 项关注点，请在同卡片内完成结论与意见。'],
    question: '风险审批结论与意见',
    options: [{ label: '通过（附关注项）', value: 'pass' }, { label: '驳回', value: 'reject' }],
    defaultOption: '通过（附关注项）',
    defaultOpinion: '同意，关注分摊比例，转配置复核',
    note: '⚠ 收入分摊比例偏高约 12%，建议配置阶段复核测算模型',
  },
};

export function qaScriptOf(nodeId: string): QaScript | undefined {
  return QA_SCRIPTS[nodeId];
}

/** 审批问答卡的固定文案。 */
export const QA_COPY = {
  userBubble: (nodeName: string) => `处理「${nodeName}」环节`,
  introMeta: (owner: string) => `${owner} · AI 引导处理`,
  introLead: '✦ AI 引导：',
  verdictTitle: '处理结论',
  opinionTitle: '处理意见',
  opinionPlaceholder: '请填写处理意见…',
  commitTip: '结论与意见在同一卡片一次提交，无需分步',
  commit: '确认 →',
  waiting: '好的，已记录。继续下一步…',
  answered: (nodeName: string) => `${nodeName} 各步骤已完成，正在提交并流转…`,
  rejectedToast: (nodeName: string) => `${nodeName} 已驳回`,
  flowedToast: (nextName: string) => `已提交并流转至 ${nextName}`,
  missingVerdict: '请选择处理结论',
  resubmitBubble: '重新提交审批单',
  resubmitToast: '已重新提交 · 待部门领导审批',
  queryLoadingLead: ' 正在查询工单 ',
  queryLoadingTail: ' 的全流程进度…',
  /** 对话内进度卡的标题。 */
  queryTitle: '全流程进度',
  /** 全流程弹窗的标题。 */
  flowPopupTitle: '产品/资费全流程跟踪',
  flowStat: (done: number, doing: number, todo: number, rejected: number) => [
    `✓ 已完成 ${done}`, `● 进行中 ${doing}`, `○ 待处理 ${todo}`, `✗ 已驳回 ${rejected}`,
  ],
  progressCardSource: '📎 数据来源：工单系统 · 全流程引擎｜结论为 AI 建议，需人工确认',
  flowSource: '📎 工单系统 · 全流程引擎｜结论为 AI 建议，需人工确认，操作已留痕',
} as const;

/** 问答卡的展示状态：与原型 qstepHTML 结论分支同一规则。 */
export interface VerdictCardState {
  /** 结论按钮：rejected 对应原型的 rej 类，selected 对应 sel 类。 */
  readonly options: readonly { readonly label: string; readonly rejected: boolean; readonly selected: boolean }[];
  /** 处理意见输入框里的文字。 */
  readonly opinion: string;
  /** 提交区的提示与按钮文字；确认后照旧留在卡里。 */
  readonly tip: string;
  readonly commit: string;
}

/**
 * 问答卡的展示状态：进行中的卡片跟随草稿，没点过结论时高亮脚本默认结论；
 * 没有草稿（已确认）时按原型 resetQA 后的重绘回到脚本默认结论与默认意见，提示与「确认 →」不变。
 */
export function verdictCardState(script: QaScript, draft: { readonly option: string; readonly opinion: string } | null): VerdictCardState {
  const picked = draft === null ? '' : draft.option;
  const selected = picked === '' ? script.defaultOption : picked;
  return {
    options: script.options.map((option) => ({
      label: option.label,
      rejected: option.value === 'reject',
      selected: option.label === selected,
    })),
    opinion: draft === null ? script.defaultOpinion : draft.opinion,
    tip: QA_COPY.commitTip,
    commit: QA_COPY.commit,
  };
}

/** 流程卡上的一个按钮。 */
export interface FlowCardOp {
  readonly label: string;
  /** 主按钮带 pri 类。 */
  readonly primary: boolean;
}

export interface FlowActionCopy {
  readonly icon: string;
  readonly title: string;
  readonly badge: string;
  readonly caseTitle: string;
  /** 标题下的一行：环节图标与名称 · 环节号 · 人工确认执行 · 数据已脱敏。 */
  readonly meta: string;
  /** 七格摘要：标签、值、是否高亮。 */
  readonly cells: readonly (readonly [string, string, boolean])[];
  readonly percent: number;
  readonly doneCount: number;
  readonly total: number;
  /** 审批提示块；target 是按钮要去处理的环节，null 表示打开全流程弹窗。 */
  readonly approve: { readonly text: string; readonly action: string; readonly rejected: boolean; readonly target: string | null };
  /** 卡片底部的两个按钮：查看该单全流程进度、打开全流程弹窗。 */
  readonly ops: readonly FlowCardOp[];
  readonly source: string;
}

const FLOW_CARD_QUERIES: readonly FlowCardOp[] = [
  { label: '查看该单全流程进度 →', primary: true }, { label: '打开全流程弹窗', primary: false },
];

/** 环节流转卡（原型 flowActionCardHTML）：文案、七格摘要、审批提示块与底部按钮；案例是固定的，不随单据类型变。 */
export function flowActionCopy(
  state: FlowState,
  action: { readonly nodeId: string; readonly operation: 'next' | 'reject'; readonly time: string },
  flowCase: FlowCase,
): FlowActionCopy {
  const node = FLOW_NODES.find((item) => item.id === action.nodeId)!;
  const current = FLOW_NODES.find((item) => item.id === state.current)!;
  const rejected = action.operation === 'reject';
  // 原型判定「全流程已处理完毕」还要当前环节已完成：只比对环节编号会把旧流转卡说成已处理完毕。
  const currentDone = (state.statuses[current.id] ?? 'todo') === 'done';
  const approve = rejected
    ? { text: `✗ ${node.name} 已驳回，可重新处理`, action: `↺ 重新处理${node.name} →`, rejected: true, target: node.id }
    : current.id === node.id && currentDone
      ? { text: `🏁 ${flowCase.product} 全流程已处理完毕，可查看完整流转记录`, action: '查看全流程进度 →', rejected: false, target: null }
      : {
        text: `👉 下一步：${current.name}（${current.owner}）— ${current.stage === 'A' ? 'AI 将引导你逐步完成审批' : 'AI 将引导你逐步完成处理'}`,
        action: `${current.stage === 'A' ? '开始' : '开始处理'}${current.name} →`,
        rejected: false,
        target: current.id,
      };
  return {
    icon: rejected ? '⛔' : '✅',
    title: rejected ? `${node.name}已驳回` : `${node.name}已完成并流转`,
    badge: rejected ? '已驳回' : '已流转',
    caseTitle: flowCase.title,
    meta: `${node.icon} ${node.name} · 环节 ${node.id} · 人工确认执行 · 数据已脱敏`,
    cells: [
      ['单号', flowCase.id, true],
      ['单据名称', `${node.name} · ${flowCase.product}`, false],
      ['发起人', '王*一（已脱敏）', false],
      [node.stage === 'A' ? '审批人' : '处理人', `${node.owner.replace(/（[^）]*）/g, '')}（已脱敏）`, true],
      ['当前进度', rejected ? `${node.name} · 待重新处理` : current.id === node.id ? '全流程待流转' : `${current.name}（处理中）`, true],
      ['处理时间', action.time, false],
      ['附件', `${flowCase.files} 份`, false],
    ],
    percent: flowPercent(state),
    doneCount: flowDoneCount(state),
    total: FLOW_NODES.length,
    approve,
    ops: FLOW_CARD_QUERIES,
    source: QA_COPY.flowSource,
  };
}

const NODE_LABEL: Readonly<Record<NodeStatus, string>> = { done: '已完成', doing: '进行中', todo: '待处理', reject: '已驳回' };
const NODE_DOT: Readonly<Record<NodeStatus, string>> = { done: '✓', doing: '●', todo: '', reject: '✗' };
const STAGE_LABEL: Readonly<Record<NodeStatus, string>> = { done: '已完成', doing: '进行中', todo: '待处理', reject: '有驳回' };

/** 阶段状态，与原型 stageStat 同序判定：有驳回即驳回，其次看进行中，全部完成才算完成。 */
function stageStatus(statuses: Readonly<Record<string, NodeStatus>>, stage: FlowStage): NodeStatus {
  const nodes = FLOW_NODES.filter((node) => node.stage === stage);
  if (nodes.some((node) => statuses[node.id] === 'reject')) return 'reject';
  if (nodes.some((node) => statuses[node.id] === 'doing')) return 'doing';
  return nodes.every((node) => statuses[node.id] === 'done') ? 'done' : 'todo';
}

/** 进度卡里的一个环节行。 */
export interface FlowNodeCopy {
  readonly id: string;
  readonly name: string;
  readonly status: NodeStatus;
  /** 状态圆点里的字符：完成 ✓、进行中 ●、驳回 ✗，未开始为空。 */
  readonly dot: string;
  readonly who: string;
  readonly time: string;
  readonly statusLabel: string;
  readonly parallel: boolean;
}

export interface FlowStageCopy {
  readonly key: FlowStage;
  readonly icon: string;
  readonly label: string;
  readonly status: NodeStatus;
  readonly statusLabel: string;
  readonly highlighted: boolean;
  readonly nodes: readonly FlowNodeCopy[];
}

/** 全流程进度卡的全部文字（原型 flowCardHTML）：对话里的进度卡与全流程弹窗共用。 */
export interface FlowCardCopy {
  readonly title: string;
  readonly badge: string;
  readonly caseTitle: string;
  readonly caseId: string;
  readonly product: string;
  readonly prov: string;
  readonly applicant: string;
  readonly percent: number;
  readonly doneCount: number;
  readonly total: number;
  readonly stat: readonly string[];
  /** 顶部阶段条：圆点与阶段名；未开始的阶段圆点是序号。 */
  readonly steps: readonly { readonly key: FlowStage; readonly status: NodeStatus; readonly dot: string; readonly label: string }[];
  readonly stages: readonly FlowStageCopy[];
  /** 「查看当前环节并处理」要去处理的环节（原型 curBtn）。 */
  readonly currentId: string;
  readonly ops: readonly FlowCardOp[];
  readonly source: string;
}

/** 阶段高亮的类名：原型的 .qf-stage.hl，样式在 shell.css 里。 */
export function stageClassName(stage: FlowStageCopy): string {
  return `qf-stage${stage.highlighted ? ' hl' : ''}`;
}

/** highlight 是点选高亮的阶段（原型 QF_STAGE_HL）；没有则为 null。 */
export function flowCardCopy(state: FlowState, flowCase: FlowCase, highlight: string | null): FlowCardCopy {
  const statusOf = (node: FlowNode): NodeStatus => state.statuses[node.id] ?? 'todo';
  const statuses = FLOW_NODES.map(statusOf);
  const count = (status: NodeStatus): number => statuses.filter((item) => item === status).length;
  const done = count('done');
  const doing = count('doing');
  const rejected = count('reject');
  // 原型的 cn：第一个进行中的环节，没有就看当前环节（驳回后停在原环节，徽标不带「处理中」）。
  const current = FLOW_NODES.find((node) => statusOf(node) === 'doing') ?? FLOW_NODES.find((node) => node.id === state.current);
  const stages: readonly FlowStageCopy[] = FLOW_STAGES.map((stage, index) => {
    const status = stageStatus(state.statuses, stage.key);
    return {
      key: stage.key, icon: stage.icon, label: `${index + 1}. ${stage.name}`, status, statusLabel: STAGE_LABEL[status], highlighted: highlight === stage.key,
      nodes: FLOW_NODES.filter((node) => node.stage === stage.key).map((node) => {
        const nodeStatus = statusOf(node);
        return {
          id: node.id, name: node.name, status: nodeStatus, dot: NODE_DOT[nodeStatus], who: node.owner, time: state.times[node.id] ?? '',
          statusLabel: NODE_LABEL[nodeStatus], parallel: PARALLEL_NODES.includes(node.id),
        };
      }),
    };
  });
  return {
    title: QA_COPY.queryTitle,
    badge: current === undefined ? '—' : `${current.name}${statusOf(current) === 'doing' ? ' · 处理中' : ''}`,
    caseTitle: flowCase.title,
    caseId: flowCase.id,
    product: flowCase.product,
    prov: flowCase.prov,
    applicant: '王*一',
    percent: flowPercent(state),
    doneCount: flowDoneCount(state),
    total: FLOW_NODES.length,
    stat: QA_COPY.flowStat(done, doing, FLOW_NODES.length - done - doing - rejected, rejected),
    steps: stages.map(({ key, status, label }, index) => ({ key, status, dot: status === 'todo' ? String(index + 1) : NODE_DOT[status], label })),
    stages,
    currentId: current === undefined ? state.current : current.id,
    ops: [{ label: '查看当前环节并处理 →', primary: true }, { label: '弹窗展示全流程', primary: false }],
    source: QA_COPY.progressCardSource,
  };
}

/** 全流程弹窗的副标题（原型 openFlowPop）：产品名 · 整体进度 · 当前环节。 */
export function flowPopupSub(state: FlowState, flowCase: FlowCase): string {
  const current = FLOW_NODES.find((node) => node.id === state.current);
  return `${flowCase.product} · 整体进度 ${flowPercent(state)}% · 当前：${current?.name ?? '—'}`;
}
