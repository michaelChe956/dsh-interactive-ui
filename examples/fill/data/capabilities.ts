/**
 * 能力弹层的通用能力清单：专家 / 技能 / 连接器三组。
 * 只有「智能填单」（s1）驱动填单流程，其余条目只是让弹层与原型一致。
 */
export interface Capability {
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly description: string;
}

export const CAPABILITY_GROUPS: readonly { readonly tab: string; readonly items: readonly Capability[] }[] = [
  {
    tab: '专家',
    items: [
      { id: 'e1', name: '材料预检专家', icon: '🔍', description: '检查必填项、一致性、附件齐全性' },
      { id: 'e2', name: '审批辅助专家', icon: '⚖️', description: '相似案例、指标摘要、风险提示' },
      { id: 'e3', name: '配置校验专家', icon: '⚙️', description: '编码、互斥、分摊规则校验' },
      { id: 'e4', name: '政策合规专家', icon: '📜', description: '政策对照、特殊规则校验' },
      { id: 'e5', name: '运营分析专家', icon: '📊', description: '异动归因、日报生成、自助问数' },
      { id: 'e6', name: '价值分析专家', icon: '💎', description: '产品资费价值分析：推广量、订购量、退订量、销售金额等' },
    ],
  },
  {
    tab: '技能',
    items: [
      { id: 's1', name: '智能填单', icon: '📝', description: '上传文档自动解析并填单+预检' },
      { id: 's2', name: '材料完整性检查', icon: '✅', description: '校验必填项与附件' },
      { id: 's3', name: '成本测算分析', icon: '📊', description: '对比同类识别偏差' },
      { id: 's4', name: '相似案例检索', icon: '🔎', description: '检索历史工单' },
      { id: 's5', name: '异动归因分析', icon: '📉', description: '指标异动自动归因' },
    ],
  },
  {
    tab: '连接器',
    items: [
      { id: 'c1', name: '工单系统', icon: '🗂', description: '读取工单详情与流转' },
      { id: 'c2', name: '产品资费库', icon: '💰', description: '产品编码、互斥与资费' },
      { id: 'c3', name: '订单系统', icon: '📦', description: '订单与退单数据' },
      { id: 'c4', name: '营销活动平台', icon: '📣', description: '活动与核销数据' },
      { id: 'c5', name: '知识库', icon: '📚', description: '政策文件与案例检索' },
    ],
  },
];

/** 驱动填单流程的技能。 */
export const FILL_SKILL_ID = 's1';

export const capabilityName = (id: string): string =>
  CAPABILITY_GROUPS.flatMap((group) => group.items).find((item) => item.id === id)?.name ?? '';
