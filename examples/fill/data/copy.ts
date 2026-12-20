import type { CaseInfo } from './cases.js';
import type { CheckLine, FieldStatus } from './checks.js';
import type { Template } from './templates.js';

/** 只允许纯文本和以下固定展示语义；动态值始终作为文本子节点。 */
export type CopySegment = string | { readonly kind: 'strong' | 'code'; readonly text: string } | { readonly kind: 'loading' };
type CopyLine = readonly CopySegment[];
type TypeLabel = Pick<Template, 'icon' | 'name'>;

const strong = (text: string) => ({ kind: 'strong', text }) as const;
const loading = { kind: 'loading' } as const;
const typeLabel = ({ icon, name }: TypeLabel) => `${icon} ${name}`;

const checkPrefix = { ok: '✓', warn: '!', err: '✗' } as const satisfies Record<FieldStatus, string>;
const riskStatus = { 高: 'err', 中: 'warn', 低: 'ok' } as const satisfies Record<CaseInfo['risk'], FieldStatus>;
const checkLine = (status: FieldStatus, text: string) => `${checkPrefix[status]} ${text}`;

const maskedApplicant = '王*一';
const maskedApprover = '张*一';
const approvalTime = (time?: string | null) => time ? ` · ${time}` : '';
const receiptStates = {
  submitted: {
    badge: '已提交',
    progress: '已提交 · 待部门领导审批',
    approval: () => `👔 下一步：部门领导审批（${maskedApprover}）— AI 将引导你逐步完成审批`,
    actions: [{ action: 'leader', label: '开始处理部门领导审批 →' }],
  },
  // 通过、驳回均取自原型源码，本任务未浏览器实测。
  pass: {
    badge: '审批通过',
    progress: '部门领导已通过 · 待客服风险审批',
    approval: (time?: string | null) => `✓ 部门领导审批已通过${approvalTime(time)}，下一步：客服风险审批（${maskedApprover}）`,
    actions: [{ action: 'risk', label: '开始客服风险审批 →' }, { action: 'progress', label: '查看进度' }],
  },
  reject: {
    badge: '已驳回',
    progress: '已驳回 · 待重新提交',
    approval: (time?: string | null) => `✗ 审批单已驳回${approvalTime(time)}，发起人可修改后重新提交`,
    actions: [{ action: 'resubmit', label: '↺ 重新提交审批' }],
  },
} as const;
export type ReceiptState = keyof typeof receiptStates;

interface ReceiptDetails {
  readonly id: string;
  readonly name: string;
  readonly submittedAt: string;
  readonly decisionAt?: string | null;
  readonly attachmentCount: number;
}

const capabilityLabels = { expert: '专家', skill: '技能', connector: '连接器' } as const;
type CapabilityKind = keyof typeof capabilityLabels;
type SceneCapabilities = Readonly<Record<CapabilityKind, readonly TypeLabel[]>>;

/** 只固化展示规则；业务单号、案例详情及附件由调用方传入。 */
export const COPY = {
  ra: {
    intro: ['已挂载 ', strong('智能填单'), ' 技能。系统支持 ', strong('9 类单据'), '，请先选择单据类型（AI 也可根据文档自动识别）：'] satisfies CopyLine,
    option: ({ icon, name }: TypeLabel, { id, prov, files }: Pick<CaseInfo, 'id' | 'prov' | 'files'>) => ({
      icon, name, subtitle: `📂 ${id.slice(0, 6)}… · ${prov} · ${files.length}份附件`,
    }),
    hint: '不确定的话，直接上传文档，AI 会自动判断类型并匹配对应模板 →',
    autoUpload: '✨ AI 自动识别并上传',
  },
  rb: {
    intro: (type: TypeLabel): CopyLine => ['已选择 ', strong(typeLabel(type)), ' 模板，将套用该审批单专属字段，并载入对应案例文档包。'],
    caseDetails: ({ title, files }: Pick<CaseInfo, 'title' | 'files'>) => [
      `📂 案例：${title}`, `📎 ${files.length} 份附件：${files.join('、')}`,
    ] as const,
    upload: '📤 模拟上传该案例文档包',
  },
  rc: {
    intro: (type: TypeLabel): CopyLine => [
      strong('✅ 案例文档解析完成'), '，已识别为 ', strong(typeLabel(type)), ' 场景，套用对应审批单模板并自动填入字段（数据已脱敏）：',
    ],
    caseTitle: (title: string) => `📂 本场景案例：${title}`,
    caseMeta: ({ id, prov, applicant }: Pick<CaseInfo, 'id' | 'prov' | 'applicant'>): CopyLine => [
      '工单号 ', { kind: 'code', text: id }, ` · ${prov} · 申请人 ${applicant}`,
    ],
    casePerspective: (note: string) => `🎯 本单据类型视角：${note}`,
    file: (name: string) => `📎 ${name}`,
    draftTitle: (name: string, count: number) => `📝 ${name} · AI 自动填写草稿（${count} 项字段）`,
    editCount: (count: number) => `已人工修改 ${count} 项`,
    editHint: '✎ 点击字段值可直接修改',
    groupCount: (count: number) => `${count} 项`,
    emptyValue: '—',
    editedSuffix: ' ✎ 已改',
    resetField: { label: '↺', title: '还原 AI 原值' },
    openFullscreen: (count: number) => `⤢ 打开全屏核对视图（${count} 项字段 · 更宽更多列）`,
    preflightTitle: (name: string) => strong(`🔍 实时预检结果（${name}专属规则）：`),
    conclusion: (score: number, verdict: string): CopyLine => ['得分 ', strong(`${score} 分`), `，${verdict}。是否确认提交？`],
    confirm: '确认提交',
    continueEditing: '继续编辑（打开全屏视图）→',
    source: (title: string, count: number) => `📎 数据来源：${title} · ${count} 份案例附件 · 产品资费库｜结论为 AI 建议，需人工确认`,
    fullscreen: {
      title: (name: string) => `${name} · 全屏核对`,
      meta: ({ id, prov, title }: Pick<CaseInfo, 'id' | 'prov' | 'title'>) => `工单 ${id} · ${prov} · ${title}`,
      fieldCount: (groups: number, fields: number) => `共 ${groups} 组 / ${fields} 项字段`,
      score: (score: number) => `预检 ${score} 分`,
      close: { label: '✕', title: '关闭' },
      legend: { ok: 'AI 高置信已填', warn: '待你确认', err: '需补填 / 阻断项' },
      legendHint: '字段按屏宽自动横向排布（每行约 6 项）· 悬停看全文 · 数据已脱敏',
      groupTitle: (ordinal: number, name: string) => `${String(ordinal).padStart(2, '0')} ${name}`,
      caseTitle: '📂 本场景案例',
      caseMeta: ({ id, prov, applicant }: Pick<CaseInfo, 'id' | 'prov' | 'applicant'>): readonly [CopyLine, string] => [
        ['工单号 ', { kind: 'code', text: id }, ` · ${prov}`], `申请人 ${applicant}`,
      ],
      casePerspective: (note: string) => `🎯 ${note}`,
      extrasTitle: strong('案例补充信息（未直接映射字段）：'),
      extra: (key: string, value: string) => `${key}：${value}`,
      preflightTitle: '🔍 实时预检',
      recheck: '↻ 重新预检',
      footerNote: '以上结论均为 AI 建议，执行需人工确认',
      resetAll: '↺ 还原全部',
      returnToChat: '返回对话',
      confirm: '✓ 确认提交',
    },
  },
  preflight: {
    prefix: checkPrefix,
    line: checkLine,
    risk: ({ risk, issue }: Pick<CaseInfo, 'risk' | 'issue'>): CheckLine => ({
      status: riskStatus[risk], text: `案例实际问题：${issue}`,
    }),
    recheck: (count: number): CheckLine => count ? {
      status: 'ok', text: `已按当前 ${count} 项人工修正字段重新预检（演示）`,
    } : { status: 'warn', text: '尚未人工修正字段，当前为 AI 初检结论' },
  },
  rd: {
    icon: '📤',
    heading: '审批单提交成功',
    meta: (type: TypeLabel, edits: number) => `${typeLabel(type)} · ${edits ? `含 ${edits} 项人工修正` : '按 AI 原值提交'} · 数据已脱敏`,
    states: receiptStates,
    cells: (state: ReceiptState, details: ReceiptDetails) => [
      { label: '单号', value: details.id, highlight: true },
      { label: '单据名称', value: details.name, highlight: false },
      { label: '发起人', value: `${maskedApplicant}（已脱敏）`, highlight: false },
      { label: '下一步审批人', value: `${maskedApprover}（已脱敏）`, highlight: true },
      { label: '当前进度', value: receiptStates[state].progress, highlight: true },
      { label: '提交时间', value: details.decisionAt || details.submittedAt, highlight: false },
      { label: '附件', value: `${details.attachmentCount} 份`, highlight: false },
    ] as const,
    progress: (state: ReceiptState, percent: number) => `整体进度 ${percent}%（${receiptStates[state].progress}）`,
    queryProgress: '查看该单全流程进度 →',
    openProgress: '打开全流程弹窗',
    source: '📎 工单系统 · 智能填单技能｜结论为 AI 建议，需人工确认',
  },
  host: {
    pickType: (type: TypeLabel) => `选择单据类型：${typeLabel(type)}`,
    uploadSample: (sample: string) => `📤 上传文档：${sample}`,
    recognizing: [loading, ' AI 正在识别文档类型…'] satisfies CopyLine,
    recognized: (type: TypeLabel): CopyLine => [
      '🤖 已识别为 ', strong(typeLabel(type)), '（置信度 96%），自动匹配对应字段模板与预检规则。',
    ],
    uploadCase: (title: string) => `📤 已上传案例文档包：${title}`,
    parsing: (count: number): CopyLine => [loading, ` 正在解析 ${count} 份案例附件并提取字段…`],
    submit: (name: string) => `确认提交 ${name}`,
    submitting: [loading, ' 审批单提交中…'] satisfies CopyLine,
    submitted: (edits: number) => `草稿已提交（演示）· ${edits ? `含 ${edits} 项人工修正 · ` : ''}已转配置校验待办`,
    restored: '已还原全部 AI 原始值',
    rechecked: (edits: number) => edits ? '已按人工修正重新预检' : '当前无人工修正，展示 AI 初检结论',
    approvalResult: {
      pass: { bubble: '部门领导审批通过', toast: '部门领导审批已通过，已转客服风险审批' },
      reject: { bubble: '驳回审批单', toast: '审批单已驳回' },
      resubmit: { bubble: '重新提交审批单', toast: '已重新提交 · 待部门领导审批' },
    },
  },
  entry: {
    startCase: '我要处理一个产品资费审批单，请帮我用智能填单和材料预检能力。',
    // 场景地图组合块取自原型源码，本任务未浏览器实测。
    scene: {
      question: (domain: string, scene: string) => `${domain}域：${scene}，请给出分析。`,
      compose: (domain: string, scene: string, capabilities: SceneCapabilities) => ({
        title: `🎯 场景：${domain} · ${scene}`,
        hint: '本场景由以下能力组合实现（可点 ＋ 自行调整）',
        groups: (['expert', 'skill', 'connector'] as const).flatMap(kind => {
          const items = capabilities[kind];
          return items.length ? [{ kind, label: capabilityLabels[kind], text: items.map(typeLabel).join('、') }] : [];
        }),
      }),
    },
  },
} as const;
