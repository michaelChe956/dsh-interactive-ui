import { expect, test, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEVICE_SCALE_FACTOR, ORDER_SHAPED_PROBE, REFERENCE_SHA256, REQUIRED_FONTS, inspectReference, normalizeFontFamily,
  readReferenceEnv,
} from '../examples/fill/parity/env.js';
import {
  assertSameEnvironment, measureEnvironment, openReference,
  type Rect, type ReferenceHandle, type RegionKey,
} from '../examples/fill/parity/reference.js';
import {
  FIRST_QUESTION, PICKED_TYPE, REGION_SPANS, VIEWPORTS, recordObservation,
} from './parity.matrix.js';

/** 守卫用例对照用的两个视口：矩阵首个视口与最小视口。 */
const PRIMARY = VIEWPORTS[0];
const SMALLEST = VIEWPORTS[3];

/** 分册 §1 记录的本机探针宽度，与 FONT_PROBES 逐项对应；只作观测对照，不作断言。 */
const DOCUMENTED_LOCAL_PROBES: readonly (number | null)[] = [104.0001220703125, null, 91.9990234375];

function pngSize(png: Buffer): [number, number] {
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
}

/** 运行同步动作并返回它抛出的错误；没有抛出时返回 null。 */
function thrownBy(action: () => void): Error | null {
  try {
    action();
    return null;
  } catch (error) {
    return error as Error;
  }
}

/** 在同一页面里用 Canvas 解码无损裁片，读取指定像素列的 RGB。 */
async function pixelColumns(page: Page, png: Buffer, columns: readonly number[], row: number): Promise<number[][]> {
  return page.evaluate(async ({ base64, columns, row }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法创建 Canvas 2D 上下文');
    context.drawImage(image, 0, 0);
    return columns.map((x) => Array.from(context.getImageData(x, row, 1, 1).data).slice(0, 3));
  }, { base64: png.toString('base64'), columns, row });
}

interface Edges {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 内联区域的独立 DOM 读数：宿主内容盒的四条边、各级裁剪祖先与窗口视口的交集、滚动位置。 */
interface InlineFrame {
  readonly content: Edges;
  readonly viewport: Edges;
  readonly scrollTop: readonly number[];
}

/** 不经待测裁剪逻辑，直接从 DOM 读内容盒与当前滚动视口；裁片必须落在二者的交集上。 */
async function readInlineFrame(page: Page, key: RegionKey): Promise<InlineFrame> {
  return page.locator(REGION_SPANS[key]).last().evaluate((element) => {
    const host = element.closest('.msg');
    if (!host) throw new Error(`${element.className} 不在消息里`);
    const rect = host.getBoundingClientRect();
    const style = getComputedStyle(host);
    const content: Edges = {
      left: rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
      top: rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop),
      right: rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
      bottom: rect.bottom - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom),
    };
    // overflow 不是 visible 的祖先都会裁掉溢出部分，窗口视口同理。
    let viewport: Edges = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const scrollTop: number[] = [];
    for (let node = host.parentElement; node; node = node.parentElement) {
      const box = node.getBoundingClientRect();
      const overflow = getComputedStyle(node);
      if (overflow.overflowX !== 'visible' || overflow.overflowY !== 'visible') {
        viewport = {
          left: Math.max(viewport.left, box.left),
          top: Math.max(viewport.top, box.top),
          right: Math.min(viewport.right, box.right),
          bottom: Math.min(viewport.bottom, box.bottom),
        };
      }
      scrollTop.push(node.scrollTop);
    }
    return { content, viewport, scrollTop };
  });
}

/** 待核对的内联裁片：声称的可见范围、实际截取用的整像素范围、PNG 尺寸与声称的完整内容盒尺寸。 */
interface InlineCut {
  readonly clip: Rect;
  readonly pixelClip: Rect;
  readonly size: readonly [number, number];
  readonly width: number;
  readonly height: number;
}

/** 内联裁片的上下缘与相交范围由独立读数决定：可见范围等于内容盒与当前滚动视口的交集。 */
function expectInlineCut(frame: InlineFrame, cut: InlineCut): void {
  const { content, viewport } = frame;
  const left = Math.max(content.left, viewport.left);
  const top = Math.max(content.top, viewport.top);
  const right = Math.min(content.right, viewport.right);
  const bottom = Math.min(content.bottom, viewport.bottom);
  expect(cut.width, '内容盒宽').toBeCloseTo(content.right - content.left, 6);
  expect(cut.height, '内容盒高').toBeCloseTo(content.bottom - content.top, 6);
  expect(cut.clip.x, '裁片左缘').toBeCloseTo(left, 6);
  expect(cut.clip.y, '裁片上缘').toBeCloseTo(top, 6);
  expect(cut.clip.x + cut.clip.width, '裁片右缘').toBeCloseTo(right, 6);
  expect(cut.clip.y + cut.clip.height, '裁片下缘').toBeCloseTo(bottom, 6);
  const pixelLeft = Math.floor(left);
  const pixelTop = Math.floor(top);
  expect(cut.pixelClip, '整像素裁片').toEqual({
    x: pixelLeft,
    y: pixelTop,
    width: Math.ceil(right) - pixelLeft,
    height: Math.ceil(bottom) - pixelTop,
  });
  expect(cut.size, 'PNG 尺寸').toEqual([cut.pixelClip.width, cut.pixelClip.height]);
}

interface RegionObservation {
  readonly clip: Rect;
  readonly pixelClip: Rect;
  readonly width: number;
  readonly height: number;
  readonly captured: [number, number];
}

/** 取区域、核对它与实时元素盒一致，并用内存裁片证明裁片尺寸与边缘像素都落在区域上。 */
async function observeRegion(reference: ReferenceHandle, key: RegionKey): Promise<RegionObservation> {
  const box = await reference.region(key);
  // 区域取自实时元素盒：与撑满内容盒的块级子节点同左缘、同宽。
  const span = await reference.page.locator(REGION_SPANS[key]).last().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left, width: rect.width };
  });
  expect(box.clip.x).toBe(span.x);
  expect(box.clip.width).toBe(span.width);
  expect(box.width).toBe(span.width);
  const before = key === 'R-C@fullscreen' ? null : await readInlineFrame(reference.page, key);
  const { png, clip } = await reference.capture(key);
  const size = pngSize(png);
  if (before) {
    // 读数在截图前后一致，描述的就是被截的那一帧；裁片的上下缘与相交范围由它核对，不借用裁剪逻辑的结果。
    const after = await readInlineFrame(reference.page, key);
    expect(after).toEqual(before);
    expectInlineCut(after, { clip: box.clip, pixelClip: clip, size, width: box.width, height: box.height });
  } else {
    expect(clip).toEqual(box.pixelClip);
    expect(size).toEqual([clip.width, clip.height]);
  }

  if (key === 'R-A') {
    // 裁片左右缘落在首行首尾两个选项的左右边框上（var(--line) = #e3e6ee），即恰好是消息内容盒。
    // 取行高中线取样，避开选项 8px 圆角。
    const edges = await reference.page.evaluate(() => {
      const options = document.querySelectorAll('#chatBody .type-opt');
      const first = options[0]!.getBoundingClientRect();
      const last = options[2]!.getBoundingClientRect();
      return { left: first.left, right: last.right, middle: (last.top + last.bottom) / 2 };
    });
    const row = Math.round(edges.middle) - clip.y;
    const columns = [Math.round(edges.left) - clip.x, Math.round(edges.right) - 1 - clip.x];
    expect(await pixelColumns(reference.page, png, columns, row)).toEqual([[227, 230, 238], [227, 230, 238]]);
  }

  return { clip: box.clip, pixelClip: clip, width: box.width, height: box.height, captured: size };
}

/* ---------- 基座守卫：缺路径、错摘要、字体不一致都必须失败 ---------- */

test('未设置 IUI_REFERENCE_HTML 时判失败而不是跳过', async ({ page }) => {
  const env = readReferenceEnv(PRIMARY, {});
  const report = inspectReference(env);
  expect(report.missing).toBe(true);
  expect(report.reason).toBe('unset');
  await expect(openReference(page, env)).rejects.toThrow(/IUI_REFERENCE_HTML/);
});

test('基准路径不存在或不可读时判失败', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'iui-parity-'));
  try {
    const absent = readReferenceEnv(PRIMARY, { IUI_REFERENCE_HTML: join(directory, 'missing.html') });
    expect(inspectReference(absent)).toMatchObject({ missing: true, reason: 'not-found' });
    await expect(openReference(page, absent)).rejects.toThrow(/不存在/);

    const folder = readReferenceEnv(PRIMARY, { IUI_REFERENCE_HTML: directory });
    expect(inspectReference(folder)).toMatchObject({ missing: true, reason: 'unreadable' });
    await expect(openReference(page, folder)).rejects.toThrow(/可读/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('原件 SHA-256 不符时判失败', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'iui-parity-'));
  const decoy = join(directory, 'decoy.html');
  const content = '<!doctype html><meta charset="utf-8"><title>摘要不符的替身</title>';
  try {
    await writeFile(decoy, content, 'utf8');
    const env = readReferenceEnv(PRIMARY, { IUI_REFERENCE_HTML: decoy });
    const report = inspectReference(env);
    const actual = createHash('sha256').update(content).digest('hex');
    expect(report).toMatchObject({ missing: true, reason: 'digest-mismatch', sha256: actual });
    expect(report.sha256).not.toBe(REFERENCE_SHA256);
    await expect(openReference(page, env)).rejects.toThrow(/摘要不符/);
    await recordObservation('guard-digest', { expected: REFERENCE_SHA256, actual });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('同实例两页使用规定字体栈且字体探针实测相等', async ({ page, context }) => {
  const first = await openReference(page, readReferenceEnv(PRIMARY));
  expect(first.report).toMatchObject({ missing: false, reason: null, sha256: REFERENCE_SHA256 });
  const other = await context.newPage();
  try {
    const second = await openReference(other, readReferenceEnv(PRIMARY));
    const a = await first.environment();
    const b = await second.environment();
    // 一致性按同实例两侧实测判定：字体栈是规定的两个、探针宽度两侧相等。
    // 本机回退字体变了只会改变两侧相同的读数，不该判失败；分册的本机数值只留作观测。
    expect(a.instance).toBe(b.instance);
    expect(a.devicePixelRatio).toBe(DEVICE_SCALE_FACTOR);
    expect(a.fontFamily).toEqual(b.fontFamily);
    expect(normalizeFontFamily(a.fontFamily.sans)).toBe(REQUIRED_FONTS.sans);
    expect(normalizeFontFamily(a.fontFamily.mono)).toBe(REQUIRED_FONTS.mono);
    expect(a.probe[0]).toBe(b.probe[0]);
    expect(a.probe[2]).toBe(b.probe[2]);
    expect(a.probe).toEqual(b.probe);
    expect(() => assertSameEnvironment(a, b)).not.toThrow();
    await recordObservation('guard-font-same-instance', { ...a, documentedLocalProbe: DOCUMENTED_LOCAL_PROBES });
  } finally {
    await other.close();
  }
});

test('字体栈与参考页不一致时判失败', async ({ page, context }) => {
  const reference = await openReference(page, readReferenceEnv(PRIMARY));
  const expected = await reference.environment();
  const other = await context.newPage();
  try {
    await other.setContent(`<!doctype html><meta charset="utf-8"><style>body{font-family:monospace}code{font-family:serif}</style><p>字体探针 <code>${ORDER_SHAPED_PROBE}</code></p>`);
    const mismatched = await measureEnvironment(other, { sans: 'body', mono: 'code' });
    expect(mismatched.instance).toBe(expected.instance);
    expect(mismatched.probe).not.toEqual(expected.probe);
    const failure = thrownBy(() => assertSameEnvironment(expected, mismatched));
    expect(failure?.message).toContain('正文字体栈');
    expect(failure?.message).toContain('等宽字体栈');
    expect(failure?.message).toContain('字体探针');
    expect(failure?.message).not.toContain('浏览器实例');
    await recordObservation('guard-font-mismatch', {
      expected: expected.probe, mismatched: mismatched.probe, message: failure?.message ?? '',
    });
  } finally {
    await other.close();
  }
});

test('DPR 未钉死为 1 时拒绝打开对照页', async ({ browser }) => {
  const context = await browser.newContext({ deviceScaleFactor: 1.25, viewport: PRIMARY });
  try {
    const page = await context.newPage();
    const failure = openReference(page, readReferenceEnv(PRIMARY)).then(() => '', (error: Error) => error.message);
    await expect(failure).resolves.toMatch(/DPR/);
    await recordObservation('guard-dpr', { deviceScaleFactor: 1.25, message: await failure });
  } finally {
    await context.close();
  }
});

test('两侧视口不同时判失败', async ({ page, context }) => {
  const wide = await (await openReference(page, readReferenceEnv(PRIMARY))).environment();
  const other = await context.newPage();
  try {
    const narrow = await (await openReference(other, readReferenceEnv(SMALLEST))).environment();
    expect(narrow.viewport).toEqual({ width: 1024, height: 768 });
    expect(() => assertSameEnvironment(wide, narrow)).toThrow(/视口/);
  } finally {
    await other.close();
  }
});

test('两侧不是同一浏览器实例时判失败', async ({ playwright, page }) => {
  const mine = await (await openReference(page, readReferenceEnv(PRIMARY))).environment();
  // 用项目配置的启动参数另起一个 Chromium 实例（playwright.config.ts 钉死 chromium）。
  const other = await playwright.chromium.launch(test.info().project.use.launchOptions);
  try {
    const context = await other.newContext({ deviceScaleFactor: DEVICE_SCALE_FACTOR, viewport: PRIMARY });
    const theirs = await (await openReference(await context.newPage(), readReferenceEnv(PRIMARY))).environment();
    expect(theirs.instance).not.toBe(mine.instance);
    expect(theirs.probe).toEqual(mine.probe);
    expect(() => assertSameEnvironment(mine, theirs)).toThrow(/浏览器实例/);
  } finally {
    await other.close();
  }
});

/* ---------- 基座：正确原件经真实点击到达参考区域 ---------- */

for (const viewport of VIEWPORTS) {
  test(`真实点击到达参考区域并按实时元素盒取区域（${viewport.label}）`, async ({ page }) => {
    const reference = await openReference(page, readReferenceEnv(viewport));
    const environment = await reference.environment();

    await reference.ask(FIRST_QUESTION);
    const s1 = { 'R-A': await observeRegion(reference, 'R-A') };
    await reference.pickType(PICKED_TYPE);
    const s2 = {
      'R-A': await observeRegion(reference, 'R-A'),
      'R-B': await observeRegion(reference, 'R-B'),
    };
    await reference.uploadCase();
    const s4 = { 'R-C': await observeRegion(reference, 'R-C') };
    await reference.openFullscreen();
    const s4Fullscreen = { 'R-C@fullscreen': await observeRegion(reference, 'R-C@fullscreen') };
    await reference.closeFullscreen();
    await reference.submit();
    const s10 = { 'R-D': await observeRegion(reference, 'R-D') };
    // 回执的提交时间取自冻结的时钟，而不是真实时间。
    const submittedAt = reference.page.locator('#chatBody .qf-card .od-grid > div', { hasText: '提交时间' }).last();
    await expect(submittedAt).toContainText(environment.clock.receiptTime);

    // 手选后 R-A 原样保留；R-D 与 R-C 同为宽消息，内容宽度相等。
    expect(s2['R-A']!.width).toBe(s1['R-A']!.width);
    expect(s10['R-D']!.width).toBe(s4['R-C']!.width);

    await recordObservation(`reference-${viewport.width}x${viewport.height}`, {
      viewport: viewport.label,
      environment,
      regions: { S1: s1, S2: s2, S4: s4, 'S4-fullscreen': s4Fullscreen, S10: s10 },
      documented: viewport.documented,
    });
  });
}

/* ---------- 可控反例：裁片少一行时独立读数核对必须失败 ---------- */

test('内嵌裁片的可见底边或顶边少 1px 时核对失败', async ({ page }) => {
  const reference = await openReference(page, readReferenceEnv(PRIMARY));
  await reference.ask(FIRST_QUESTION);
  await reference.pickType(PICKED_TYPE);
  await reference.uploadCase();
  const box = await reference.region('R-C');
  const { png, clip } = await reference.capture('R-C');
  const frame = await readInlineFrame(page, 'R-C');
  const real: InlineCut = { clip: box.clip, pixelClip: clip, size: pngSize(png), width: box.width, height: box.height };
  expectInlineCut(frame, real);

  // 反例只削掉可见底边 1px：PNG 与被削的裁片同高，拿裁片尺寸互证的断言看不出差别，独立读数能。
  const oneRowShorter: [number, number] = [real.size[0], real.size[1] - 1];
  const bottomShaved: InlineCut = {
    ...real,
    clip: { ...real.clip, height: real.clip.height - 1 },
    pixelClip: { ...real.pixelClip, height: real.pixelClip.height - 1 },
    size: oneRowShorter,
  };
  expect(bottomShaved.size).toEqual([bottomShaved.pixelClip.width, bottomShaved.pixelClip.height]);
  expect(() => expectInlineCut(frame, bottomShaved)).toThrow(/裁片下缘/);

  const topShaved: InlineCut = {
    ...real,
    clip: { ...real.clip, y: real.clip.y + 1, height: real.clip.height - 1 },
    pixelClip: { ...real.pixelClip, y: real.pixelClip.y + 1, height: real.pixelClip.height - 1 },
    size: oneRowShorter,
  };
  expect(() => expectInlineCut(frame, topShaved)).toThrow(/裁片上缘/);
  await recordObservation('guard-inline-cut-counterexample', { frame, real, bottomShaved, topShaved });
});
