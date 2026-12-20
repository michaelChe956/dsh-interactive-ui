/**
 * 同环境比较：浏览器 Canvas 解码两侧无损裁片，相同颜色空间读 ImageData，逐像素按 RGBA 通道比较。
 *
 * 尺寸不同直接判失败；每个像素任一通道不同即累计差异，不忽略抗锯齿、无容差、无附加比较依赖。
 * 另给出文本与计算样式两份结构化差异，便于定位像素差来自哪一行文字或哪一个盒子。
 */
import type { BrowserContext, Page } from '@playwright/test';
import { pathToFileURL } from 'node:url';

/** 一次像素比较的统计。 */
export interface PixelComparison {
  readonly width: number;
  readonly height: number;
  readonly diffPixels: number;
  /** 差异像素的包围盒（裁片内坐标）；没有差异时为 null。 */
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /** 差异掩膜：白色为有差异的像素，其余透明；base64 PNG，没有差异时为空串。 */
  readonly mask: string;
  /** 最多 8 个差异采样的坐标与两侧 RGBA。 */
  readonly samples: readonly { readonly x: number; readonly y: number; readonly reference: readonly number[]; readonly actual: readonly number[] }[];
}

export type PixelResult =
  | { readonly kind: 'compared'; readonly comparison: PixelComparison }
  | { readonly kind: 'size-mismatch'; readonly reference: readonly [number, number]; readonly actual: readonly [number, number] };

/** 文本节点在页面上的实际渲染：规范化后的文字、各行盒与所在元素的计算样式。 */
export interface TextRun {
  readonly text: string;
  readonly rects: readonly (readonly [number, number, number, number])[];
  readonly style: Readonly<Record<string, string>>;
}

/** 逐项对比的文字样式：字体、字号、字重、行高、颜色与影响换行的属性。 */
export const TEXT_STYLE_PROPS: readonly string[] = [
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'color',
  'backgroundColor', 'textDecorationLine', 'textTransform', 'visibility', 'opacity', 'whiteSpace', 'textAlign',
  'webkitLineClamp', 'textShadow', 'fontVariantNumeric', 'fontStretch',
];

/** 逐项对比的盒子样式：分册 §7 表里出现过的属性。 */
export const BOX_STYLE_PROPS: readonly string[] = [
  'display', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color', 'backgroundColor', 'backgroundImage',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderTopStyle', 'borderTopColor',
  'borderRadius', 'boxShadow', 'gap', 'gridTemplateColumns', 'maxHeight', 'overflowY', 'float', 'textAlign', 'cursor',
  'transitionDuration', 'opacity', 'verticalAlign', 'whiteSpace', 'minHeight', 'maxWidth', 'flexGrow', 'alignItems',
];

export interface BoxReading {
  readonly rect: readonly [number, number, number, number];
  readonly style: Readonly<Record<string, string>>;
}

/**
 * 范围限定：先按选择器（可再按包含的文字）找出若干祖先，取第 nth 个（缺省最后一个），
 * 之后的选择器只在它里面查。同结构的卡片靠文字区分，例如原型里的回执卡与流转卡。
 */
export interface ScopeSelector {
  readonly selector: string;
  readonly text?: string | undefined;
  readonly nth?: number | undefined;
}

/** 一个待读盒子的定位：名称、选择器与可选下标（缺省取最后一个匹配）。 */
export interface BoxTarget {
  readonly name: string;
  readonly selector: string;
  readonly nth?: number | undefined;
  readonly scope?: ScopeSelector | undefined;
}

/** 一对对应的盒子：原型选择器与示例选择器指向同一块内容。 */
export interface BoxPair {
  readonly name: string;
  readonly reference: string;
  readonly actual: string;
  /** 取第几个匹配的数字下标；缺省为最后一个。 */
  readonly nth?: number;
}

/** 文字根的定位：选择器、可选的文字片段与下标；缺省取最后一个匹配。 */
export interface TextRoot {
  readonly selector: string;
  readonly text?: string | undefined;
  readonly nth?: number | undefined;
}

/**
 * 强制整页重新栅格化并等页面渲染稳定。
 * 浏览器只重画脏图块时，抗锯齿边缘可能与整体重画相差 ±1 级（实测侧栏按钮的圆角）；
 * 两侧都在截图前把根元素隐藏再显示一次，布局、滚动位置都不变，所有图块整体重画，
 * 比较的就是同一种栅格化方式的结果。改视口尺寸反而会带来一段不稳定的过渡栅格，不用。
 * 系统字体不在 document.fonts 里，首次排版可能先画占位，等字体数据到达后才重绘：
 * 连续两帧截图相同才算稳定；页面时钟被用例暂停时也不会有动画干扰。
 */
export async function settleRendering(page: Page): Promise<void> {
  await page.evaluate(() => {
    const root = document.documentElement;
    root.style.setProperty('visibility', 'hidden');
    void root.offsetHeight;
    root.style.removeProperty('visibility');
  });
  let previous = await page.screenshot({ caret: 'hide' });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    // 页面时钟可能被用例暂停：用测试进程自己的计时来间隔两帧。
    await new Promise((resolve) => setTimeout(resolve, 150));
    const next = await page.screenshot({ caret: 'hide' });
    if (next.equals(previous)) return;
    previous = next;
  }
}

/** 专用空白页的地址：像素解码只在这个页面里进行，不触碰任何一侧。 */
export const BLANK_URL = pathToFileURL('/iui-parity-blank.html').href;

export async function openBlankPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.route(BLANK_URL, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>parity</title>' }));
  await page.goto(BLANK_URL);
  return page;
}

/**
 * 在空白页里解码并比较两张裁片：尺寸不同直接判失败；否则逐像素比较 RGBA，
 * 并生成白色差异掩膜。空白页不参与两侧的截图，解码不会改变任一侧的状态。
 */
export async function comparePixels(page: Page, reference: Buffer, actual: Buffer): Promise<PixelResult> {
  return page.evaluate(async ({ referencePng, actualPng, fileUrl }) => {
    if (location.href !== fileUrl) throw new Error('像素比较只能在专用空白页里进行');
    const decode = async (base64: string) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('无法创建 Canvas 2D 上下文');
      context.drawImage(image, 0, 0);
      return { width: canvas.width, height: canvas.height, data: context.getImageData(0, 0, canvas.width, canvas.height).data };
    };
    const [a, b] = await Promise.all([decode(referencePng), decode(actualPng)]);
    if (a.width !== b.width || a.height !== b.height) {
      return { kind: 'size-mismatch', reference: [a.width, a.height], actual: [b.width, b.height] };
    }
    const { width, height, data: left } = a;
    const { data: right } = b;
    const mask = document.createElement('canvas');
    mask.width = width;
    mask.height = height;
    const context = mask.getContext('2d');
    if (!context) throw new Error('无法创建 Canvas 2D 上下文');
    const painted = context.createImageData(width, height);
    let diffPixels = 0;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    const samples = [];
    for (let offset = 0; offset < left.length; offset += 4) {
      if (left[offset] === right[offset] && left[offset + 1] === right[offset + 1]
        && left[offset + 2] === right[offset + 2] && left[offset + 3] === right[offset + 3]) {
        continue;
      }
      const pixel = offset / 4;
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      diffPixels += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      painted.data[offset] = 255;
      painted.data[offset + 1] = 255;
      painted.data[offset + 2] = 255;
      painted.data[offset + 3] = 255;
      if (samples.length < 8) {
        samples.push({
          x, y,
          reference: [left[offset], left[offset + 1], left[offset + 2], left[offset + 3]],
          actual: [right[offset], right[offset + 1], right[offset + 2], right[offset + 3]],
        });
      }
    }
    context.putImageData(painted, 0, 0);
    return {
      kind: 'compared',
      comparison: {
        width, height, diffPixels,
        bounds: diffPixels === 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
        mask: diffPixels === 0 ? '' : mask.toDataURL('image/png').split(',')[1],
        samples,
      },
    };
  }, { referencePng: reference.toString('base64'), actualPng: actual.toString('base64'), fileUrl: BLANK_URL }) as Promise<PixelResult>;
}

/**
 * 收集根节点下所有实际渲染的文字：按文档顺序，每个非空文本节点一条。
 * 两端的可折叠空白被裁掉，内部的空白串折叠成一个空格；没有行盒的节点（不可见）跳过。
 */
export async function textRuns(page: Page, target: TextRoot): Promise<TextRun[]> {
  return page.evaluate(({ selector, nth, text, props }) => {
    const all = Array.from(document.querySelectorAll(selector)).filter((element) => text === undefined || (element.textContent ?? '').includes(text));
    const root = nth === undefined ? all.at(-1) : all[nth];
    if (!root) throw new Error(`找不到文本根节点：${selector}`);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        // 脚本、隐藏节点与已退场的提示条（文字还在、只是不再显示）不算渲染中的文字。
        if (parent.closest('script, style, noscript, [hidden], .toast:not(.on)')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const runs: { text: string; raw: string; rects: [number, number, number, number][]; style: Record<string, string>; node: Node }[] = [];
    let previousNode: Node | null = null;
    let previousRun: (typeof runs)[number] | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const data = node.textContent ?? '';
      const start = data.length - data.trimStart().length;
      const end = data.trimEnd().length;
      if (start >= end) {
        previousNode = null;
        previousRun = null;
        continue;
      }
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const rects: [number, number, number, number][] = Array.from(range.getClientRects())
        .filter((rect) => rect.width > 0 && rect.height > 0)
        .map((rect): [number, number, number, number] => [rect.x, rect.y, rect.width, rect.height]);
      if (rects.length === 0) {
        previousNode = null;
        previousRun = null;
        continue;
      }
      const parent = node.parentElement;
      if (!parent) {
        previousNode = null;
        previousRun = null;
        continue;
      }
      const computed = getComputedStyle(parent);
      const style: Record<string, string> = {};
      for (const prop of props) style[prop] = computed.getPropertyValue(prop);
      if (previousNode?.parentElement === parent && previousNode.nextSibling === node && previousRun !== null) {
        previousRun.raw += data;
        previousRun.text = previousRun.raw.trim().replace(/\s+/g, ' ');
        const previousRect = previousRun.rects.at(-1);
        const currentRect = rects[0];
        if (previousRect !== undefined && currentRect !== undefined && Math.abs(previousRect[1] - currentRect[1]) <= 0.01 && Math.abs(previousRect[3] - currentRect[3]) <= 0.01) {
          previousRun.rects[previousRun.rects.length - 1] = [
            previousRect[0], previousRect[1], currentRect[0] + currentRect[2] - previousRect[0], previousRect[3],
          ];
          previousRun.rects.push(...rects.slice(1));
        } else {
          previousRun.rects.push(...rects);
        }
      } else {
        previousRun = { text: data.slice(start, end).replace(/\s+/g, ' '), raw: data, rects, style, node };
        runs.push(previousRun);
      }
      previousNode = node;
    }
    // CSS 生成文字（::before / ::after 的 content）同样是渲染出来的文字：并入它所在元素的文字。
    // 计数器按文档顺序求值；无法在此求值的生成内容（counters()、attr()、图片）不参与比较。
    const counters = new Map<string, number>();
    const counterValue = (declaration: string, fallback: number): [string, number][] =>
      declaration === 'none' ? [] : declaration.split(' ').reduce((entries, token, index, tokens) => (index % 2 === 0 ? [...entries, [token, Number(tokens[index + 1] ?? fallback)] as [string, number]] : entries), [] as [string, number][]);
    const generated = (content: string): string | null => {
      if (content === '' || content === 'none' || content === 'normal') return null;
      let text = '';
      for (const match of content.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|counter\(\s*([\w-]+)(?:\s*,\s*([\w-]+))?\s*\)|(\S)/g)) {
        if (match[1] !== undefined || match[2] !== undefined) {
          text += (match[1] ?? match[2])!.replace(/\\(["'\\])/g, '$1');
        } else if (match[3] !== undefined && (match[4] === undefined || match[4] === 'decimal' || match[4] === 'decimal-leading-zero')) {
          const value = counters.get(match[3]) ?? 0;
          text += match[4] === 'decimal-leading-zero' ? String(value).padStart(2, '0') : String(value);
        } else {
          return null;
        }
      }
      return text === '' ? null : text;
    };
    const hidden = (element: Element): boolean => element.closest('script, style, noscript, [hidden], .toast:not(.on)') !== null;
    for (const element of [root, ...Array.from(root.querySelectorAll<Element>('*'))]) {
      if (hidden(element) || !element.getClientRects().length) continue;
      const computed = getComputedStyle(element);
      for (const [name, value] of counterValue(computed.counterReset, 0)) counters.set(name, value);
      for (const [name, step] of counterValue(computed.counterIncrement, 1)) counters.set(name, (counters.get(name) ?? 0) + step);
      const own = runs.filter((run) => run.node.parentElement === element);
      const before = generated(getComputedStyle(element, '::before').content);
      const after = generated(getComputedStyle(element, '::after').content);
      if (own.length === 0 || (before === null && after === null)) continue;
      // 生成文字与元素文字同行时，行盒扩展到元素的内容盒边缘。
      const boxes = element.getClientRects();
      const stretch = (rect: [number, number, number, number], left: boolean): [number, number, number, number] => {
        if (boxes.length !== 1) return rect;
        return left ? [boxes[0].left, rect[1], rect[0] + rect[2] - boxes[0].left, rect[3]] : [rect[0], rect[1], boxes[0].right - rect[0], rect[3]];
      };
      if (before !== null) {
        const first = own[0]!;
        first.text = `${before}${first.text}`;
        first.rects[0] = stretch(first.rects[0]!, true);
      }
      if (after !== null) {
        const last = own.at(-1)!;
        last.text = `${last.text}${after}`;
        last.rects[last.rects.length - 1] = stretch(last.rects.at(-1)!, false);
      }
    }
    return runs
      .map(({ raw: _raw, node: _node, ...run }, order) => ({
        ...run,
        order,
        rects: run.rects.map((rect): [number, number, number, number] => rect.map((value) => Math.round(value * 100) / 100) as [number, number, number, number]),
      }))
      // SurfaceView 与原型卡片的 DOM 层级不同；逐条文本对照按实际可见行盒顺序比较。
      .sort((a, b) => {
        const firstA = a.rects[0];
        const firstB = b.rects[0];
        if (firstA === undefined || firstB === undefined) return a.order - b.order;
        return firstA[1] - firstB[1] || firstA[0] - firstB[0] || a.order - b.order;
      })
      .map(({ order: _order, ...run }) => run);
  }, { selector: target.selector, nth: target.nth, text: target.text, props: [...TEXT_STYLE_PROPS] });
}

/** 读取一组盒子的几何与计算样式。 */
export async function boxReadings(page: Page, targets: readonly BoxTarget[], props: readonly string[] = BOX_STYLE_PROPS): Promise<Record<string, BoxReading | null>> {
  return page.evaluate(({ targets, props }) => {
    const out: Record<string, { rect: [number, number, number, number]; style: Record<string, string> } | null> = {};
    const pick = (all: Element[], nth: number | undefined): Element | undefined => (nth === undefined ? all.at(-1) : all[nth]);
    for (const target of targets) {
      const scope = target.scope;
      const root = scope === undefined ? document : pick(
        Array.from(document.querySelectorAll(scope.selector)).filter((element) => scope.text === undefined || (element.textContent ?? '').includes(scope.text)),
        scope.nth,
      );
      if (root === undefined) {
        out[target.name] = null;
        continue;
      }
      // 范围自身也可能就是目标盒子。
      const all = root === document ? Array.from(document.querySelectorAll(target.selector)) : [root.matches(target.selector) ? root : null, ...Array.from(root.querySelectorAll(target.selector))].filter((element): element is Element => element !== null);
      const element = pick(all, target.nth);
      if (!element) {
        out[target.name] = null;
        continue;
      }
      const rect = element.getBoundingClientRect();
      const computed = getComputedStyle(element);
      const style: Record<string, string> = {};
      for (const prop of props) style[prop] = computed.getPropertyValue(prop);
      out[target.name] = {
        rect: [rect.x, rect.y, rect.width, rect.height].map((value): number => Math.round(value * 100) / 100) as [number, number, number, number],
        style,
      };
    }
    return out;
  }, { targets, props: [...props] });
}

// 相邻内联盒各按 1/64 px 取整：文字与 CSS 生成文字分段时，行盒宽最多相差 0.04 CSS px；整像素图仍逐通道严格比较。
const nearly = (a: number, b: number): boolean => Math.abs(a - b) <= 0.05;

function truncate(text: string): string {
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

/** 逐条比较文字：条数、文字、行盒几何与文字样式都要相同；返回每一条差异的说明。 */
export function diffTextRuns(reference: readonly TextRun[], actual: readonly TextRun[], label: string): string[] {
  const problems: string[] = [];
  if (reference.length !== actual.length) {
    problems.push(`${label}：文字条数不同（原型 ${reference.length} / 示例 ${actual.length}）`);
  }
  const count = Math.min(reference.length, actual.length);
  for (let index = 0; index < count; index += 1) {
    const a = reference[index]!;
    const b = actual[index]!;
    if (a.text !== b.text) {
      problems.push(`${label}：第 ${index + 1} 条文字不同（原型「${a.text}」/ 示例「${b.text}」）`);
      continue;
    }
    const rectsDiffer = a.rects.length !== b.rects.length || a.rects.some((rect, i) => {
      const other = b.rects[i];
      return other === undefined || rect.some((value, axis) => !nearly(value, other[axis]!));
    });
    if (rectsDiffer) {
      problems.push(`${label}：「${truncate(a.text)}」的行盒不同（原型 ${JSON.stringify(a.rects)} / 示例 ${JSON.stringify(b.rects)}）`);
    }
    for (const prop of TEXT_STYLE_PROPS) {
      if (a.style[prop] !== b.style[prop]) {
        problems.push(`${label}：「${truncate(a.text)}」的 ${prop} 不同（原型 ${a.style[prop]} / 示例 ${b.style[prop]}）`);
      }
    }
  }
  return problems;
}

/** 逐对比较盒子：几何与列出的计算样式都要相同；返回每一条差异的说明。 */
export function diffBoxReadings(reference: Readonly<Record<string, BoxReading | null>>, actual: Readonly<Record<string, BoxReading | null>>): string[] {
  const problems: string[] = [];
  for (const name of Object.keys(reference)) {
    const a = reference[name] ?? null;
    const b = actual[name] ?? null;
    if (a === null || b === null) {
      if (a !== b) problems.push(`${name}：一侧缺少元素（原型 ${a !== null} / 示例 ${b !== null}）`);
      continue;
    }
    if (a.rect.some((value, index) => !nearly(value, b.rect[index]!))) {
      problems.push(`${name}：几何不同（原型 ${JSON.stringify(a.rect)} / 示例 ${JSON.stringify(b.rect)}）`);
    }
    for (const prop of BOX_STYLE_PROPS) {
      if (a.style[prop] !== b.style[prop]) problems.push(`${name}：${prop} 不同（原型 ${a.style[prop]} / 示例 ${b.style[prop]}）`);
    }
  }
  return problems;
}
