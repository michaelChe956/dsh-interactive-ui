/**
 * 两侧的同构驱动：原型页与实现页用同样的真实点击推进状态。
 *
 * 选择器各写一份，动作语义一一对应；用例只调用驱动，不直接碰页面函数，也不改页面内容。
 */
import type { Locator, Page } from '@playwright/test';
import type { ExampleHandle } from './example.js';
import { fieldKey } from '../views.js';
import { RECEIPT_TITLE } from './selectors.js';
import type { TextRoot } from './compare.js';
import type { EnvironmentSnapshot, ReferenceHandle } from './reference.js';

export type Scope = 'inline' | 'fullscreen';

/** 字段定位键到原型的 data-fid（组下标-行下标）：basic.01.01 → 0-0。 */
export function fieldId(key: string): string {
  const [, , group, row] = /^([a-z]+)\.(\d+)\.(\d+)$/.exec(key) ?? [];
  if (group === undefined || row === undefined) throw new Error(`字段定位键不合法：${key}`);
  return `${Number(group) - 1}-${Number(row) - 1}`;
}

export interface ScrollState {
  readonly top: number;
  readonly max: number;
  readonly clientHeight: number;
  readonly scrollHeight: number;
}

export interface Driver {
  readonly side: 'reference' | 'example';
  readonly page: Page;
  /** 已改字段的类名特征：用来等待保存后的显示状态。 */
  readonly editedClass: RegExp;
  /** 区域锚点：消息内一定存在的节点，用来取消息内容盒。 */
  readonly anchor: Readonly<Record<'R-A' | 'R-B' | 'R-C' | 'R-D', string>>;
  ask(question: string): Promise<void>;
  pick(key: string): Promise<void>;
  clickUpload(): Promise<void>;
  clickAutoDetect(): Promise<void>;
  waitDraft(): Promise<void>;
  openFullscreen(): Promise<void>;
  closeFullscreen(): Promise<void>;
  clickReturn(): Promise<void>;
  clickSubmit(): Promise<void>;
  clickSubmitFullscreen(): Promise<void>;
  waitReceipt(): Promise<void>;
  clickRecheck(): Promise<void>;
  clickResetAll(): Promise<void>;
  /** 字段值（可编辑节点）或它的还原按钮。 */
  field(scope: Scope, key: string, part?: 'value' | 'reset'): Locator;
  /** 修改计数：内嵌卡头的徽标或全屏头部的胶囊。 */
  editedCount(scope: Scope): Locator;
  /** 全屏预检列表的第一行。 */
  firstScreenCheck(): Locator;
  /** 只读地测量对照环境。 */
  environment(): Promise<EnvironmentSnapshot>;
  /** 第 nth 张回执里的按钮。 */
  receiptButton(nth: number, text: string): Locator;
  /** 第 nth 张回执所在的消息内容盒。 */
  receiptMessage(nth: number): Locator;
  /** 第 nth 张回执卡本身；nth 为 -1 取最后一张。 */
  receiptCard(nth: number): Locator;
  /** 第 nth 张回执消息的文字根：回执文字只在它里面比较。 */
  receiptRoot(nth: number): TextRoot;
  fullscreenRoot(): Locator;
  toast(): Locator;
  /** 对话滚动条读数与设定。 */
  chatScroll(): Promise<ScrollState>;
  setChatScroll(top: number): Promise<void>;
  /** 全屏两列的滚动位置。 */
  fullscreenScroll(): Promise<{ fields: number; side: number }>;
  setFullscreenScroll(fields: number, side: number): Promise<void>;
  /** 当前焦点元素的描述：标签、类名与文字，用来对比 Esc 后的焦点落点（E9）。 */
  activeElement(): Promise<string>;
}

const CHAT = '#chatBody';

async function scrollState(page: Page, selector: string): Promise<ScrollState> {
  return page.locator(selector).evaluate((element) => ({
    top: Math.round(element.scrollTop * 100) / 100,
    max: Math.round((element.scrollHeight - element.clientHeight) * 100) / 100,
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
}

async function setScroll(page: Page, selector: string, top: number): Promise<void> {
  await page.locator(selector).evaluate((element, value) => {
    element.scrollTop = value;
  }, top);
}

/** 焦点落点只按标签与文字描述：两侧的类名体系不同，但焦点应落在同一个控件上。 */
const activeElementOf = (page: Page): Promise<string> => page.evaluate(() => {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'body';
  const own = Array.from(active.childNodes).filter((node) => node.nodeType === 3).map((node) => node.textContent ?? '').join('');
  return `${active.tagName.toLowerCase()}|${(active instanceof HTMLElement ? active.innerText : active.textContent ?? '').trim().slice(0, 30)}|${own.trim().slice(0, 30)}`;
});

/** 原型页驱动：选择器取自原型源码。 */
export function referenceDriver(handle: ReferenceHandle): Driver {
  const { page } = handle;
  const draft = () => page.locator(`${CHAT} .msg`, { has: page.locator('.fill-card') }).last();
  // 回执消息与流转卡同一套类名：按回执卡的标题文字区分。
  const receiptMessage = (nth: number) => page.locator(`${CHAT} .msg`, { has: page.locator('.qf-card') }).filter({ hasText: RECEIPT_TITLE }).nth(nth);
  return {
    side: 'reference',
    page,
    editedClass: /(^|\s)edited(\s|$)/,
    anchor: { 'R-A': `${CHAT} .type-pick`, 'R-B': `${CHAT} .case-hint`, 'R-C': `${CHAT} .fill-card`, 'R-D': `${CHAT} .qf-card` },
    ask: (question) => handle.ask(question),
    async pick(key) {
      const cards = page.locator(`${CHAT} .case-hint`);
      const before = await cards.count();
      await page.locator(`#to_${key}`).click();
      await cards.nth(before).waitFor();
    },
    async clickUpload() {
      await page.locator(`${CHAT} .msg`, { has: page.locator('.case-hint') }).last().locator('.upbtn').click();
    },
    async clickAutoDetect() {
      await page.locator(`${CHAT} .upbtn`).last().click();
    },
    async waitDraft() {
      await page.locator(`${CHAT} .fill-card`).last().waitFor();
    },
    async openFullscreen() {
      await draft().locator('.fv-open').click();
      await page.locator('#fillViewer.on').waitFor();
    },
    async closeFullscreen() {
      await page.locator('#fillViewer .fv-hd .x').click();
      await page.locator('#fillViewer.on').waitFor({ state: 'detached' });
    },
    clickReturn: async () => {
      await page.locator('#fillViewer .fv-ft button').nth(1).click();
      await page.locator('#fillViewer.on').waitFor({ state: 'detached' });
    },
    async clickSubmit() {
      await draft().locator('.confirm-bar .pri').click();
    },
    async clickSubmitFullscreen() {
      await page.locator('#fillViewer .fv-ft .pri').click();
    },
    async waitReceipt() {
      await page.locator(`${CHAT} .qf-card`).last().waitFor();
    },
    clickRecheck: async () => {
      await page.locator('#fillViewer .recheck').click();
    },
    clickResetAll: async () => {
      await page.locator('#fillViewer .fv-ft button').nth(0).click();
    },
    field(scope, key, part = 'value') {
      const fid = fieldId(key);
      const root = scope === 'inline' ? CHAT : '#fillViewer';
      // 原型的还原按钮自己不带 data-fid，只能经由所在字段框定位。
      const selector = part === 'value' ? `${root} .v.edit[data-fid="${fid}"]` : `${root} .fv-f[data-fid="${fid}"] .fld-rst`;
      return page.locator(selector).last();
    },
    editedCount: (scope) => page.locator(scope === 'inline' ? `${CHAT} .fill-card .edit-badge` : '#fvEditCnt').last(),
    firstScreenCheck: () => page.locator('#fillViewer #fvCheck > div').first(),
    environment: () => handle.environment(),
    receiptButton(nth, text) {
      return receiptMessage(nth).locator('.qf-btn', { hasText: text });
    },
    receiptMessage,
    receiptCard: (nth) => page.locator(`${CHAT} .qf-card`).filter({ hasText: RECEIPT_TITLE }).nth(nth),
    receiptRoot: (nth) => ({ selector: `${CHAT} .msg:has(.qf-card)`, text: RECEIPT_TITLE, nth }),
    fullscreenRoot: () => page.locator('#fillViewer.on'),
    toast: () => page.locator('#toast.on'),
    chatScroll: () => scrollState(page, CHAT),
    setChatScroll: (top) => setScroll(page, CHAT, top),
    fullscreenScroll: async () => ({
      fields: await page.locator('#fillViewer .fv-fields-col').evaluate((element) => element.scrollTop),
      side: await page.locator('#fillViewer .fv-side').evaluate((element) => element.scrollTop),
    }),
    setFullscreenScroll: async (fields, side) => {
      await page.locator('#fillViewer .fv-fields-col').evaluate((element, value) => { element.scrollTop = value; }, fields);
      await page.locator('#fillViewer .fv-side').evaluate((element, value) => { element.scrollTop = value; }, side);
    },
    activeElement: () => activeElementOf(page),
  };
}

/** 实现页驱动：选择器取自示例的组件 ID 与渲染器类名。 */
export function exampleDriver(handle: ExampleHandle): Driver {
  const { page } = handle;
  const id = (component: string, scope: Scope = 'inline') => (scope === 'inline' ? `${CHAT} [data-iui-id="${component}"]` : `.iui-surface--fullscreen [data-iui-id="${component}"]`);
  const button = (component: string, scope: Scope = 'inline') => page.locator(`${id(component, scope)} button`).last();
  return {
    side: 'example',
    page,
    editedClass: /(^|\s)is-edited(\s|$)/,
    anchor: {
      'R-A': `${CHAT} [data-iui-id="ra-options"]`,
      'R-B': `${CHAT} [data-iui-id="rb-case"]`,
      'R-C': `${CHAT} [data-iui-id="rc-form"] .iui-form`,
      'R-D': `${CHAT} [data-iui-id="rd"]`,
    },
    async ask(question) {
      await page.locator('.navitem[data-p="chat"]').click();
      await page.locator('.addcap').click();
      await page.locator('#capTabs').getByRole('button', { name: '技能', exact: true }).click();
      await page.locator('#capList .cap-opt', { hasText: '智能填单' }).click();
      await page.locator('#capList .cap-opt.sel', { hasText: '智能填单' }).waitFor();
      await page.locator('#capPop .ft button').click();
      await page.locator('#capPop').waitFor({ state: 'detached' });
      await page.locator('#selCaps .sc', { hasText: '智能填单' }).waitFor();
      await page.locator('#chatIn').fill(question);
      await page.locator('#chatIn').press('Enter');
      await page.locator(`${CHAT} [data-iui-id="ra-options"]`).waitFor();
    },
    async pick(key) {
      const cards = page.locator(`${CHAT} [data-iui-id="rb-upload"]`);
      const before = await cards.count();
      await page.locator(`${CHAT} [data-iui-id="ra-opt-${key}"] button`).click();
      await cards.nth(before).waitFor();
    },
    clickUpload: async () => {
      await button('rb-upload').click();
    },
    clickAutoDetect: async () => {
      await button('ra-auto').click();
    },
    waitDraft: async () => {
      await page.locator(`${CHAT} [data-iui-id="rc-form"]`).last().waitFor();
    },
    async openFullscreen() {
      await button('rc-open').click();
      await page.locator('.iui-surface--fullscreen').waitFor();
    },
    async closeFullscreen() {
      await page.locator('.iui-surface--fullscreen .iui-surface__close').click();
      await page.locator('.iui-surface--fullscreen').waitFor({ state: 'detached' });
    },
    clickReturn: async () => {
      await button('fs-close', 'fullscreen').click();
      await page.locator('.iui-surface--fullscreen').waitFor({ state: 'detached' });
    },
    clickSubmit: async () => {
      await button('rc-submit').click();
    },
    clickSubmitFullscreen: async () => {
      await button('fs-submit', 'fullscreen').click();
    },
    async waitReceipt() {
      await page.locator(`${CHAT} [data-iui-id="rd"]`).last().waitFor();
    },
    clickRecheck: async () => {
      await button('fs-recheck', 'fullscreen').click();
    },
    clickResetAll: async () => {
      await button('fs-reset-all', 'fullscreen').click();
    },
    field(scope, key, part = 'value') {
      // 内嵌与全屏各有一份表单：只在当前模式显示的那一份里找字段。
      const root = scope === 'inline' ? `${CHAT} [data-iui-id="rc-form"]` : '.iui-surface--fullscreen [data-iui-id="fs-form"]';
      const path = `/fields/${fieldKey(key)}`;
      const selector = part === 'value'
        ? `${root} [data-iui-path="${path}"] .iui-field__value`
        : `${root} [data-iui-path="${path}"] .iui-field__reset`;
      return page.locator(selector).last();
    },
    editedCount: (scope) => page.locator(scope === 'inline' ? `${CHAT} [data-iui-id="rc-form"] .iui-form__badge` : '.iui-surface--fullscreen [data-iui-id="fs-pill-edit"] .iui-text').last(),
    firstScreenCheck: () => page.locator('.iui-surface--fullscreen [data-iui-id="fs-checks"] .iui-issue').first(),
    environment: () => handle.environment(),
    receiptButton(nth, text) {
      return page.locator(`${CHAT} [data-iui-id="rd"]`).nth(nth).locator('button', { hasText: text });
    },
    receiptMessage(nth) {
      return page.locator(`${CHAT} .msg`, { has: page.locator('[data-iui-id="rd"]') }).nth(nth);
    },
    receiptCard: (nth) => page.locator(`${CHAT} [data-iui-id="rd"]`).nth(nth),
    receiptRoot: (nth) => ({ selector: `${CHAT} .msg:has([data-iui-id="rd"])`, nth }),
    fullscreenRoot: () => page.locator('.iui-surface--fullscreen'),
    toast: () => page.locator('#toast.on'),
    chatScroll: () => scrollState(page, CHAT),
    setChatScroll: (top) => setScroll(page, CHAT, top),
    fullscreenScroll: async () => ({
      fields: await page.locator('.iui-surface--fullscreen [data-iui-id="fs-form"]').evaluate((element) => element.scrollTop),
      side: await page.locator('.iui-surface--fullscreen [data-iui-id="fs-side"]').evaluate((element) => element.scrollTop),
    }),
    setFullscreenScroll: async (fields, side) => {
      await page.locator('.iui-surface--fullscreen [data-iui-id="fs-form"]').evaluate((element, value) => { element.scrollTop = value; }, fields);
      await page.locator('.iui-surface--fullscreen [data-iui-id="fs-side"]').evaluate((element, value) => { element.scrollTop = value; }, side);
    },
    activeElement: () => activeElementOf(page),
  };
}
