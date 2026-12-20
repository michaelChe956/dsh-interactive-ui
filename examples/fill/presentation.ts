/**
 * 演示状态投影：同一套渲染器与控制器上的两种策略。
 *
 * demo 按分册第 6 节左列原样复现 HTML 的演示行为；production 是默认生产策略（右列）。
 * 两套策略只在决策点不同，草稿保存、门禁与权限一律交给 @iui/core 的 SurfaceController。
 */
import type { Issue } from '@iui/protocol';
import { COPY } from './data/copy.js';
import type { CheckLine } from './data/checks.js';

/** 做决策前提供方掌握的草稿摘要。 */
export interface DraftSummary {
  /** err 级预检行数，即阻断项。 */
  readonly blockers: number;
  /** warn 级预检行数。 */
  readonly warnings: number;
  /** 带人工修改标记的字段数。 */
  readonly edits: number;
}

export type SubmitDecision =
  /** 生成演示回执或受理提交。 */
  | { readonly kind: 'receipt' }
  /** 拒绝提交并展示校验问题，业务写入为零。 */
  | { readonly kind: 'blocked'; readonly reason: string; readonly issues: readonly Issue[] };

export type ResetAllDecision =
  /** 直接还原，不加确认层。 */
  | { readonly kind: 'immediate' }
  /** 先列出影响条数，明确确认后才还原。 */
  | { readonly kind: 'confirm'; readonly count: number; readonly summary: string };

export type RecheckDecision =
  /** 保留初始分数与结论，只前置一行说明。 */
  | { readonly kind: 'prefix'; readonly head: CheckLine }
  /** 旧预检立即过期，等待与当前数据、模板、来源版本匹配的新结果。 */
  | { readonly kind: 'stale'; readonly head: null };

/** 修改计数变化的来源。 */
export type EditCause = 'edit' | 'reset-field' | 'reset-all';

export interface Presentation {
  readonly id: 'demo' | 'production';
  /**
   * 保存后是否给预检结果补盖当前数据版本：演示补盖，旧分数与结论一直有效；
   * 生产不补盖，任何修改都让控制器把旧预检判为过期。
   */
  readonly restampsValidation: boolean;
  /** 未改值的失焦是否仍把字段显示成已改：演示按原件复现（只改显示，不改计数与数据），生产不标。 */
  readonly marksUnchangedBlur: boolean;
  submit(summary: DraftSummary): SubmitDecision;
  resetAll(summary: DraftSummary): ResetAllDecision;
  recheck(edits: number): RecheckDecision;
  /** 全屏头部「已人工修改 N 项」胶囊的文字。 */
  editPill(previous: string, edits: number, cause: EditCause): string;
}

export const BLOCKED_SUBMIT_REASON = '存在阻断项，服务端拒绝提交';

/** 演示策略（HTML 原型行为）：有阻断也出回执、全部还原直接发生、重新预检只前置一行。 */
export const DEMO_PRESENTATION: Presentation = {
  id: 'demo',
  restampsValidation: true,
  marksUnchangedBlur: true,
  submit: () => ({ kind: 'receipt' }),
  resetAll: () => ({ kind: 'immediate' }),
  recheck: (edits) => ({ kind: 'prefix', head: COPY.preflight.recheck(edits) }),
  // 原型的 #fvEditCnt 只在编辑与单项还原时刷新：全部还原后胶囊保留旧计数（E2）。
  editPill: (previous, edits, cause) => (cause === 'reset-all' ? previous : COPY.rc.editCount(edits)),
};

/** 默认生产策略：阻断即拒绝、全量还原先确认、旧预检过期、计数按值归零。 */
export const PRODUCTION_PRESENTATION: Presentation = {
  id: 'production',
  restampsValidation: false,
  marksUnchangedBlur: false,
  submit: (summary) =>
    summary.blockers === 0
      ? { kind: 'receipt' }
      : {
          kind: 'blocked',
          reason: BLOCKED_SUBMIT_REASON,
          issues: [
            {
              severity: 'error',
              message: `存在 ${summary.blockers} 项阻断项，补齐后才能提交`,
            },
          ],
        },
  resetAll: (summary) => ({
    kind: 'confirm',
    count: summary.edits,
    summary: `将还原 ${summary.edits} 项人工修改，是否继续？`,
  }),
  recheck: () => ({ kind: 'stale', head: null }),
  editPill: (_previous, edits) => COPY.rc.editCount(edits),
};

export function presentationById(id: 'demo' | 'production'): Presentation {
  return id === 'production' ? PRODUCTION_PRESENTATION : DEMO_PRESENTATION;
}
