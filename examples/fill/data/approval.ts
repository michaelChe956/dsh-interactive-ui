/**
 * 审批问答与流程卡片的演示数据。
 *
 * 只保留从回执进入部门领导审批（A1）、客服风险审批（A2）并回到原回执所需的节点与问答脚本；
 * 文案取自原型 QSCRIPTS.A1/A2 与 FLOW_* 常量。流程节点名是通用环节名，不含业务数据。
 */
export interface FlowNode {
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly owner: string;
}

/** 全流程节点总数决定整体进度：pct = round((已完成 + 进行中 × 0.5) / 总数 × 100)。 */
export const FLOW_NODES: readonly FlowNode[] = [
  { id: 'A1', name: '部门领导审批', icon: '👔', owner: '张*一' },
  { id: 'A2', name: '客服风险审批', icon: '⚖️', owner: '张*一' },
  { id: 'B0', name: '评估分配', icon: '🧭', owner: '李*一' },
  { id: 'B1', name: '资费配置', icon: '💰', owner: '李*一' },
  { id: 'B2', name: '产品配置', icon: '📦', owner: '李*一' },
  { id: 'B3', name: '短信配置', icon: '💬', owner: '李*一' },
  { id: 'B4', name: '商品配置', icon: '🛍', owner: '李*一' },
  { id: 'B5', name: '分摊配置', icon: '📊', owner: '李*一' },
  { id: 'B6', name: '收管配置', icon: '🗂', owner: '李*一' },
  { id: 'B7', name: '信息化审核调度', icon: '🔀', owner: '信息化发起人（王*一）' },
  { id: 'C1', name: '备案公示', icon: '📢', owner: '业务发起人（王*一）' },
  { id: 'D1', name: '验证', icon: '🔬', owner: '业务发起人（王*一）' },
  { id: 'E1', name: '商用赋权', icon: '🔑', owner: '业务发起人（王*一）' },
  { id: 'F1', name: '发起人确认', icon: '✅', owner: '业务发起人（王*一）' },
];

/** 串行依赖：审批两关依次流转，其余节点在示例里只用于计数与进度卡。 */
const FLOW_EDGES: Readonly<Record<string, readonly string[]>> = {
  A1: ['A2'], A2: ['B0'], B0: ['B1'], B1: ['B2', 'B6'], B2: ['B3', 'B4', 'B5'],
  B3: ['B7'], B4: ['B7'], B5: ['B7'], B6: ['B7'], B7: ['C1'], C1: ['D1'], D1: ['E1'], E1: ['F1'], F1: [],
};

export type NodeStatus = 'doing' | 'done' | 'reject' | 'todo';

/** 流程引擎的演示状态：提交后 A1 进行中、其余待处理。 */
export interface FlowState {
  readonly statuses: Readonly<Record<string, NodeStatus>>;
  /** 当前进行中的节点；没有则为空串。 */
  readonly current: string;
}

export function initialFlowState(): FlowState {
  return {
    statuses: Object.fromEntries(FLOW_NODES.map((node, index) => [node.id, index === 0 ? 'doing' : 'todo'])) as Record<string, NodeStatus>,
    current: 'A1',
  };
}

/** 节点处理：通过则本节点完成并按依赖激活后继；驳回则本节点标记驳回。 */
export function actOnNode(state: FlowState, nodeId: string, operation: 'next' | 'reject'): FlowState {
  const statuses: Record<string, NodeStatus> = { ...state.statuses };
  if (operation === 'reject') {
    statuses[nodeId] = 'reject';
    return { statuses, current: '' };
  }
  statuses[nodeId] = 'done';
  const predecessors = (candidate: string): string[] =>
    Object.keys(FLOW_EDGES).filter((source) => FLOW_EDGES[source]?.includes(candidate));
  const activated: string[] = [];
  for (const successor of FLOW_EDGES[nodeId] ?? []) {
    if (statuses[successor] !== 'todo') continue;
    const settled = predecessors(successor).every((id) => statuses[id] === 'done');
    if (settled && !activated.includes(successor)) {
      statuses[successor] = 'doing';
      activated.push(successor);
    }
  }
  return { statuses, current: activated[0] ?? '' };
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
  /** 全流程弹窗的标题与副标题。 */
  flowPopupTitle: '产品/资费全流程跟踪',
  flowPopupSub: ' · 端到端闭环',
  flowCurrent: ' · 处理中',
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

/** 环节流转卡：与提交回执同一套结构的简化版，文案规则取自原型 flowActionCardHTML。 */
export function flowActionCopy(state: FlowState, nodeId: string, operation: 'next' | 'reject') {
  const node = FLOW_NODES.find((item) => item.id === nodeId)!;
  const current = state.current ? FLOW_NODES.find((item) => item.id === state.current) : undefined;
  const rejected = operation === 'reject';
  return {
    icon: rejected ? '⛔' : '✅',
    title: rejected ? `${node.name}已驳回` : `${node.name}已完成并流转`,
    badge: rejected ? '已驳回' : '已流转',
    stepLabel: `环节 ${node.id} · 人工确认执行 · 数据已脱敏`,
    approverLabel: '审批人',
    approver: node.owner,
    progress: rejected
      ? `${node.name} · 待重新处理`
      : current
        ? `${current.name}（处理中）`
        : '全流程待流转',
    percent: flowPercent(state),
    doneCount: flowDoneCount(state),
    total: FLOW_NODES.length,
    approveText: rejected
      ? `✗ ${node.name} 已驳回，可重新处理`
      : current
        ? `👉 下一步：${current.name}（${current.owner}）— AI 将引导你逐步完成审批`
        : `🏁 全流程已处理完毕，可查看完整流转记录`,
    approveAction: rejected
      ? `↺ 重新处理${node.name} →`
      : current
        ? `开始${current.name} →`
        : '查看全流程进度 →',
  };
}
