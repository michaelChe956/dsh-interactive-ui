import { DEMO_CASES, type CaseInfo, type CaseKey, type ReferenceCases } from './cases.js';
import type { TemplateKey } from './templates.js';

export interface CaseBundle {
  readonly case: CaseKey;
  readonly note: string;
}

/** 由外部像素对照入口按需取得的 CASE_BUNDLE 和 CASES 项。 */
export interface ReferenceCaseData {
  readonly bundles: Readonly<Partial<Record<TemplateKey, CaseBundle>>>;
  readonly cases: ReferenceCases;
}

const BUNDLES: Record<TemplateKey, CaseBundle> = {
  basic: { case: 'guangxi', note: '融合产品（移网+宽带），两档示例' },
  addon: { case: 'xizang', note: '权益流量包配置，乡村助老场景' },
  rights: { case: 'hunan', note: '自研创新产品权益月包' },
  combo: { case: 'xinjiang', note: '手机卡+流量包+折扣包的组合配置' },
  fin: { case: 'anhui', note: '名单制集团优惠合约券营销活动' },
  fee: { case: 'anhui', note: '非金融资费类合约券活动' },
  giftbiz: { case: 'xizang', note: '权益流量包（赠业务场景）' },
  discount: { case: 'liuliangwang', note: '多档套餐折扣与收入分摊' },
  modify: { case: 'beijing', note: '描述/资费/短信修改' },
};

/** 显式提供外部参考时，缺失数据报错，避免混用公开演示数据。 */
export function getCase(key: TemplateKey, reference?: ReferenceCaseData): { bundle: CaseBundle; info: CaseInfo } {
  if (!reference) {
    const bundle = BUNDLES[key];
    return { bundle, info: DEMO_CASES[bundle.case] };
  }
  const bundle = reference.bundles[key];
  if (!bundle) throw new Error(`外部参考缺少案例包：${key}`);
  const info = reference.cases[bundle.case];
  if (!info) throw new Error(`外部参考缺少案例：${bundle.case}`);
  return { bundle, info };
}
