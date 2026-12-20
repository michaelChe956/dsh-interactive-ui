import { describe, expect, it } from 'vitest';
import { getCase } from '../data/bundles.js';
import type { CheckLine } from '../data/checks.js';
import { COPY } from '../data/copy.js';
import { getTemplate, TEMPLATE_KEYS } from '../data/templates.js';

const addon = { icon: '➕', name: '新增叠加包' };

describe('填单原型文案', () => {
  it('按模板顺序显示九类选择项，副行只显示单号前六位', () => {
    const options = TEMPLATE_KEYS.map(key => COPY.ra.option(getTemplate(key), getCase(key).info));
    expect(options.map(option => option.subtitle)).toEqual([
      '📂 GGX202… · 广西 · 5份附件',
      '📂 GXZ202… · 西藏 · 3份附件',
      '📂 GHN202… · 湖南 · 3份附件',
      '📂 GXJ202… · 新疆 · 5份附件',
      '📂 GAH202… · 安徽 · 3份附件',
      '📂 GAH202… · 安徽 · 3份附件',
      '📂 GXZ202… · 西藏 · 3份附件',
      '📂 GGS202… · — · 2份附件',
      '📂 GBJ202… · 北京 · 1份附件',
    ]);
    expect(options.map(option => `${option.icon} ${option.name}`)).toEqual([
      '📋 新增基础套餐', '➕ 新增叠加包', '💡 新增权益及创新产品', '🧩 新增已审批资费产品组合',
      '💳 新增营销活动（金融合约）', '💰 新增营销活动（资费非金融）',
      '🎈 新增营销活动（赠业务）', '🏷 新增营销活动（折扣）', '✏️ 修改单',
    ]);
  });

  it('保留类专属预检及重新预检的标点、前缀和空白', () => {
    const { preflight } = COPY;
    const format = ({ status, text }: CheckLine) => preflight.line(status, text);
    expect(getTemplate('basic').checks.map(format)).toEqual([
      '✗ 必填项缺失：产品期限为空，工单标题/附件待补充',
      '! 产品期限不能为空（系统提示）',
      '! 收入分摊规则未选择，影响结算口径',
      '✓ 申请类型(新增)与业务组合标识一致',
      '✓ 四个套餐表头字段按业务类型分别展开',
    ]);
    expect(format(preflight.risk({ risk: '中', issue: '演示材料待核对。' }))).toBe('! 案例实际问题：演示材料待核对。');
    expect(format(preflight.risk({ risk: '高', issue: '演示阻断。' }))).toBe('✗ 案例实际问题：演示阻断。');
    expect(format(preflight.risk({ risk: '低', issue: '演示提示。' }))).toBe('✓ 案例实际问题：演示提示。');
    expect(format(preflight.recheck(0))).toBe('! 尚未人工修正字段，当前为 AI 初检结论');
    expect(format(preflight.recheck(2))).toBe('✓ 已按当前 2 项人工修正字段重新预检（演示）');
  });

  it('按原型顺序展示回执七格及三个高亮值', () => {
    expect(COPY.rd.cells('submitted', {
      id: 'DEMO-0001', name: addon.name, submittedAt: '12/18 14:20', attachmentCount: 3,
    })).toEqual([
      { label: '单号', value: 'DEMO-0001', highlight: true },
      { label: '单据名称', value: '新增叠加包', highlight: false },
      { label: '发起人', value: '王*一（已脱敏）', highlight: false },
      { label: '下一步审批人', value: '张*一（已脱敏）', highlight: true },
      { label: '当前进度', value: '已提交 · 待部门领导审批', highlight: true },
      { label: '提交时间', value: '12/18 14:20', highlight: false },
      { label: '附件', value: '3 份', highlight: false },
    ]);
    expect(COPY.rd.meta(addon, 0)).toBe('➕ 新增叠加包 · 按 AI 原值提交 · 数据已脱敏');
    expect(COPY.rd.meta(addon, 2)).toBe('➕ 新增叠加包 · 含 2 项人工修正 · 数据已脱敏');
  });

  it('按回执三态显示徽标、进度和动作，有审批时间时才插入分隔符', () => {
    const { states, progress, cells } = COPY.rd;
    expect(states.submitted.badge).toBe('已提交');
    expect(states.pass.badge).toBe('审批通过');
    expect(states.reject.badge).toBe('已驳回');
    expect(progress('submitted', 4)).toBe('整体进度 4%（已提交 · 待部门领导审批）');
    expect(progress('pass', 8)).toBe('整体进度 8%（部门领导已通过 · 待客服风险审批）');
    expect(progress('reject', 4)).toBe('整体进度 4%（已驳回 · 待重新提交）');
    expect(states.submitted.approval()).toBe('👔 下一步：部门领导审批（张*一）— AI 将引导你逐步完成审批');
    expect(states.pass.approval('12/18 14:23')).toBe('✓ 部门领导审批已通过 · 12/18 14:23，下一步：客服风险审批（张*一）');
    expect(states.pass.approval()).toBe('✓ 部门领导审批已通过，下一步：客服风险审批（张*一）');
    expect(states.reject.approval('12/18 14:26')).toBe('✗ 审批单已驳回 · 12/18 14:26，发起人可修改后重新提交');
    expect(states.reject.approval()).toBe('✗ 审批单已驳回，发起人可修改后重新提交');
    expect(states.submitted.actions).toEqual([{ action: 'leader', label: '开始处理部门领导审批 →' }]);
    expect(states.pass.actions).toEqual([{ action: 'risk', label: '开始客服风险审批 →' }, { action: 'progress', label: '查看进度' }]);
    expect(states.reject.actions).toEqual([{ action: 'resubmit', label: '↺ 重新提交审批' }]);
    expect(cells('pass', {
      id: 'DEMO-0001', name: addon.name, submittedAt: '12/18 14:20', decisionAt: '12/18 14:23', attachmentCount: 3,
    }).slice(4, 6)).toEqual([
      { label: '当前进度', value: '部门领导已通过 · 待客服风险审批', highlight: true },
      { label: '提交时间', value: '12/18 14:23', highlight: false },
    ]);
  });

  it('将动态内容作为文本，保留案例、字段组和计分行的展示分段', () => {
    const type = { icon: '➕', name: '<b>演示名称</b>' };
    expect(COPY.ra.intro).toEqual([
      '已挂载 ', { kind: 'strong', text: '智能填单' }, ' 技能。系统支持 ', { kind: 'strong', text: '9 类单据' },
      '，请先选择单据类型（AI 也可根据文档自动识别）：',
    ]);
    expect(COPY.rb.intro(type)).toEqual([
      '已选择 ', { kind: 'strong', text: '➕ <b>演示名称</b>' }, ' 模板，将套用该审批单专属字段，并载入对应案例文档包。',
    ]);
    expect(COPY.rb.caseDetails({ title: '演示案例', files: ['示例<1>.pdf', '示例2.pdf'] })).toEqual([
      '📂 案例：演示案例', '📎 2 份附件：示例<1>.pdf、示例2.pdf',
    ]);
    expect(COPY.rc.caseMeta({ id: 'DEMO-01', prov: '—', applicant: '演*员' })).toEqual([
      '工单号 ', { kind: 'code', text: 'DEMO-01' }, ' · — · 申请人 演*员',
    ]);
    expect(COPY.rc.fullscreen.caseMeta({ id: 'DEMO-01', prov: '—', applicant: '演*员' })).toEqual([
      ['工单号 ', { kind: 'code', text: 'DEMO-01' }, ' · —'], '申请人 演*员',
    ]);
    expect(COPY.rc.fullscreen.groupTitle(1, '基本信息')).toBe('01 基本信息');
    expect(COPY.rc.conclusion(68, '需要补齐附件')).toEqual([
      '得分 ', { kind: 'strong', text: '68 分' }, '，需要补齐附件。是否确认提交？',
    ]);
  });

  it('区分宿主的选择、两种上传气泡和三种加载文案', () => {
    const { host } = COPY;
    expect(host.pickType(addon)).toBe('选择单据类型：➕ 新增叠加包');
    expect(host.uploadSample('新增叠加包-申请单')).toBe('📤 上传文档：新增叠加包-申请单');
    expect(host.recognizing).toEqual([{ kind: 'loading' }, ' AI 正在识别文档类型…']);
    expect(host.recognized(addon)).toEqual([
      '🤖 已识别为 ', { kind: 'strong', text: '➕ 新增叠加包' }, '（置信度 96%），自动匹配对应字段模板与预检规则。',
    ]);
    expect(host.uploadCase('演示案例')).toBe('📤 已上传案例文档包：演示案例');
    expect(host.parsing(3)).toEqual([{ kind: 'loading' }, ' 正在解析 3 份案例附件并提取字段…']);
    expect(host.submit(addon.name)).toBe('确认提交 新增叠加包');
    expect(host.submitting).toEqual([{ kind: 'loading' }, ' 审批单提交中…']);
    expect(host.submitted(0)).toBe('草稿已提交（演示）· 已转配置校验待办');
    expect(host.submitted(2)).toBe('草稿已提交（演示）· 含 2 项人工修正 · 已转配置校验待办');
    expect(host.rechecked(0)).toBe('当前无人工修正，展示 AI 初检结论');
    expect(host.rechecked(2)).toBe('已按人工修正重新预检');
  });

  it('仅为场景地图入口提供组合说明，并省去没有能力的分组', () => {
    const { entry } = COPY;
    expect(entry.startCase).toBe('我要处理一个产品资费审批单，请帮我用智能填单和材料预检能力。');
    expect(entry.scene.question('产品', '智能填单')).toBe('产品域：智能填单，请给出分析。');
    expect(entry.scene.compose('产品', '智能填单', {
      expert: [{ icon: '👤', name: '演示专家' }, { icon: '👤', name: '第二个演示专家' }],
      skill: [{ icon: '🧰', name: '演示技能' }],
      connector: [],
    })).toEqual({
      title: '🎯 场景：产品 · 智能填单',
      hint: '本场景由以下能力组合实现（可点 ＋ 自行调整）',
      groups: [
        { kind: 'expert', label: '专家', text: '👤 演示专家、👤 第二个演示专家' },
        { kind: 'skill', label: '技能', text: '🧰 演示技能' },
      ],
    });
  });
});
