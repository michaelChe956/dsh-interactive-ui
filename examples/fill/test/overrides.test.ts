import { describe, expect, it } from 'vitest';
import { getCase, getFlowCase } from '../data/bundles.js';
import { applyCase, listExtras } from '../data/cases.js';
import { getTemplate, TEMPLATE_KEYS, type TemplateKey } from '../data/templates.js';

// 组大小来自字段索引；覆盖位置由外部 HTML 的 doFill 独立执行后与分册核对。
const groupSizes = {
  basic: [6, 10, 16, 15, 11, 7, 14, 25, 14, 1, 3, 1],
  addon: [6, 10, 10, 15, 6, 14, 3, 1, 2, 1],
  rights: [6, 10, 13, 9, 16, 14, 3, 1, 2, 2],
  combo: [6, 9, 11, 7, 2, 1],
  fin: [6, 10, 11, 16, 2, 3, 1, 3, 2],
  fee: [6, 9, 10, 11, 2, 3, 1, 3, 2],
  giftbiz: [6, 9, 10, 11, 2, 3, 1, 3, 2],
  discount: [6, 9, 10, 9, 15, 3, 1, 3, 2],
  modify: [6, 13, 1, 1, 1],
} satisfies Record<TemplateKey, number[]>;

const changedPositions = {
  basic: ['01.02', '01.06', '02.01', '03.03', '04.01', '04.02', '07.01', '09.01'],
  addon: ['01.02', '01.06', '02.01', '02.06', '03.01', '03.02', '03.03', '03.10'],
  rights: ['01.02', '01.06', '02.01', '03.01', '03.02', '03.10'],
  combo: ['01.02', '01.06', '02.01'],
  fin: ['01.02', '01.06', '02.01', '03.01', '03.02', '03.10'],
  fee: ['01.02', '01.06', '02.01', '03.01', '03.02', '03.09'],
  giftbiz: ['01.02', '01.06', '02.01', '02.06', '04.01'],
  discount: ['01.06', '02.01', '05.05'],
  modify: ['01.02', '02.01', '02.05', '02.06', '02.07'],
} satisfies Record<TemplateKey, string[]>;

const remaining = {
  basic: [['04.05', '', 'err'], ['12.01', '已上传 2 份', 'warn']],
  addon: [['09.01', '已上传 2 份', 'warn'], ['09.02', '未上传', 'err']],
  rights: [['09.01', '已上传 2 份', 'warn'], ['09.02', '未上传', 'err']],
  combo: [['05.01', '已上传 2 份', 'warn'], ['05.02', '未上传', 'err']],
  fin: [['08.01', '已上传 2 份', 'warn'], ['08.02', '未上传', 'err'], ['08.03', '未上传', 'err']],
  fee: [['08.01', '已上传 2 份', 'warn'], ['08.02', '未上传', 'err'], ['08.03', '未上传', 'err']],
  giftbiz: [['08.01', '已上传 2 份', 'warn'], ['08.02', '未上传', 'err'], ['08.03', '未上传', 'err']],
  discount: [['08.01', '已上传 2 份', 'warn'], ['08.02', '未上传', 'err'], ['08.03', '未上传', 'err']],
  modify: [['04.01', '已上传 2 份', 'warn']],
} satisfies Record<TemplateKey, string[][]>;

const extras = {
  basic: ['月固定费用', '国内语音', '国内流量', '副卡', '5G速率', '套外计费', '流量封顶', '预存款', '收入分摊'],
  addon: ['特殊标识', '政策依据', '成本测算'],
  rights: ['资费', '成本测算', '权益内容'],
  combo: ['项目名称', '产品范围', '月租', '资费内容描述', '产品有效期', '政企专属备注', '互斥关系', '生效方式'],
  fin: ['名单单位', '资费档位', '成本测算'],
  fee: ['名单单位', '资费档位', '成本测算'],
  giftbiz: ['产品名称', '产品范围', '特殊标识', '政策依据', '成本测算'],
  discount: ['产品名称', '产品范围', '资费档位', '收入分摊', '效益测算'],
  modify: ['修改内容', '配置单版本'],
} satisfies Record<TemplateKey, string[]>;

const caseSummary = {
  basic: ['guangxi', '高', 5, 64, 5],
  addon: ['xizang', '中', 3, 68, 5],
  rights: ['hunan', '中', 3, 68, 5],
  combo: ['xinjiang', '高', 5, 70, 4],
  fin: ['anhui', '中', 3, 66, 4],
  fee: ['anhui', '中', 3, 68, 4],
  giftbiz: ['xizang', '中', 3, 68, 4],
  discount: ['liuliangwang', '中', 2, 68, 4],
  modify: ['beijing', '低', 1, 72, 4],
} satisfies Record<TemplateKey, [string, string, number, number, number]>;

const keys = Object.keys(groupSizes) as TemplateKey[];

function resolvedRows(key: TemplateKey) {
  return applyCase(getTemplate(key), getCase(key).info);
}

describe('九类智能填单夹具', () => {
  it('保留字段索引中的九类顺序、79 组、531 项及同名字段的独立位置', () => {
    expect(TEMPLATE_KEYS).toEqual(keys);
    const templates = keys.map((key) => getTemplate(key));
    const groups = templates.flatMap((template) => template.groups);
    const fields = groups.flatMap((group) => group.rows);
    expect(groups).toHaveLength(79);
    expect(fields).toHaveLength(531);
    expect(new Set(fields.map((row) => row.key)).size).toBe(531);
    for (const template of templates) {
      expect(template.groups.map((group) => group.rows.length)).toEqual(groupSizes[template.key]);
    }
    expect(resolvedRows('basic').filter((row) => row.label === '业务类型').map((row) => row.key))
      .toEqual(['basic.07.01', 'basic.08.01', 'basic.09.01']);
    expect(resolvedRows('basic').filter((row) => /^业务类型(?:（|$)/.test(row.label))
      .map(({ key, label, value }) => [key, label, value])).toEqual([
      ['basic.03.03', '业务类型（表格表头：移网）', '融合'],
      ['basic.07.01', '业务类型', '融合'],
      ['basic.08.01', '业务类型', '融合'],
      ['basic.09.01', '业务类型', '融合'],
    ]);
  });

  it.each(keys)('%s 只覆盖原型实际变化的位置，并保留未命中的标记和补充信息', (key) => {
    const template = getTemplate(key);
    const { bundle, info } = getCase(key);
    const before = template.groups.flatMap((group) => group.rows);
    const after = applyCase(template, info);
    expect([bundle.case, info.risk, info.files.length, template.score, template.checks.length])
      .toEqual(caseSummary[key]);
    expect(after.map((row) => row.key)).toEqual(before.map((row) => row.key));
    expect(after.filter((row, i) => row.value !== before[i]?.value || row.status !== before[i]?.status)
      .map((row) => row.key)).toEqual(changedPositions[key].map((position) => `${key}.${position}`));
    expect(after.filter((row) => row.status !== 'ok').map(({ key, value, status }) => [key, value, status]))
      .toEqual(remaining[key].map(([position, value, status]) => [`${key}.${position}`, value, status]));
    expect(listExtras(template, info)).toEqual(extras[key]);
  });

  it('保留折扣的重名单位和金融合约的非金融覆盖结果', () => {
    expect(resolvedRows('discount').find((row) => row.key === 'discount.05.05')).toMatchObject({
      label: '单位', value: '市场部', status: 'ok',
    });
    expect(resolvedRows('fin').find((row) => row.key === 'fin.03.10')).toMatchObject({
      value: '折扣（非金融）', status: 'ok',
    });
    expect(resolvedRows('modify').some((row) => row.status === 'err')).toBe(false);
  });

  it('按键序取首个匹配，兼容完整名称和中文括号，命中后清除警告和阻断', () => {
    const original = getTemplate('basic');
    const template = {
      ...original,
      groups: [{
        key: 'basic.01', label: '演示分组', rows: [
          { key: 'basic.01.01', label: ' 名称 （单选）', value: '未填', status: 'err' },
          { key: 'basic.01.02', label: '名称（单选）', value: '未填', status: 'warn' },
          { key: 'basic.01.03', label: '代码（文本）', value: '未填', status: 'warn' },
          { key: 'basic.01.04', label: '代码(文本)', value: '未填', status: 'warn' },
        ],
      }],
    } as const;
    const info = {
      ...getCase('basic').info,
      extract: { 名称: '较早的基本名', '名称（单选）': '较晚的完整名', '代码（文本）': '', 代码: '不匹配英文括号' },
    };
    const actual = applyCase(template, info);
    expect(actual.map(({ value, status }) => [value, status])).toEqual([
      ['较早的基本名', 'ok'], ['较早的基本名', 'ok'], ['', 'ok'], ['未填', 'warn'],
    ]);
    expect(listExtras(template, info)).toEqual(['名称（单选）', '代码']);
    expect(template.groups[0].rows[0]).toMatchObject({ value: '未填', status: 'err' });
  });

  it('像素对照可显式提供外部模板和对应案例值，公开夹具保持独立', () => {
    const template = getTemplate('modify', { modify: {
      n: '修改单', ic: '✏️', sample: '修改单-申请单', detect: ['修改'],
      groups: [{ g: '演示分组', rows: [['工单标题', '外部模板值', 'warn']] }],
      checks: [['warn', '外部预检文案']], score: 72, verdict: '外部结论',
    } });
    const reference = {
      title: '外部案例标题', id: 'REF-DEMO', prov: '北京', applicant: '演示申请人',
      files: ['演示文件.pdf'], extract: { 工单标题: '外部解析值' }, risk: '低', issue: '演示风险',
    } as const;
    expect(getTemplate('modify').groups[0]?.label).toBe('申请人基本信息');
    expect(getCase('modify').info.id).not.toBe('REF-DEMO');
    expect(template.groups[0]?.rows[0]?.value).toBe('外部模板值');
    const bundles = { modify: { case: 'beijing', note: '外部案例视角' } } as const;
    const { bundle, info } = getCase('modify', { bundles, cases: { beijing: reference } });
    expect(bundle.note).toBe('外部案例视角');
    expect(applyCase(template, info)).toMatchObject([
      { key: 'modify.01.01', label: '工单标题', value: '外部解析值', status: 'ok' },
    ]);
    expect(() => getTemplate('modify', {})).toThrow('外部参考缺少模板');
    expect(() => getCase('modify', { bundles: {}, cases: {} })).toThrow('外部参考缺少案例包');
    expect(() => getCase('modify', { bundles, cases: {} })).toThrow('外部参考缺少案例：');
  });

  it('流程卡固定引用基础套餐的案例，外部参考时产品名取原型的 FLOW_CASE', () => {
    expect(getFlowCase()).toEqual({
      id: 'GGX202-DEMO01', title: '关于广西融合基础套餐的示例申请', product: '新增基础套餐（两档示例）', prov: '广西', files: 5,
    });
    const bundles = { basic: { case: 'guangxi', note: '外部案例视角' } } as const;
    const cases = { guangxi: { ...getCase('basic').info, id: 'REF-DEMO', title: '外部案例标题' } };
    expect(getFlowCase({ bundles, cases })).toEqual({ id: 'REF-DEMO', title: '外部案例标题', product: '新增基础套餐（179/229 融合）', prov: '广西', files: 5 });
    expect(() => getFlowCase({ bundles: {}, cases: {} })).toThrow('外部参考缺少案例包');
  });
});
