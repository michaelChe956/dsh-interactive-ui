import type { TemplateKey } from './templates.js';

export type FieldStatus = 'ok' | 'warn' | 'err';

export interface CheckLine {
  readonly status: FieldStatus;
  readonly text: string;
}

/** 仅用于演示初检，不能作为业务预检结果。 */
export const TEMPLATE_CHECKS: Readonly<Record<TemplateKey, readonly CheckLine[]>> = {
  basic: [
    { status: 'err', text: '必填项缺失：产品期限为空，工单标题/附件待补充' },
    { status: 'warn', text: '产品期限不能为空（系统提示）' },
    { status: 'warn', text: '收入分摊规则未选择，影响结算口径' },
    { status: 'ok', text: '申请类型(新增)与业务组合标识一致' },
    { status: 'ok', text: '四个套餐表头字段按业务类型分别展开' },
  ],
  addon: [
    { status: 'err', text: '必填项缺失：成本测算表未上传' },
    { status: 'warn', text: '叠加包与基础套餐互斥关系未校验' },
    { status: 'warn', text: '收入分摊规则未选择' },
    { status: 'ok', text: '申请类型(新增)已确认' },
    { status: 'ok', text: '销售渠道已按标准项列出' },
  ],
  rights: [
    { status: 'err', text: '必填项缺失：成本测算表未上传' },
    { status: 'warn', text: '多元素权益配置需逐一核对权益商户 ID' },
    { status: 'warn', text: '收入分摊规则未选择' },
    { status: 'ok', text: '申请类型(新增)已确认' },
    { status: 'ok', text: '资费类型已勾选权益及创新产品' },
  ],
  combo: [
    { status: 'err', text: '必填项缺失：成本测算表未上传' },
    { status: 'warn', text: '折扣套餐预存款与到账规则需财务确认' },
    { status: 'ok', text: '资费类型(已审批组合)与申请类型一致' },
    { status: 'ok', text: '营销活动类型(折扣-非金额)已确认' },
  ],
  fin: [
    { status: 'err', text: '必填项缺失：成本测算表、营销活动方案模板未上传' },
    { status: 'warn', text: '金融合约关键营销编码需与金融系统核对' },
    { status: 'ok', text: '营销活动类型(金融合约)已确认' },
    { status: 'ok', text: '合约期与预存款字段齐全' },
  ],
  fee: [
    { status: 'err', text: '必填项缺失：成本测算表、营销活动方案模板未上传' },
    { status: 'warn', text: '合约期合计赠费数额与每月到账需核对' },
    { status: 'ok', text: '营销活动类型(资费-非金融)已确认' },
    { status: 'ok', text: '收益测算字段齐全' },
  ],
  giftbiz: [
    { status: 'err', text: '必填项缺失：成本测算表、营销活动方案模板未上传' },
    { status: 'warn', text: '赠送业务类型与赠送总额需匹配' },
    { status: 'ok', text: '营销活动类型(赠业务-非金融)已确认' },
    { status: 'ok', text: '收益测算字段齐全' },
  ],
  discount: [
    { status: 'err', text: '必填项缺失：成本测算表、营销活动方案模板未上传' },
    { status: 'warn', text: '折扣力度与营销折让需复核' },
    { status: 'ok', text: '营销活动类型(折扣-非金融)已确认' },
    { status: 'ok', text: '分摊项/账目项字段齐全' },
  ],
  modify: [
    { status: 'err', text: '必填项缺失：附件未上传' },
    { status: 'warn', text: '修改类工单需说明修改前/后对照' },
    { status: 'ok', text: '申请类型(修改)已确认' },
    { status: 'ok', text: '产品编码/名称/描述字段齐全' },
  ],
};
