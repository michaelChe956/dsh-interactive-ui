import type { Row, Template } from './templates.js';

export interface CaseInfo {
  readonly title: string;
  readonly id: string;
  readonly prov: string;
  readonly applicant: string;
  readonly files: readonly string[];
  readonly extract: Readonly<Record<string, string>>;
  readonly risk: '高' | '中' | '低';
  readonly issue: string;
}

// 演示案例只保留匹配所需的键序及示例数据，不含原件中的标识或附件。
export const DEMO_CASES = {
  guangxi: {
    title: '关于广西融合基础套餐的示例申请',
    id: 'GGX202-DEMO01', prov: '广西', applicant: '演*员', risk: '高',
    files: ['附件1-套餐申请表.xlsx', '附件2-资费配置表.xlsx', '附件3-方案说明.pdf', '附件4-竞品对照表.xlsx', '附件5-效益测算表.xlsx'],
    issue: '收入分摊比例需复核；附件缺少逐档资费对照。',
    extract: {
      '申请人': '演*员',
      '单位': '广西示例分公司',
      '联系电话': '000****0011',
      '工单标题': '关于广西融合基础套餐的示例申请',
      '申请类型': '新增',
      '产品名称': '双档融合套餐（广西示例）',
      '产品范围': '广西',
      '业务类型': '融合',
      '月固定费用': '99 元 / 159 元',
      '国内语音': '300 分钟 / 500 分钟',
      '国内流量': '20 GB / 40 GB',
      '副卡': '支持 1 张',
      '5G速率': '标准速率',
      '套外计费': '按演示资费规则计费',
      '流量封顶': '按演示用量阈值暂停服务',
      '预存款': '100 元',
      '收入分摊': '按语音、流量及宽带项目分摊',
    },
  },
  xizang: {
    title: '关于西藏助老权益叠加包的示例申请',
    id: 'GXZ202-DEMO02', prov: '西藏', applicant: '演*员', risk: '中',
    files: ['附件1-套餐申请表.xlsx', '附件2-权益配置表.xlsx', '附件3-政策说明.pdf'],
    issue: '特殊群体场景需附政策依据；请确认权益服务可用性。',
    extract: {
      '申请人': '演*员',
      '单位': '西藏示例分公司',
      '联系电话': '000****0012',
      '工单标题': '关于西藏助老权益叠加包的示例申请',
      '申请类型': '新增',
      '产品名称': '助老权益流量包（示例）',
      '产品范围': '西藏',
      '业务类型': '权益',
      '资费类型': '权益叠加包',
      '特殊标识': '特殊群体适用',
      '政策依据': '按演示申请中的政策说明执行',
      '成本测算': '按模拟订购规模与权益成本测算',
    },
  },
  hunan: {
    title: '关于湖南创新权益月包的示例申请',
    id: 'GHN202-DEMO03', prov: '湖南', applicant: '演*员', risk: '中',
    files: ['附件1-产品申请表.xlsx', '附件2-权益配置表.xlsx', '附件3-效益测算表.xlsx'],
    issue: '毛利测算需补充其他情景；请确认第三方权益服务可用性。',
    extract: {
      '申请人': '演*员',
      '单位': '湖南示例分公司',
      '联系电话': '000****0013',
      '工单标题': '关于湖南创新权益月包的示例申请',
      '申请类型': '新增',
      '产品名称': '便民关怀权益月包（示例）',
      '产品范围': '湖南',
      '业务类型': '创新产品',
      '资费': '8 元/月（演示）',
      '定价依据': '参考同类权益定价',
      '成本测算': '按示例使用量估算服务成本',
      '权益内容': '便民提醒与关怀服务',
    },
  },
  xinjiang: {
    title: '关于新疆政企专网资费组合的示例申请',
    id: 'GXJ202-DEMO04', prov: '新疆', applicant: '演*员', risk: '高',
    files: ['附件1-产品申请表.xlsx', '附件2-资费配置表.xlsx', '附件3-折扣配置表.xlsx', '附件4-方案说明.pdf', '附件5-审批示意图.png'],
    issue: '需明确专网流量与公众互联网业务边界；建议补充相应的审批依据。',
    extract: {
      '申请人': '演*员',
      '单位': '新疆示例分公司',
      '联系电话': '000****0014',
      '工单标题': '关于新疆政企专网资费组合的示例申请',
      '申请类型': '新增',
      '项目名称': '政企专网组合（示例）',
      '产品范围': '新疆',
      '月租': '25 元/月（演示）',
      '资费内容描述': '含专网流量和语音时长；不含公众互联网流量',
      '产品有效期': '自订购起 12 个月',
      '政企专属备注': '仅适用于示例政企用户',
      '互斥关系': '不与同类专网套餐叠加',
      '生效方式': '次月生效',
    },
  },
  anhui: {
    title: '关于安徽名单制集团优惠活动的示例申请',
    id: 'GAH202-DEMO05', prov: '安徽', applicant: '演*员', risk: '中',
    files: ['附件1-活动申请表.xlsx', '附件2-名单示例.xlsx', '附件3-效益测算表.xlsx'],
    issue: '活动范围与名单应保持一致；建议补充按档效益测算。',
    extract: {
      '申请人': '演*员',
      '单位': '安徽示例分公司',
      '联系电话': '000****0015',
      '工单标题': '关于安徽名单制集团优惠活动的示例申请',
      '活动名称': '名单制集团优惠活动（示例）',
      '申请类型': '新增',
      '活动范围': '安徽',
      '营销活动类型': '折扣（非金融）',
      '名单单位': '示例单位甲、示例单位乙',
      '资费档位': '按基础档、进阶档展示',
      '成本测算': '按示例名单和参与率测算',
    },
  },
  liuliangwang: {
    title: '关于多档流量套餐折扣的示例工单',
    id: 'GGS202-DEMO06', prov: '—', applicant: '演*员', risk: '中',
    files: ['附件1-折扣配置表.xlsx', '附件2-效益测算表.xlsx'],
    issue: '建议复核折扣条件和收入分摊规则。',
    extract: {
      '申请人': '演*员',
      '单位': '市场部',
      '联系电话': '000****0016',
      '工单标题': '关于多档流量套餐折扣的示例工单',
      '申请类型': '新增',
      '产品名称': '多档流量套餐（示例）',
      '产品范围': '全省',
      '业务类型': '移网',
      '资费档位': '基础档 59 元、进阶档 99 元',
      '收入分摊': '按业务项目分摊',
      '效益测算': '按模拟订购及收入预测测算',
    },
  },
  beijing: {
    title: '关于北京产品配置变更的示例工单',
    id: 'GBJ202-DEMO07', prov: '北京', applicant: '演*员', risk: '低',
    files: ['附件1-配置变更单.xlsx'],
    issue: '描述修改与配置单版本需要保持一致。',
    extract: {
      '申请人': '演*员',
      '单位': '演示产品部',
      '联系电话': '000****0017',
      '工单标题': '关于北京产品配置变更的示例工单',
      '申请类型': '修改',
      '产品编码': 'DEMO-PRODUCT-A',
      '产品名称': '本地流量优惠包（示例）',
      '产品描述': '示例产品说明：资费按月结算，可按需退订。',
      '产品范围': '北京',
      '修改内容': '更新产品描述、资费说明与短信示例',
      '配置单版本': '演示版 V2',
    },
  },
} as const satisfies Record<string, CaseInfo>;

export type CaseKey = keyof typeof DEMO_CASES;
export type ReferenceCases = Readonly<Partial<Record<CaseKey, CaseInfo>>>;

function findCaseKey(label: string, keys: readonly string[]): string | undefined {
  const bracket = label.indexOf('（');
  const base = (bracket === -1 ? label : label.slice(0, bracket)).trim();
  return keys.find((key) => label === key || base === key);
}

/** 按原型的键序覆盖，生成供会话独立编辑的一份草稿。 */
export function applyCase(template: Template, info: CaseInfo): Row[] {
  const keys = Object.keys(info.extract);
  const rows: Row[] = [];
  for (const group of template.groups) {
    for (const row of group.rows) {
      const key = findCaseKey(row.label, keys);
      rows.push(key === undefined ? { ...row } : { ...row, value: info.extract[key]!, status: 'ok' });
    }
  }
  return rows;
}

/** 返回未命中任何字段的提取键，顺序与案例一致。 */
export function listExtras(template: Template, info: CaseInfo): string[] {
  const keys = Object.keys(info.extract);
  const mapped = new Set<string>();
  for (const group of template.groups) {
    for (const row of group.rows) {
      const key = findCaseKey(row.label, keys);
      if (key !== undefined) mapped.add(key);
    }
  }
  return keys.filter((key) => !mapped.has(key));
}
