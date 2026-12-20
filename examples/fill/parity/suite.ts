/**
 * 对照套件：把两侧驱动、三种比较（像素、文字、计算样式）与证据落盘串起来。
 *
 * 独立示例按实际可见视口比较，不拼接页面：对话区按页滚动，逐页截取整个视口；
 * 全屏比较含遮罩的整个可见视口；回执按消息内容盒比较。任何差异都保留掩膜与实现侧裁片。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import type { BrowserContext, Page } from '@playwright/test';
import { openExample, type ExampleHandle } from './example.js';
import { exampleDriver, referenceDriver, type Driver } from './drivers.js';
import { openReference, type ReferenceHandle } from './reference.js';
import { BOX_PAIRS, receiptScope, type CardKey } from './selectors.js';
import {
  boxReadings, comparePixels, diffBoxReadings, diffTextRuns, openBlankPage, settleRendering, textRuns,
  type PixelComparison, type TextRoot,
} from './compare.js';
import { readReferenceEnv } from './env.js';
import type { MatrixViewport } from '../../../e2e/parity.matrix.js';

export interface Pair {
  readonly reference: Driver;
  readonly example: Driver;
  /** 只做像素解码的空白页。 */
  readonly blank: Page;
}

export interface Clip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PixelEntry {
  readonly label: string;
  readonly position: string;
  readonly width: number;
  readonly height: number;
  readonly diffPixels: number;
  readonly bounds: PixelComparison['bounds'];
  readonly samples: PixelComparison['samples'];
  /** 差异证据的文件名（掩膜与实现侧裁片）；没有差异时为 null。 */
  readonly evidence: string | null;
}

export interface StateReport {
  readonly state: string;
  readonly label: string;
  readonly pixels: readonly PixelEntry[];
  /** 尺寸不同的裁片：直接判失败。 */
  readonly sizeMismatches: readonly string[];
  readonly texts: readonly string[];
  readonly styles: readonly string[];
  /** 各区域消息内容盒的完整尺寸：两侧必须相等。 */
  readonly regions: readonly { readonly key: string; readonly reference: readonly [number, number]; readonly actual: readonly [number, number] }[];
}

/** 原型时序的毫秒数（分册 §5），用例推进时钟时用；两侧同步推进。 */
export const PROTOTYPE_TIMING = { parse: 1200, recognize: 600, recognizeToParse: 450, submit: 620, toast: 2200, query: 720, answer: 650 } as const;

/** 两侧同步推进时钟：原型的 setTimeout 与示例的保存合并窗口都靠它结清。 */
export async function advance(pair: Pair, ms: number): Promise<void> {
  await pair.reference.page.clock.runFor(ms);
  await pair.example.page.clock.runFor(ms);
}

/** 打开两侧：同一浏览器上下文、同一视口、同一冻结时刻；原型数据只在内存里转交。 */
export async function openPair(context: BrowserContext, viewport: MatrixViewport, options: { readonly presentation?: 'demo' | 'production' } = {}): Promise<Pair> {
  const referencePage = await context.newPage();
  const referenceHandle: ReferenceHandle = await openReference(referencePage, readReferenceEnv(viewport), { clock: 'paused' });
  const data = await referenceHandle.readData();
  const examplePage = await context.newPage();
  const exampleHandle: ExampleHandle = await openExample(examplePage, readReferenceEnv(viewport), { clock: 'paused', reference: data, presentation: options.presentation });
  const blank = await openBlankPage(context);
  const pair: Pair = { reference: referenceDriver(referenceHandle), example: exampleDriver(exampleHandle), blank };
  // 两侧都等到首帧稳定（系统字体就绪）再开始比较。
  await settleRendering(referencePage);
  await settleRendering(examplePage);
  return pair;
}

/* ---------- 读数 ---------- */

/** 只读地取一条消息内容盒的可见部分：不滚动、不改内部滚动位置。 */
async function visibleClip(driver: Driver, key: CardKey, nth?: number): Promise<{ clip: Clip; width: number; height: number }> {
  const anchor = driver.anchor[key as 'R-A' | 'R-B' | 'R-C' | 'R-D'];
  // 回执按序号取：宿主的流转卡与回执卡同一套类名，不能靠文档顺序区分。
  const target = key === 'R-D' ? driver.receiptCard(nth ?? -1) : driver.page.locator(anchor).last();
  return target.evaluate((element) => {
    const host = element.closest('.msg');
    if (!host) throw new Error('区域不在消息里');
    const rect = host.getBoundingClientRect();
    const style = getComputedStyle(host);
    const left = rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    const top = rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop);
    const right = rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
    const bottom = rect.bottom - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom);
    let visible = { left, top, right, bottom };
    const clipTo = (node: Element) => {
      const frame = node.getBoundingClientRect();
      visible = {
        left: Math.max(visible.left, frame.left),
        top: Math.max(visible.top, frame.top),
        right: Math.min(visible.right, frame.right),
        bottom: Math.min(visible.bottom, frame.bottom),
      };
    };
    clipTo(document.documentElement);
    for (let node = host.parentElement; node; node = node.parentElement) {
      const overflow = getComputedStyle(node);
      if (overflow.overflowX !== 'visible' || overflow.overflowY !== 'visible') clipTo(node);
    }
    return {
      clip: { x: visible.left, y: visible.top, width: visible.right - visible.left, height: visible.bottom - visible.top },
      width: right - left,
      height: bottom - top,
    };
  });
}

type RegionReading = { readonly key: string; readonly reference: readonly [number, number]; readonly actual: readonly [number, number] };

async function measureRegions(pair: Pair, cards: readonly CardKey[], fullscreen: boolean): Promise<readonly RegionReading[]> {
  const regions: RegionReading[] = [];
  for (const card of cards) {
    if (card === 'R-C@fullscreen') {
      if (!fullscreen) continue;
      const [reference, actual] = await Promise.all([
        pair.reference.fullscreenRoot().locator('.fv-panel').evaluate((element) => { const r = element.getBoundingClientRect(); return [r.width, r.height] as [number, number]; }),
        pair.example.fullscreenRoot().locator('.iui-surface__panel').evaluate((element) => { const r = element.getBoundingClientRect(); return [r.width, r.height] as [number, number]; }),
      ]);
      regions.push({ key: card, reference, actual });
      continue;
    }
    const [reference, actual] = await Promise.all([visibleClip(pair.reference, card), visibleClip(pair.example, card)]);
    regions.push({ key: card, reference: [reference.width, reference.height], actual: [actual.width, actual.height] });
  }
  return regions;
}

/** 文字与盒子的文字根：对话页内容区、打开的全屏层与显示中的提示条。 */
function textRoots(driver: Driver, fullscreen: boolean): TextRoot[] {
  const roots: TextRoot[] = [{ selector: '#content' }];
  if (fullscreen) roots.push({ selector: driver.side === 'reference' ? '#fillViewer.on' : '.iui-surface--fullscreen' });
  roots.push({ selector: '#toast.on' });
  return roots;
}

async function collectTexts(pair: Pair, label: string, fullscreen: boolean): Promise<string[]> {
  const problems: string[] = [];
  const roots = textRoots(pair.reference, fullscreen);
  const actualRoots = textRoots(pair.example, fullscreen);
  for (const [index, root] of roots.entries()) {
    const actual = actualRoots[index]!;
    const present = await pair.reference.page.locator(root.selector).count();
    const actualPresent = await pair.example.page.locator(actual.selector).count();
    if (present === 0 && actualPresent === 0) continue;
    if (present === 0 || actualPresent === 0) {
      problems.push(`${label}：文字根 ${root.selector} 一侧不存在（原型 ${present > 0} / 示例 ${actualPresent > 0}）`);
      continue;
    }
    problems.push(...diffTextRuns(await textRuns(pair.reference.page, root), await textRuns(pair.example.page, actual), `${label} ${root.selector}`));
  }
  return problems;
}

async function collectStyles(pair: Pair, label: string, cards: readonly CardKey[], receipt?: number): Promise<string[]> {
  // 回执的盒子只在目标回执消息里找；其余区域不限定范围。
  const list = cards.flatMap((card) => BOX_PAIRS[card].map((box) => ({ box, scope: card === 'R-D' ? receiptScope(receipt) : undefined })));
  if (list.length === 0) return [];
  const [reference, actual] = await Promise.all([
    boxReadings(pair.reference.page, list.map(({ box, scope }) => ({ name: box.name, selector: box.reference, nth: box.nth, ...(scope === undefined ? {} : { scope: scope.reference }) }))),
    boxReadings(pair.example.page, list.map(({ box, scope }) => ({ name: box.name, selector: box.actual, nth: box.nth, ...(scope === undefined ? {} : { scope: scope.actual }) }))),
  ]);
  return diffBoxReadings(reference, actual).map((problem) => `${label}：${problem}`);
}

/* ---------- 证据 ---------- */

/** 证据目录：被 git 忽略的 e2e/artifacts/parity/。只写差异掩膜与实现侧裁片，不落原型裁片。 */
const evidenceDirectory = new URL('../../../e2e/artifacts/parity/', import.meta.url);

async function compareShot(pair: Pair, slug: string, label: string, position: string, referenceClip?: Clip, actualClip?: Clip): Promise<PixelEntry | string> {
  // 上一步的点击会让指针停在某个控件上：滚动或新消息出现后，两侧指针下方未必是同一个控件。先把鼠标停到两侧同一处空白，
  // 悬停态不取决于上一次点击落在哪里。
  await Promise.all([pair.reference.page.mouse.move(700, 2), pair.example.page.mouse.move(700, 2)]);
  // 每次截图前两侧都整体重画，见 settleRendering。
  await Promise.all([settleRendering(pair.example.page), settleRendering(pair.reference.page)]);
  const [actual, reference] = await Promise.all([
    pair.example.page.screenshot({ caret: 'hide', ...(actualClip === undefined ? {} : { clip: actualClip }) }),
    pair.reference.page.screenshot({ caret: 'hide', ...(referenceClip === undefined ? {} : { clip: referenceClip }) }),
  ]);
  const result = await comparePixels(pair.blank, reference, actual);
  if (result.kind === 'size-mismatch') {
    return `${label} ${position}：裁片尺寸不同（原型 ${result.reference.join('×')} / 示例 ${result.actual.join('×')}）`;
  }
  const comparison = result.comparison;
  const entry: PixelEntry = {
    label, position, width: comparison.width, height: comparison.height, diffPixels: comparison.diffPixels,
    bounds: comparison.bounds, samples: comparison.samples, evidence: null,
  };
  if (comparison.diffPixels === 0) return entry;
  await mkdir(evidenceDirectory, { recursive: true });
  const base = `${slug}-${label}-${position}`;
  await writeFile(new URL(`${base}-mask.png`, evidenceDirectory), Buffer.from(comparison.mask, 'base64'));
  await writeFile(new URL(`${base}-actual.png`, evidenceDirectory), actual);
  return { ...entry, evidence: `${base}-mask.png` };
}

/* ---------- 三种比较 ---------- */

/** 对话区的分页滚动位置：从顶部到底部，每页略作重叠；两侧用同一组位置，最多 6 页。 */
async function chatPositions(pair: Pair): Promise<number[]> {
  const state = await pair.reference.chatScroll();
  const step = Math.max(200, state.clientHeight - 24);
  const positions: number[] = [];
  for (let top = 0; top < state.max && positions.length < 5; top += step) positions.push(top);
  positions.push(state.max);
  return positions;
}

/**
 * 内联状态：对话区分页截取整个视口，外加文字、计算样式与区域尺寸。
 * pages 为 ends 时只截首尾两屏（逐类巡检用），其余情况覆盖整个滚动范围。
 */
export async function compareInline(pair: Pair, state: string, label: string, cards: readonly CardKey[], slug: string, pages: 'all' | 'ends' = 'all'): Promise<StateReport> {
  const pixels: PixelEntry[] = [];
  const sizeMismatches: string[] = [];
  const all = await chatPositions(pair);
  const positions = pages === 'ends' && all.length > 2 ? [all[0]!, all.at(-1)!] : all;
  for (const top of positions) {
    await pair.reference.setChatScroll(top);
    await pair.example.setChatScroll(top);
    const result = await compareShot(pair, slug, label, `scroll-${top}`);
    if (typeof result === 'string') sizeMismatches.push(result);
    else pixels.push(result);
  }
  // 文字与盒子的几何在对话区顶部读取：两侧的滚动位置一致，行盒坐标才可比。
  await pair.reference.setChatScroll(0);
  await pair.example.setChatScroll(0);
  const [texts, styles, regions] = await Promise.all([
    collectTexts(pair, label, false),
    collectStyles(pair, label, cards),
    measureRegions(pair, cards, false),
  ]);
  return { state, label, pixels, sizeMismatches, texts, styles, regions };
}

/** 全屏状态：比较含遮罩的整个可见视口，两列滚动位置归零。 */
export async function compareFullscreen(pair: Pair, state: string, label: string, slug: string): Promise<StateReport> {
  await pair.reference.setFullscreenScroll(0, 0);
  await pair.example.setFullscreenScroll(0, 0);
  const shot = await compareShot(pair, slug, label, 'viewport');
  const [texts, styles, regions] = await Promise.all([
    collectTexts(pair, label, true),
    collectStyles(pair, label, ['R-C@fullscreen']),
    measureRegions(pair, ['R-C@fullscreen'], true),
  ]);
  return {
    state, label,
    pixels: typeof shot === 'string' ? [] : [shot],
    sizeMismatches: typeof shot === 'string' ? [shot] : [],
    texts, styles, regions,
  };
}

/**
 * 把第 nth 张回执滚到对话区顶部或底部。
 * 滚动位置只能取整，而回执上方宿主消息的小数高度两侧未必相同：先把回执消息的上边距补到整数内容坐标
 * （只动消息自己的外边距，不改消息内容盒），两侧回执才落在同一亚像素位置。
 */
async function alignReceipt(driver: Driver, nth: number, align: 'top' | 'bottom'): Promise<void> {
  await driver.receiptMessage(nth).evaluate((element, mode) => {
    const body = document.querySelector('#chatBody');
    if (body === null || !(element instanceof HTMLElement)) return;
    element.dataset.parityReceipt = '1';
    const contentTop = (): number => element.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
    // 每条消息只补一次：第二次对齐时它已经在整数坐标上，不能再按新的小数部分重算。
    if (element.dataset.parityMarginTop === undefined) {
      element.dataset.parityMarginTop = getComputedStyle(element).marginTop;
      const current = contentTop();
      const shift = (1 - (current - Math.floor(current))) % 1;
      element.style.marginTop = `${parseFloat(element.dataset.parityMarginTop ?? '0') + shift}px`;
    }
    const top = contentTop();
    const height = element.offsetHeight;
    body.scrollTop = mode === 'top' ? top - 12 : top + height - body.clientHeight + 12;
  }, align);
}

/**
 * 回执对齐用的样式，两侧同样施加，只在比较回执期间存在。
 * - 垫高：回执是最后一条消息时滚动会被钳在对话区底部，两侧只要下方内容高度略有不同，回执就落不到同一位置。
 * - 合成层：回执上方宿主消息的小数高度两侧不同，回执消息的祖先因此停在不同的小数偏移上，几何完全一致时
 *   渐变与圆角仍会相差 ±1 级；把目标回执消息各自提升为合成层后，它的栅格化不再取决于祖先的偏移。
 */
const RECEIPT_ALIGN_CSS = '#chatBody::after{content:"";display:block;height:100vh}#chatBody .msg[data-parity-receipt]{will-change:transform}';

/** 回执状态：目标回执分别对齐对话区顶部与底部，比较它的消息内容盒裁片、文字与计算样式。 */
export async function compareReceipt(pair: Pair, nth: number, state: string, label: string, slug: string): Promise<StateReport> {
  const pixels: PixelEntry[] = [];
  const sizeMismatches: string[] = [];
  const spacers = await Promise.all([pair.reference.page.addStyleTag({ content: RECEIPT_ALIGN_CSS }), pair.example.page.addStyleTag({ content: RECEIPT_ALIGN_CSS })]);
  try {
  for (const align of ['top', 'bottom'] as const) {
    await alignReceipt(pair.reference, nth, align);
    await alignReceipt(pair.example, nth, align);
    const [reference, actual] = await Promise.all([visibleClip(pair.reference, 'R-D', nth), visibleClip(pair.example, 'R-D', nth)]);
    if (Math.abs(reference.width - actual.width) > 0.01 || Math.abs(reference.height - actual.height) > 0.01) {
      sizeMismatches.push(`${label}：回执内容盒尺寸不同（原型 ${reference.width}×${reference.height} / 示例 ${actual.width}×${actual.height}）`);
      continue;
    }
    const result = await compareShot(pair, slug, label, align, reference.clip, actual.clip);
    if (typeof result === 'string') sizeMismatches.push(result);
    else pixels.push(result);
  }
  // 回执文字只在目标消息内比较：其后的审批问答等宿主消息不属于区域。
  const texts = diffTextRuns(await textRuns(pair.reference.page, pair.reference.receiptRoot(nth)), await textRuns(pair.example.page, pair.example.receiptRoot(nth)), `${label} 回执`);
  const styles = await collectStyles(pair, label, ['R-D'], nth);
  return { state, label, pixels, sizeMismatches, texts, styles, regions: [] };
  } finally {
    for (const spacer of spacers) await spacer.evaluate((node) => node.remove());
  }
}

/** 一份报告的像素差异数之和。 */
export function totalDiffPixels(report: StateReport): number {
  return report.pixels.reduce((sum, entry) => sum + entry.diffPixels, 0);
}

/** 报告的可读摘要：像素、尺寸、文字与样式差异逐条列出（每类最多 12 条）。 */
export function summarize(report: StateReport): string {
  const lines = [`[${report.state}] ${report.label}：差异像素 ${totalDiffPixels(report)}`];
  const push = (title: string, items: readonly string[]): void => {
    if (items.length === 0) return;
    lines.push(`${title}（${items.length} 条）：`);
    for (const item of items.slice(0, 12)) lines.push(`  - ${item}`);
    if (items.length > 12) lines.push(`  - …另有 ${items.length - 12} 条`);
  };
  push('尺寸不同', report.sizeMismatches);
  for (const entry of report.pixels) {
    if (entry.diffPixels > 0) {
      lines.push(`  像素差异 ${entry.diffPixels}（${entry.position} ${entry.width}×${entry.height}，包围盒 ${JSON.stringify(entry.bounds)}，证据 ${entry.evidence ?? '无'}）`);
    }
  }
  push('文字差异', report.texts);
  push('计算样式差异', report.styles);
  for (const region of report.regions) {
    if (region.reference[0] !== region.actual[0] || region.reference[1] !== region.actual[1]) {
      lines.push(`  区域尺寸不同 ${region.key}（原型 ${region.reference.join('×')} / 示例 ${region.actual.join('×')}）`);
    }
  }
  return lines.join('\n');
}

/** 一份报告是否全部一致：像素、尺寸、文字、计算样式与区域尺寸都没有差异。 */
export function isClean(report: StateReport): boolean {
  const regionsDiffer = report.regions.some((region) => region.reference[0] !== region.actual[0] || region.reference[1] !== region.actual[1]);
  return totalDiffPixels(report) === 0 && report.sizeMismatches.length === 0 && report.texts.length === 0 && report.styles.length === 0 && !regionsDiffer;
}

/** 报告里可序列化的部分：用于写进被忽略的证据目录（每格最多保留 3 个采样）。 */
export function reportData(report: StateReport): StateReport {
  return {
    ...report,
    pixels: report.pixels.map((entry) => ({ ...entry, samples: entry.samples.slice(0, 3) })),
  };
}
