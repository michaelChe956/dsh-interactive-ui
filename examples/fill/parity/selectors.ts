/**
 * 两侧对应的盒子：原型选择器 ⇄ 示例选择器，用来逐项核对分册 §7 的计算样式与几何。
 * 只读查询，不参与任何驱动。
 */
import type { BoxPair, ScopeSelector } from './compare.js';

export type CardKey = 'R-A' | 'R-B' | 'R-C' | 'R-D' | 'R-C@fullscreen';

/** 回执卡的标题：原型里流转卡与回执卡同一套类名，只有回执卡的标题是这一句。 */
export const RECEIPT_TITLE = '审批单提交成功';

const CHAT = '#chatBody';
const FS = '.iui-surface--fullscreen';
/** 内嵌与全屏各有一份表单（另一份隐藏）：表单内部的盒子只在当前模式的那一份里取。 */
const INLINE_FORM = `${CHAT} [data-iui-id="rc-form"]`;
const SCREEN_FORM = `${FS} [data-iui-id="fs-form"]`;

/** 回执卡的范围：第 nth 张回执所在的消息，缺省取最后一张。R-D 的原型选择器都在这个范围里查。 */
export function receiptScope(nth?: number): { readonly reference: ScopeSelector; readonly actual: ScopeSelector } {
  return {
    reference: { selector: `${CHAT} .msg:has(.qf-card)`, text: RECEIPT_TITLE, nth },
    actual: { selector: `${CHAT} .msg:has([data-iui-id="rd"])`, nth },
  };
}

/** 各区域的盒子对照；nth 缺省取最后一个匹配。 */
export const BOX_PAIRS: Readonly<Record<CardKey, readonly BoxPair[]>> = {
  'R-A': [
    { name: 'ra.msg', reference: `${CHAT} .msg:has(.type-pick)`, actual: `${CHAT} .msg:has([data-iui-id="ra-options"])` },
    { name: 'ra.type-pick', reference: '.type-pick', actual: '[data-iui-id="ra-options"]' },
    { name: 'ra.type-opt', reference: '#to_basic', actual: '[data-iui-id="ra-opt-basic"] button' },
    { name: 'ra.ti', reference: '#to_basic .ti', actual: '[data-iui-id="ra-opt-basic"] .iui-button__icon' },
    { name: 'ra.tt', reference: '#to_basic .tt', actual: '[data-iui-id="ra-opt-basic"] .iui-button__label' },
    { name: 'ra.td', reference: '#to_basic .td', actual: '[data-iui-id="ra-opt-basic"] .iui-button__description' },
    { name: 'ra.auto-hint', reference: '.auto-hint', actual: '[data-iui-id="ra-hint"] .iui-text' },
    { name: 'ra.upbtn', reference: '.auto-hint + .upbtn', actual: '[data-iui-id="ra-auto"] button' },
  ],
  'R-B': [
    { name: 'rb.msg', reference: `${CHAT} .msg:has(.case-hint)`, actual: `${CHAT} .msg:has([data-iui-id="rb-case"])` },
    { name: 'rb.case-hint', reference: '.case-hint', actual: '[data-iui-id="rb-case"]' },
    { name: 'rb.upbtn', reference: `${CHAT} .msg:has(.case-hint) .upbtn`, actual: '[data-iui-id="rb-upload"] button' },
  ],
  'R-C': [
    { name: 'rc.msg', reference: `${CHAT} .msg:has(.fill-card)`, actual: `${CHAT} .msg:has([data-iui-id="rc-form"])` },
    { name: 'rc.case-band', reference: '.case-band', actual: '[data-iui-id="rc-case"]' },
    { name: 'rc.cb-t', reference: '.cb-t', actual: '[data-iui-id="rc-case-title"] .iui-text' },
    { name: 'rc.cb-m', reference: '.cb-m', actual: '[data-iui-id="rc-case-meta"] .iui-text' },
    { name: 'rc.code', reference: '.cb-m .code', actual: '[data-iui-id="rc-case-meta"] .iui-text__code' },
    { name: 'rc.cb-v', reference: '.cb-v', actual: '[data-iui-id="rc-case-view"] .iui-text' },
    { name: 'rc.cb-f', reference: '.cb-f', actual: '[data-iui-id="rc-case-files"]' },
    { name: 'rc.cf', reference: '.cb-f .cf', actual: '[data-iui-id="rc-file-0"] .iui-text', nth: 0 },
    { name: 'rc.fill-card', reference: '.fill-card', actual: '[data-iui-id="rc-form"] .iui-form' },
    { name: 'rc.fh', reference: '.fill-card .fh', actual: `${INLINE_FORM} .iui-form__header` },
    { name: 'rc.edit-badge', reference: '.edit-badge', actual: `${INLINE_FORM} .iui-form__badge` },
    { name: 'rc.fh-tip', reference: '.fh-tip', actual: `${INLINE_FORM} .iui-form__hint` },
    { name: 'rc.fw', reference: '.fill-card .fw', actual: `${INLINE_FORM} .iui-form__body` },
    { name: 'rc.fc-grp', reference: '.fc-grp', actual: `${INLINE_FORM} .iui-form__group` },
    { name: 'rc.fc-gt', reference: '.fc-gt', actual: `${INLINE_FORM} .iui-form__group-header` },
    { name: 'rc.fc-gt small', reference: '.fc-gt small', actual: `${INLINE_FORM} .iui-form__group-count` },
    { name: 'rc.fc-fl', reference: '.fc-fl', actual: `${INLINE_FORM} .iui-form__fields` },
    { name: 'rc.fv-f', reference: '.fv-f', actual: `${INLINE_FORM} .iui-field`, nth: 0 },
    { name: 'rc.fv-f .k', reference: '.fv-f .k', actual: `${INLINE_FORM} .iui-field__label`, nth: 0 },
    { name: 'rc.fv-f .v', reference: '.fv-f .v', actual: `${INLINE_FORM} .iui-field__value`, nth: 0 },
    { name: 'rc.fv-open', reference: '.fv-open', actual: '[data-iui-id="rc-open"] button' },
    { name: 'rc.precheck-title', reference: `${CHAT} .msg:has(.fill-card) > b:nth-of-type(3)`, actual: '[data-iui-id="rc-check-title"] .iui-text' },
    { name: 'rc.pc-mini', reference: '.pc-mini', actual: '[data-iui-id="rc-checks"]' },
    { name: 'rc.pc-mini .err', reference: '.pc-mini .err', actual: '[data-iui-id="rc-checks"] .iui-issue--error', nth: 0 },
    { name: 'rc.pc-mini .warn', reference: '.pc-mini .warn', actual: '[data-iui-id="rc-checks"] .iui-issue--warning', nth: 0 },
    { name: 'rc.pc-mini .ok', reference: '.pc-mini .ok', actual: '[data-iui-id="rc-checks"] .iui-issue--info', nth: 0 },
    { name: 'rc.confirm-bar', reference: '.confirm-bar', actual: '[data-iui-id="rc-confirm"]' },
    { name: 'rc.confirm-bar .pri', reference: '.confirm-bar .pri', actual: '[data-iui-id="rc-submit"] button' },
    { name: 'rc.confirm-bar button', reference: '.confirm-bar button:not(.pri)', actual: '[data-iui-id="rc-edit"] button' },
    { name: 'rc.src', reference: `${CHAT} .msg.wide > .src`, actual: '[data-iui-id="rc-source"] .iui-text' },
  ],
  'R-C@fullscreen': [
    { name: 'fv.panel', reference: '#fillViewer.on .fv-panel', actual: `${FS} .iui-surface__panel` },
    { name: 'fv.hd', reference: '.fv-hd', actual: `${FS} [data-iui-id="fs-head"]` },
    { name: 'fv.ic', reference: '.fv-hd .ic', actual: `${FS} [data-iui-id="fs-icon"] .iui-text` },
    { name: 'fv.tt', reference: '.fv-hd .tt', actual: `${FS} [data-iui-id="fs-title-main"] .iui-text` },
    { name: 'fv.sub', reference: '.fv-hd .sub', actual: `${FS} [data-iui-id="fs-title-sub"] .iui-text` },
    { name: 'fv.pill-edit', reference: '#fvEditCnt', actual: `${FS} [data-iui-id="fs-pill-edit"] .iui-text` },
    { name: 'fv.pill-cnt', reference: '#fvCnt', actual: `${FS} [data-iui-id="fs-pill-count"] .iui-text` },
    { name: 'fv.pill-score', reference: '#fvScore', actual: `${FS} [data-iui-id="fs-pill-score"] .iui-text` },
    { name: 'fv.x', reference: '.fv-hd .x', actual: `${FS} .iui-surface__close` },
    { name: 'fv.legend', reference: '.fv-legend', actual: `${FS} [data-iui-id="fs-legend"]` },
    { name: 'fv.legend .ok', reference: '.fv-legend .ok', actual: `${FS} [data-iui-id="fs-legend-ok"] .iui-text` },
    { name: 'fv.legend .warn', reference: '.fv-legend .warn', actual: `${FS} [data-iui-id="fs-legend-warn"] .iui-text` },
    { name: 'fv.legend .err', reference: '.fv-legend .err', actual: `${FS} [data-iui-id="fs-legend-err"] .iui-text` },
    { name: 'fv.legend hint', reference: '.fv-legend > span:last-child', actual: `${FS} [data-iui-id="fs-legend-hint"] .iui-text` },
    { name: 'fv.fields-col', reference: '.fv-fields-col', actual: `${FS} [data-iui-id="fs-form"]` },
    { name: 'fv.grid', reference: '.fv-grid', actual: `${SCREEN_FORM} .iui-form__body` },
    { name: 'fv.grp', reference: '.fv-grp', actual: `${SCREEN_FORM} .iui-form__group`, nth: 0 },
    { name: 'fv.h4', reference: '.fv-grp > h4', actual: `${SCREEN_FORM} .iui-form__group-header`, nth: 0 },
    { name: 'fv.h4 small', reference: '.fv-grp > h4 small', actual: `${SCREEN_FORM} .iui-form__group-count`, nth: 0 },
    { name: 'fv.fl', reference: '.fv-fl', actual: `${SCREEN_FORM} .iui-form__fields`, nth: 0 },
    { name: 'fv.f', reference: '#fillViewer .fv-f', actual: `${SCREEN_FORM} .iui-field`, nth: 0 },
    { name: 'fv.f .k', reference: '#fillViewer .fv-f .k', actual: `${SCREEN_FORM} .iui-field__label`, nth: 0 },
    { name: 'fv.f .v', reference: '#fillViewer .fv-f .v', actual: `${SCREEN_FORM} .iui-field__value`, nth: 0 },
    { name: 'fv.side', reference: '.fv-side', actual: `${FS} [data-iui-id="fs-side"]` },
    { name: 'fv.case', reference: '.fv-case', actual: `${FS} [data-iui-id="fs-case"]` },
    { name: 'fv.case h5', reference: '.fv-case h5', actual: `${FS} [data-iui-id="fs-case-title"]` },
    { name: 'fv.ct', reference: '.fv-case .ct', actual: `${FS} [data-iui-id="fs-case-name"] .iui-text` },
    { name: 'fv.cm', reference: '.fv-case .cm', actual: `${FS} [data-iui-id="fs-case-meta"] .iui-text`, nth: 0 },
    { name: 'fv.cf', reference: '.fv-case .cf', actual: `${FS} [data-iui-id="fs-file-0"] .iui-text`, nth: 0 },
    { name: 'fv.check h5', reference: '#fillViewer .sb:not(.fv-case) h5', actual: `${FS} [data-iui-id="fs-check-head"]` },
    { name: 'fv.recheck', reference: '.recheck', actual: `${FS} [data-iui-id="fs-recheck"] button` },
    { name: 'fv.check', reference: '.fv-check', actual: `${FS} [data-iui-id="fs-checks"]` },
    { name: 'fv.check .err', reference: '.fv-check .err', actual: `${FS} [data-iui-id="fs-checks"] .iui-issue--error`, nth: 0 },
    { name: 'fv.ft', reference: '.fv-ft', actual: `${FS} [data-iui-id="fs-footer"]` },
    { name: 'fv.note', reference: '.fv-ft .note', actual: `${FS} [data-iui-id="fs-footer"] .iui-action-bar__note` },
    { name: 'fv.ft .pri', reference: '.fv-ft .pri', actual: `${FS} [data-iui-id="fs-submit"] button` },
    { name: 'fv.ft button', reference: '.fv-ft button:not(.pri)', actual: `${FS} [data-iui-id="fs-close"] button` },
  ],
  'R-D': [
    { name: 'rd.msg', reference: `${CHAT} .msg:has(.qf-card)`, actual: `${CHAT} .msg:has([data-iui-id="rd"])` },
    { name: 'rd.card', reference: '.qf-card', actual: '[data-iui-id="rd"]' },
    { name: 'rd.hd', reference: '.qf-hd', actual: '[data-iui-id="rd-hd"]' },
    { name: 'rd.ic', reference: '.qf-ic', actual: '[data-iui-id="rd-icon"] .iui-text' },
    { name: 'rd.t', reference: '.qf-t', actual: '[data-iui-id="rd-heading"] .iui-text' },
    { name: 'rd.badge', reference: '.qf-badge', actual: '[data-iui-id="rd-badge"] .iui-text' },
    { name: 'rd.body', reference: '.qf-body', actual: '[data-iui-id="rd-body"]' },
    { name: 'rd.title', reference: '.qf-title', actual: '[data-iui-id="rd-title"] .iui-text' },
    { name: 'rd.meta', reference: '.qf-meta', actual: '[data-iui-id="rd-meta"] .iui-text' },
    { name: 'rd.grid', reference: '.od-grid', actual: '[data-iui-id="rd-cells"]' },
    { name: 'rd.cell', reference: '.od-grid > div', actual: '[data-iui-id="rd-cell-0"]', nth: 0 },
    { name: 'rd.cell span', reference: '.od-grid span', actual: '[data-iui-id="rd-cell-0-label"] .iui-text', nth: 0 },
    { name: 'rd.cell b', reference: '.od-grid b', actual: '[data-iui-id="rd-cell-0-value"] .iui-text', nth: 0 },
    { name: 'rd.bar', reference: '.qf-bar', actual: '[data-iui-id="rd-bar"]' },
    { name: 'rd.bar-in', reference: '.qf-bar-in', actual: '[data-iui-id="rd-bar-in"]' },
    { name: 'rd.pct', reference: '.qf-pct', actual: '[data-iui-id="rd-pct"] .iui-text' },
    { name: 'rd.approve', reference: '.qf-approve', actual: '[data-iui-id="rd-approve"]' },
    { name: 'rd.apt', reference: '.qf-approve .apt', actual: '[data-iui-id="rd-apt"] .iui-text' },
    { name: 'rd.approve-ops', reference: '.qf-approve .qf-ops', actual: '[data-iui-id="rd-approve-ops"]' },
    { name: 'rd.approve-btn', reference: '.qf-approve .qf-btn', actual: '[data-iui-id="rd-approve-btn-0"] button', nth: 0 },
    { name: 'rd.ops', reference: '.qf-body > .qf-ops', actual: '[data-iui-id="rd-ops"]' },
    { name: 'rd.ops .pri', reference: '.qf-body > .qf-ops .qf-btn.pri', actual: '[data-iui-id="rd-query"] button' },
    { name: 'rd.ops button', reference: '.qf-body > .qf-ops .qf-btn:not(.pri)', actual: '[data-iui-id="rd-open-flow"] button' },
    { name: 'rd.src', reference: '.qf-card > .src', actual: '[data-iui-id="rd-source"] .iui-text' },
  ],
};
