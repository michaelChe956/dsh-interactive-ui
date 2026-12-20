import { pathToFileURL } from 'node:url';
import type { Browser, Page } from '@playwright/test';
import {
  DEVICE_SCALE_FACTOR, FROZEN_TIME, FONT_PROBES, RECEIPT_TIME_FORMAT, REQUIRED_FONTS,
  describeMissingReference, inspectReference, normalizeFontFamily,
  type FontProbe, type ReferenceEnvironment, type ReferenceReport,
} from './env.js';

/** 原型把智能填单拆成的四个区域；R-C 另有全屏模式。 */
export type RegionKey = 'R-A' | 'R-B' | 'R-C' | 'R-C@fullscreen' | 'R-D';

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 区域的实时元素盒：clip 是可见部分（视口坐标、CSS 像素），width 与 height 是完整内容盒尺寸。 */
export interface RegionBox {
  readonly clip: Rect;
  /** 向外取整到整像素的可见部分，裁片按它截取。 */
  readonly pixelClip: Rect;
  readonly width: number;
  readonly height: number;
}

/** 区域当前可见部分的无损裁片（内存中的 PNG，不落盘）。 */
export interface RegionCut {
  readonly png: Buffer;
  readonly clip: Rect;
}

/** 一侧的对照环境读数。 */
export interface EnvironmentSnapshot {
  /** 同一浏览器实例的令牌；只在同一测试进程内可比。 */
  readonly instance: number;
  readonly devicePixelRatio: number;
  readonly viewport: { readonly width: number; readonly height: number };
  /** 该侧计算出的字体栈。 */
  readonly fontFamily: { readonly sans: string; readonly mono: string };
  /** 与 env.FONT_PROBES 逐项对应的 measureText 宽度。 */
  readonly probe: readonly number[];
  readonly clock: { readonly now: number; readonly receiptTime: string; readonly timeZone: string };
  /** 仍带过渡或动画的元素数，以及正在运行的动画与过渡数；两者都应为 0。 */
  readonly motion: { readonly animated: number; readonly running: number };
}

/** 字体栈的来源选择器：先取活节点，页面里还没有该节点时读样式表里同选择器的声明。 */
export interface FontSources {
  readonly sans: string;
  readonly mono: string;
}

export interface ReferenceHandle {
  readonly page: Page;
  readonly report: ReferenceReport;
  /** 只读地测量对照环境。 */
  environment(): Promise<EnvironmentSnapshot>;
  /** 从工作台首页进入对话、挂载「智能填单」技能并发送首问，到达 S1。每个新打开的对照页只调用一次。 */
  ask(question: string): Promise<void>;
  /** 点击某一单据类型选项（DOC_TPL 键），追加 R-B。 */
  pickType(key: string): Promise<void>;
  /** 点击最近一张 R-B 的模拟上传，等 R-C 出现（S4）。 */
  uploadCase(): Promise<void>;
  openFullscreen(): Promise<void>;
  closeFullscreen(): Promise<void>;
  /** 点击确认提交，等 R-D 出现（S10）。 */
  submit(): Promise<void>;
  /**
   * 原型里的模板、案例包与案例数据的 JSON：只供像素对照入口在内存里转交给实现页，不落盘、不进日志。
   * 三个常量是原型脚本的顶层声明，按原名读取；不执行任何原型函数。
   */
  readData(): Promise<string>;
  /** 取区域最近一次出现的实时元素盒；区域不存在、不可见或被遮挡时抛错。 */
  region(key: RegionKey): Promise<RegionBox>;
  /** 截取区域当前可见部分。 */
  capture(key: RegionKey): Promise<RegionCut>;
}

/** 同一浏览器实例的令牌：按 Browser 对象在本进程内编号。 */
const instances = new WeakMap<Browser, number>();
let instanceCount = 0;

function instanceOf(page: Page): number {
  const browser = page.context().browser();
  if (!browser) throw new Error('[parity] 无法判定页面所属的浏览器实例');
  let instance = instances.get(browser);
  if (instance === undefined) {
    instance = ++instanceCount;
    instances.set(browser, instance);
  }
  return instance;
}

/** 原型里承载两个字体栈的选择器：正文取 body，等宽取 .code。 */
const REFERENCE_FONTS: FontSources = { sans: 'body', mono: '.code' };

const STACK_LABEL: Readonly<Record<FontProbe['stack'], string>> = { sans: '正文', mono: '等宽' };

/**
 * 禁用过渡与动画（两侧必须同样施加，样式断言才取到过渡结束值），并把两侧的全屏遮罩与卡头放进同一合成方式。
 * 遮罩未提升为合成层时，半透明遮罩与面板阴影下的渐变会因页面其余部分不同而相差 ±1 级；
 * 卡头留在遮罩层内时，胶囊圆角的抗锯齿会随图块划分相差 ±1 级。两侧同样提示 will-change 后按同一方式栅格化。
 */
export const FREEZE_MOTION_CSS =
  '*,*::before,*::after{transition:none!important;animation:none!important}'
  + '#fillViewer,.iui-surface--fullscreen,#fillViewer .fv-hd,.iui-surface--fullscreen [data-iui-id="fs-head"]{will-change:transform}';

export async function measureEnvironment(page: Page, fonts: FontSources): Promise<EnvironmentSnapshot> {
  const measured = await page.evaluate(async ({ fonts, probes, receiptFormat }) => {
    await document.fonts.ready;
    const declaration = (selector: string): string => {
      const live = document.querySelector(selector);
      if (live) return getComputedStyle(live).fontFamily;
      for (const sheet of document.styleSheets) {
        for (const rule of sheet.cssRules) {
          if (rule instanceof CSSStyleRule && rule.selectorText.split(',').map((item) => item.trim()).includes(selector) && rule.style.fontFamily) {
            return rule.style.fontFamily;
          }
        }
      }
      throw new Error(`[parity] 读不到字体声明：${selector}`);
    };
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('[parity] 无法创建 Canvas 2D 上下文');
    const fontFamily = { sans: declaration(fonts.sans), mono: declaration(fonts.mono) };
    const probe = probes.map((probe) => {
      context.font = `${probe.size}px ${fontFamily[probe.stack]}`;
      return context.measureText(probe.text).width;
    });
    // 逐个元素读计算值：只有根元素的读数看不出页面里的过渡是否真的被禁用。
    const seconds = (value: string) => value.split(',').some((part) => parseFloat(part) > 0);
    let animated = 0;
    for (const element of document.querySelectorAll('*')) {
      const style = getComputedStyle(element);
      if (seconds(style.transitionDuration) || seconds(style.animationDuration)) animated += 1;
    }
    return {
      devicePixelRatio: window.devicePixelRatio,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      fontFamily,
      probe,
      clock: {
        now: Date.now(),
        receiptTime: new Date().toLocaleString('zh-CN', receiptFormat),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      motion: { animated, running: document.getAnimations().length },
    };
  }, { fonts, probes: FONT_PROBES, receiptFormat: RECEIPT_TIME_FORMAT });
  return { ...measured, instance: instanceOf(page) };
}

function environmentProblems(snapshot: EnvironmentSnapshot): string[] {
  const problems: string[] = [];
  if (snapshot.devicePixelRatio !== DEVICE_SCALE_FACTOR) {
    problems.push(`DPR 是 ${snapshot.devicePixelRatio}，未钉死为 ${DEVICE_SCALE_FACTOR}`);
  }
  for (const stack of ['sans', 'mono'] as const) {
    if (normalizeFontFamily(snapshot.fontFamily[stack]) !== REQUIRED_FONTS[stack]) {
      problems.push(`${STACK_LABEL[stack]}字体栈是 ${snapshot.fontFamily[stack]}，应为 ${REQUIRED_FONTS[stack]}`);
    }
  }
  if (snapshot.clock.now !== FROZEN_TIME) problems.push(`时钟停在 ${snapshot.clock.now}，未冻结到 ${FROZEN_TIME}`);
  const { animated, running } = snapshot.motion;
  if (animated !== 0 || running !== 0) problems.push(`过渡或动画未禁用（${animated} 个元素仍带过渡或动画，运行中 ${running}）`);
  return problems;
}

/** 分册 §1 守卫：两侧各自满足绝对要求，且实例、视口、字体解析与时钟一致；任一不成立即抛错。 */
export function assertSameEnvironment(a: EnvironmentSnapshot, b: EnvironmentSnapshot): void {
  const problems = [...environmentProblems(a), ...environmentProblems(b)];
  if (a.instance !== b.instance) problems.push(`两侧不是同一浏览器实例（${a.instance} / ${b.instance}）`);
  if (a.viewport.width !== b.viewport.width || a.viewport.height !== b.viewport.height) {
    problems.push(`两侧视口不同（${a.viewport.width}×${a.viewport.height} / ${b.viewport.width}×${b.viewport.height}）`);
  }
  for (const stack of ['sans', 'mono'] as const) {
    if (normalizeFontFamily(a.fontFamily[stack]) !== normalizeFontFamily(b.fontFamily[stack])) {
      problems.push(`两侧${STACK_LABEL[stack]}字体栈不同（${a.fontFamily[stack]} / ${b.fontFamily[stack]}）`);
    }
  }
  a.probe.forEach((width, index) => {
    if (width !== b.probe[index]) problems.push(`字体探针「${FONT_PROBES[index]?.text}」宽度不同（${width} / ${b.probe[index]}）`);
  });
  const sameClock = a.clock.now === b.clock.now && a.clock.receiptTime === b.clock.receiptTime && a.clock.timeZone === b.clock.timeZone;
  if (!sameClock) problems.push(`两侧时钟不同（${JSON.stringify(a.clock)} / ${JSON.stringify(b.clock)}）`);
  if (problems.length > 0) throw new Error(`[parity] 对照环境不成立：\n- ${problems.join('\n- ')}`);
}

/** 区域在原型里的位置：anchor 是区域内一定存在的节点，host 是承载区域的节点。 */
interface RegionSpec {
  readonly anchor: string;
  readonly host: string;
  /** content：消息内容盒（去掉 1px 边框与 11px 14px 内边距）；border：面板的 border box。 */
  readonly box: 'content' | 'border';
}

const REGIONS: Readonly<Record<RegionKey, RegionSpec>> = {
  'R-A': { anchor: '#chatBody .type-pick', host: '.msg', box: 'content' },
  'R-B': { anchor: '#chatBody .case-hint', host: '.msg', box: 'content' },
  'R-C': { anchor: '#chatBody .fill-card', host: '.msg', box: 'content' },
  'R-C@fullscreen': { anchor: '#fillViewer.on .fv-panel', host: '.fv-panel', box: 'border' },
  'R-D': { anchor: '#chatBody .qf-card', host: '.msg', box: 'content' },
};

interface Edges {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface LiveRegion {
  readonly box: Rect;
  readonly visible: Rect;
}

/**
 * 只读测量一条消息的区域：anchor 是区域内一定存在的节点，host 是承载它的消息气泡。
 * 滚动到可见、内部滚动归零后，取宿主的实时元素盒与它在各层滚动视口内的可见部分。
 * 原型页与示例页共用：两侧的气泡都是 .msg，只是区域内的锚点不同。
 */
export async function measureMessage(page: Page, anchor: string, options: { readonly host?: string; readonly nth?: number } = {}): Promise<RegionBox> {
  const { box, visible } = await measureRegion(page, { anchor, host: options.host ?? '.msg', box: 'content' }, options.nth);
  return { clip: visible, pixelClip: pixelClipOf(visible), width: box.width, height: box.height };
}

/** 只读测量区域：滚动到可见、内部滚动归零后，取宿主的实时元素盒与它在各层滚动视口内的可见部分。 */
async function measureRegion(page: Page, key: RegionKey | RegionSpec, nth?: number): Promise<LiveRegion> {
  const { anchor, host, box } = typeof key === 'string' ? REGIONS[key] : key;
  const all = page.locator(anchor);
  if (await all.count() === 0) throw new Error(`[parity] 区域 ${anchor} 不存在：状态尚未到达`);
  const located = nth === undefined ? all.last() : all.nth(nth);
  // 鼠标归位到没有悬停样式的左上角，两侧在同样的指针状态下取区域。
  await page.mouse.move(0, 0);
  return located.evaluate((element, { host, box }) => {
    const target = element.closest(host);
    if (!target) throw new Error(`[parity] 区域宿主 ${host} 缺失`);
    // 区域内部滚动位置归零。
    for (const scroller of [target, ...target.querySelectorAll<HTMLElement>('*')]) {
      if (scroller.scrollTop !== 0) scroller.scrollTop = 0;
      if (scroller.scrollLeft !== 0) scroller.scrollLeft = 0;
    }
    const edgesOf = (): Edges => {
      const rect = target.getBoundingClientRect();
      const edges: Edges = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      if (box === 'border') return edges;
      const style = getComputedStyle(target);
      edges.left += parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
      edges.top += parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop);
      edges.right -= parseFloat(style.borderRightWidth) + parseFloat(style.paddingRight);
      edges.bottom -= parseFloat(style.borderBottomWidth) + parseFloat(style.paddingBottom);
      return edges;
    };
    // 把区域顶边滚到滚动视口顶边；滚动容器能滚多少滚多少。
    for (let node = target.parentElement; node; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) {
        node.scrollTop += edgesOf().top - node.getBoundingClientRect().top;
      }
    }
    const boxEdges = edgesOf();
    const visible: Edges = { ...boxEdges };
    const clipTo = (node: Element) => {
      const frame = node.getBoundingClientRect();
      visible.left = Math.max(visible.left, frame.left);
      visible.top = Math.max(visible.top, frame.top);
      visible.right = Math.min(visible.right, frame.right);
      visible.bottom = Math.min(visible.bottom, frame.bottom);
    };
    clipTo(document.documentElement);
    for (let node = target.parentElement; node; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) clipTo(node);
    }
    if (visible.right <= visible.left || visible.bottom <= visible.top) throw new Error('[parity] 区域不在可见视口内');
    // 九点取样的命中节点必须落在宿主内，否则区域被其它节点遮挡。
    for (const fx of [0.1, 0.5, 0.9]) {
      for (const fy of [0.1, 0.5, 0.9]) {
        const hit = document.elementFromPoint(
          visible.left + (visible.right - visible.left) * fx,
          visible.top + (visible.bottom - visible.top) * fy,
        );
        if (!hit || !(hit === target || target.contains(hit))) throw new Error('[parity] 区域被其它节点遮挡');
      }
    }
    return {
      box: { x: boxEdges.left, y: boxEdges.top, width: boxEdges.right - boxEdges.left, height: boxEdges.bottom - boxEdges.top },
      visible: { x: visible.left, y: visible.top, width: visible.right - visible.left, height: visible.bottom - visible.top },
    };
  }, { host, box });
}

/** 向外取整到整像素：裁片不重采样，并完整覆盖区域的可见部分。 */
function pixelClipOf(visible: Rect): Rect {
  const left = Math.floor(visible.x);
  const top = Math.floor(visible.y);
  return {
    x: left,
    y: top,
    width: Math.ceil(visible.x + visible.width) - left,
    height: Math.ceil(visible.y + visible.height) - top,
  };
}

/** 只读打开原型对照页：校验基准后钉死视口与 DPR、冻结时钟、禁用过渡；基准缺失时抛错而不是跳过。 */
/** 对照页的时钟方式：fixed 只固定 Date（定时器照常运行）；paused 连定时器一起暂停，由用例显式推进。 */
export type ClockMode = 'fixed' | 'paused';

/** 暂停时钟的安装时刻：比冻结时刻早一小时，页面加载期间的走时都落在这段时间里。 */
const CLOCK_INSTALL_TIME = FROZEN_TIME - 60 * 60 * 1000;

/**
 * 按指定方式把页面时钟钉到冻结时刻；必须在页面加载前调用。
 * paused 用例随后用 page.clock.runFor 推进原型的 setTimeout，瞬时状态（加载文案）可以稳定截取。
 */
export async function freezeClock(page: Page, mode: ClockMode): Promise<void> {
  if (mode === 'paused') {
    await page.clock.install({ time: CLOCK_INSTALL_TIME });
  } else {
    await page.clock.setFixedTime(FROZEN_TIME);
  }
}

/** 页面加载完成后把暂停的时钟对准冻结时刻；fixed 模式下无事可做。 */
export async function alignClock(page: Page, mode: ClockMode): Promise<void> {
  if (mode === 'paused') await page.clock.pauseAt(FROZEN_TIME);
}

export async function openReference(page: Page, env: ReferenceEnvironment, options: { readonly clock?: ClockMode } = {}): Promise<ReferenceHandle> {
  const report = inspectReference(env);
  if (report.missing) throw new Error(`[parity] ${describeMissingReference(report)}`);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.setViewportSize(env.viewport);
  // 时钟按浏览器上下文生效：同一上下文里的实现页随之冻结到同一时刻。
  await freezeClock(page, options.clock ?? 'fixed');
  await page.goto(pathToFileURL(report.path).href);
  await page.addStyleTag({ content: FREEZE_MOTION_CSS });
  await alignClock(page, options.clock ?? 'fixed');
  const snapshot = await measureEnvironment(page, REFERENCE_FONTS);
  const problems = environmentProblems(snapshot);
  if (snapshot.viewport.width !== env.viewport.width || snapshot.viewport.height !== env.viewport.height) {
    problems.push(`视口是 ${snapshot.viewport.width}×${snapshot.viewport.height}，未钉死为 ${env.viewport.width}×${env.viewport.height}`);
  }
  if (problems.length > 0) throw new Error(`[parity] 对照环境未钉死：\n- ${problems.join('\n- ')}`);

  const assertHealthy = (): void => {
    if (pageErrors.length > 0) throw new Error(`[parity] 原型页面脚本异常：${pageErrors[0]}`);
  };
  const region = async (key: RegionKey): Promise<RegionBox> => {
    assertHealthy();
    const { box, visible } = await measureRegion(page, key);
    return { clip: visible, pixelClip: pixelClipOf(visible), width: box.width, height: box.height };
  };
  const draftMessage = () => page.locator('#chatBody .msg', { has: page.locator('.fill-card') }).last();
  return {
    page,
    report,
    async environment() {
      assertHealthy();
      return measureEnvironment(page, REFERENCE_FONTS);
    },
    async ask(question) {
      await page.locator('.navitem[data-p="chat"]').click();
      await page.locator('.addcap').click();
      await page.locator('#capTabs').getByRole('button', { name: '技能', exact: true }).click();
      await page.locator('#capList .cap-opt', { hasText: '智能填单' }).click();
      await page.locator('#capList .cap-opt.sel', { hasText: '智能填单' }).waitFor();
      await page.locator('#capPop .ft button').click();
      await page.locator('#capPop').waitFor({ state: 'hidden' });
      await page.locator('#selCaps .sc', { hasText: '智能填单' }).waitFor();
      await page.locator('#chatIn').fill(question);
      await page.locator('#chatIn').press('Enter');
      await page.locator('#chatBody .type-pick').last().waitFor();
    },
    async pickType(key) {
      const cards = page.locator('#chatBody .case-hint');
      const before = await cards.count();
      await page.locator(`#to_${key}`).click();
      await cards.nth(before).waitFor();
    },
    async uploadCase() {
      await page.locator('#chatBody .msg', { has: page.locator('.case-hint') }).last().locator('.upbtn').click();
      await page.locator('#chatBody .fill-card').last().waitFor();
    },
    async openFullscreen() {
      await draftMessage().locator('.fv-open').click();
      await page.locator('#fillViewer.on').waitFor();
    },
    async closeFullscreen() {
      await page.locator('#fillViewer .fv-hd .x').click();
      await page.locator('#fillViewer.on').waitFor({ state: 'detached' });
    },
    async submit() {
      await draftMessage().locator('.confirm-bar .pri').click();
      await page.locator('#chatBody .qf-card').last().waitFor();
      // 提交后的提示条是固定定位浮层且不参与命中测试，等它退场再取区域。
      await page.locator('#toast.on').waitFor({ state: 'detached' });
    },
    region,
    async readData() {
      assertHealthy();
      // 三个常量是原型脚本的顶层 const，不是 window 的属性；间接 eval 在全局作用域求值，能按名字读到它们。
      return page.evaluate(() => {
        const read = (name: string) => (0, eval)(name);
        return JSON.stringify({ templates: read('DOC_TPL'), bundles: read('CASE_BUNDLE'), cases: read('CASES') });
      });
    },
    async capture(key) {
      const { pixelClip } = await region(key);
      const png = await page.screenshot({ clip: pixelClip });
      return { png, clip: pixelClip };
    },
  };
}
