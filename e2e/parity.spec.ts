import { expect, test as baseTest, type Page } from '@playwright/test';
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
import { openExample } from '../examples/fill/parity/example.js';
import { comparePixels, openBlankPage } from '../examples/fill/parity/compare.js';
import type { Driver, Scope } from '../examples/fill/parity/drivers.js';
import {
  advance, compareFullscreen, compareInline, compareReceipt, isClean, openPair, PROTOTYPE_TIMING, reportData, summarize,
  type Pair, type StateReport,
} from '../examples/fill/parity/suite.js';
import { TEMPLATE_KEYS, type TemplateKey } from '../examples/fill/data/templates.js';
import {
  AUTO_QUESTION, FIRST_QUESTION, PICKED_TYPE, REGION_SPANS, STATES, VIEWPORTS, recordObservation,
} from './parity.matrix.js';

/**
 * 像素对照专用浏览器：关闭 Chromium 增量栅格化，避免脏图块复用时圆角抗锯齿出现间歇 ±1 级差异。
 * 根配置仍负责可执行文件、端口和视口；两侧页面继续使用同一个浏览器实例。
 */
const test = baseTest.extend({
  browser: [async ({ playwright }, use, testInfo) => {
    const launchOptions = testInfo.project.use.launchOptions ?? {};
    const browser = await playwright.chromium.launch({
      ...launchOptions,
      args: [...(launchOptions.args ?? []), '--disable-partial-raster'],
    });
    await use(browser);
    await browser.close();
  }, { scope: 'worker' }],
});

// 定位动作默认不限时：选择器写错时会一直等到整条用例超时。给出上限，让这类错误尽快暴露。
test.use({ actionTimeout: 60_000 });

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

/* ---------- P05.4–P05.10：实现页对原型页逐状态比较 ---------- */

/** 用例标题转成证据文件名的前缀：只留字母、数字与汉字。 */
function slugOf(title: string): string {
  return title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 48);
}

/** 逐状态核对：报告写进证据目录；像素、尺寸、文字、计算样式与区域尺寸任一有差异都判失败。 */
async function check(pair: Pair, slug: string, report: StateReport): Promise<void> {
  await recordObservation(`${slug}-${report.state}`, { ...reportData(report), pair: { reference: pair.reference.side, example: pair.example.side } });
  expect(isClean(report), summarize(report)).toBe(true);
}

/** 两侧做同一个动作。 */
async function both(pair: Pair, action: (driver: Driver) => Promise<void>): Promise<void> {
  await action(pair.reference);
  await action(pair.example);
}

/** 两侧的等待型断言：动作只做定位与断言。 */
async function expectBoth(pair: Pair, assertion: (driver: Driver) => Promise<void>, label: string): Promise<void> {
  const failures: string[] = [];
  for (const driver of [pair.reference, pair.example]) {
    try {
      await assertion(driver);
    } catch (error) {
      failures.push(`${driver.side}：${(error as Error).message.split('\n').slice(0, 6).join('\n')}`);
    }
  }
  expect(failures, `${label} 两侧应同时成立`).toEqual([]);
}

const EDITED_VALUE = '王*二';
/** 矩阵里编辑的字段：每类模板的第一行「申请人」。 */
const EDITED_FIELD = 'basic.01.01';

/** 真实编辑：点进字段值、全选、输入新文字、回车失焦（原型与示例都是回车即失焦提交）。 */
async function typeIntoField(driver: Driver, scope: Scope, value: string): Promise<void> {
  await driver.field(scope, EDITED_FIELD).click();
  await driver.page.keyboard.press('Control+A');
  await driver.page.keyboard.insertText(value);
  await driver.page.keyboard.press('Enter');
}

async function openFullscreen(pair: Pair): Promise<void> {
  await both(pair, (driver) => driver.openFullscreen());
}

async function closeFullscreen(pair: Pair, how: 'close' | 'return' = 'return'): Promise<void> {
  await both(pair, (driver) => (how === 'close' ? driver.closeFullscreen() : driver.clickReturn()));
}

/** 首问 → 类型卡（S1）。 */
async function toTypeCard(pair: Pair, question = FIRST_QUESTION): Promise<void> {
  await pair.reference.ask(question);
  await pair.example.ask(question);
}

/** 手选：选类型、模拟上传、等解析完成（到 S4）。 */
async function toDraft(pair: Pair, key: TemplateKey = PICKED_TYPE): Promise<void> {
  await both(pair, (driver) => driver.pick(key));
  await both(pair, (driver) => driver.clickUpload());
  await advance(pair, PROTOTYPE_TIMING.parse + 50);
  await both(pair, (driver) => driver.waitDraft());
}

/** 确认提交并等回执出现、提交提示条退场（到 S10）。 */
async function toReceipt(pair: Pair): Promise<void> {
  await both(pair, (driver) => driver.clickSubmit());
  await advance(pair, PROTOTYPE_TIMING.submit + 50);
  await both(pair, (driver) => driver.waitReceipt());
  await advance(pair, PROTOTYPE_TIMING.toast + 50);
}

/** 审批问答：在最后一张问答卡上选结论、填处理意见、点「确认 →」；两侧的卡片结构一致。 */
async function approve(pair: Pair, option: string, opinion: string): Promise<void> {
  await both(pair, async (driver) => {
    const step = driver.page.locator('#chatBody .qstep').last();
    await step.locator('.q-opt', { hasText: option }).click();
    await step.locator('.q-input').fill(opinion);
    await step.locator('.q-btn.pri').click();
  });
}

/** 等两侧的对话里出现某段文字（流程动作卡、问答卡的落点）。 */
async function waitForChatText(pair: Pair, text: string): Promise<void> {
  await pair.reference.page.locator('#chatBody').getByText(text, { exact: false }).last().waitFor();
  await pair.example.page.locator('#chatBody').getByText(text, { exact: false }).last().waitFor();
}

test('舞台：给定参考宽度时内容盒等宽、背景为白、不引入原型样式表（stage）', async ({ page, context }) => {
  test.setTimeout(120_000);
  const reference = await openReference(page, readReferenceEnv(PRIMARY));
  await reference.ask(FIRST_QUESTION);
  const box = await reference.region('R-A');
  const data = await reference.readData();
  const cut = await reference.capture('R-A');

  const stagePage = await context.newPage();
  try {
    const example = await openExample(stagePage, readReferenceEnv(PRIMARY), {
      clock: 'paused', reference: data,
      // 舞台安放在原型消息内容盒的实时坐标上：亚像素位置相同，文字点阵才可比。
      path: `/examples/fill/?stage=ra&width=${box.width}&x=${box.clip.x}&y=${box.clip.y}`,
    });
    assertSameEnvironment(await reference.environment(), await example.environment());
    const stage = await stagePage.evaluate(() => {
      const element = document.querySelector('.fill-stage');
      if (element === null) throw new Error('页面上没有舞台');
      const rect = element.getBoundingClientRect();
      // 内容盒的位置：扣掉边框与内边距。
      const style = getComputedStyle(element);
      const content = {
        x: rect.x + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
        y: rect.y + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop),
      };
      // 壳的样式只能来自示例自己的样式表：不允许外链原型文件，也不允许原型源码被内联进来。
      const sources = [...document.styleSheets].map((sheet) => sheet.href ?? '(inline)');
      const inlineHasPrototype = [...document.querySelectorAll('style')].some((style) => style.textContent?.includes('fill-fv') && style.textContent?.includes('#fillViewer'));
      return {
        x: content.x, y: content.y, width: rect.width - 30, height: rect.height - 24,
        background: getComputedStyle(element).backgroundColor, sources, inlineHasPrototype,
      };
    });
    expect(stage.width).toBeCloseTo(box.width, 6);
    expect(stage.background).toBe('rgb(255, 255, 255)');
    expect(stage.sources.every((source) => source === '(inline)' || source.startsWith(stagePage.url().replace(/\/examples\/fill\/.*$/, ''))), stage.sources.join('\n')).toBe(true);
    expect(stage.sources.some((source) => source.includes('modaos') || source.endsWith('.html'))).toBe(false);
    expect(stage.inlineHasPrototype).toBe(false);

    expect(stage.x).toBeCloseTo(box.clip.x, 6);
    expect(stage.y).toBeCloseTo(box.clip.y, 6);
    // 舞台只供诊断：等宽同位时整张类型卡应与原型区域逐像素一致。
    const stageShot = await stagePage.screenshot({ clip: cut.clip, caret: 'hide' });
    const blank = await openBlankPage(context);
    try {
      const result = await comparePixels(blank, cut.png, stageShot);
      expect(result.kind).toBe('compared');
      if (result.kind === 'compared') expect(result.comparison.diffPixels, `差异包围盒 ${JSON.stringify(result.comparison.bounds)}`).toBe(0);
    } finally {
      await blank.close();
    }
  } finally {
    await stagePage.close();
  }
});

for (const viewport of VIEWPORTS) {
  test(`状态矩阵 S1–S10 与 S11 通过分支（manual draft fullscreen receipt）· ${viewport.label}`, async ({ context }) => {
    test.setTimeout(900_000);
    const slug = `${slugOf(test.info().title)}-${viewport.width}x${viewport.height}`;
    const pair = await openPair(context, viewport);
    assertSameEnvironment(await pair.reference.environment(), await pair.example.environment());

    // S1 待选类型
    await toTypeCard(pair);
    await check(pair, slug, await compareInline(pair, 'S1', STATES[0]!.name, ['R-A'], slug));
    // S2 已选类型（手选）：选中高亮按原件不保留（E1）
    await both(pair, (driver) => driver.pick(PICKED_TYPE));
    await expectBoth(pair, async (driver) => {
      await expect(driver.page.locator('#chatBody .type-opt.sel')).toHaveCount(0);
    }, 'S2 选中后没有持续高亮');
    await check(pair, slug, await compareInline(pair, 'S2', STATES[1]!.name, ['R-A', 'R-B'], slug));
    // S3 解析中：时钟暂停，加载文案稳定可见
    await both(pair, (driver) => driver.clickUpload());
    await check(pair, slug, await compareInline(pair, 'S3', STATES[2]!.name, ['R-A', 'R-B'], slug));
    await advance(pair, PROTOTYPE_TIMING.parse + 50);
    await both(pair, (driver) => driver.waitDraft());
    // S4 草稿就绪
    await check(pair, slug, await compareInline(pair, 'S4', STATES[3]!.name, ['R-A', 'R-B', 'R-C'], slug));
    await openFullscreen(pair);
    await check(pair, slug, await compareFullscreen(pair, 'S4@fullscreen', `${STATES[3]!.name}·全屏`, slug));
    // 全屏行为：滚动位置在关闭重开后保留、点遮罩不关闭、Esc 关闭。
    // 焦点落点属生产侧要求（E9：退出全屏把焦点还给触发元素）；原型不做焦点管理，Esc 后停在 body，不要求两侧相同。
    await both(pair, (driver) => driver.setFullscreenScroll(900, 120));
    await closeFullscreen(pair, 'close');
    await openFullscreen(pair);
    const exampleScroll = await pair.example.fullscreenScroll();
    expect(exampleScroll).toEqual(await pair.reference.fullscreenScroll());
    expect(exampleScroll.fields).toBe(900);
    await both(pair, (driver) => driver.page.mouse.click(6, 6));
    await both(pair, async (driver) => { await expect(driver.fullscreenRoot()).toHaveCount(1); });
    await both(pair, (driver) => driver.page.keyboard.press('Escape'));
    await both(pair, async (driver) => { await expect(driver.fullscreenRoot()).toHaveCount(0); });
    expect(await pair.example.activeElement()).toContain('打开全屏核对视图');
    await recordObservation(`${slug}-fullscreen-focus`, { example: await pair.example.activeElement(), reference: await pair.reference.activeElement() });

    // S5 编辑中：内嵌与全屏各聚焦一次
    await both(pair, (driver) => driver.field('inline', EDITED_FIELD).click());
    await check(pair, slug, await compareInline(pair, 'S5', STATES[4]!.name, ['R-C'], slug));
    await openFullscreen(pair);
    await both(pair, (driver) => driver.field('fullscreen', EDITED_FIELD).click());
    await check(pair, slug, await compareFullscreen(pair, 'S5@fullscreen', `${STATES[4]!.name}·全屏`, slug));
    // S6 已改：全屏里改值并回车，计数 +1，内嵌同步
    await both(pair, (driver) => typeIntoField(driver, 'fullscreen', EDITED_VALUE));
    await advance(pair, 400);
    await expectBoth(pair, async (driver) => {
      await expect(driver.field('fullscreen', EDITED_FIELD).locator('..')).toHaveClass(driver.editedClass);
      await expect(driver.editedCount('fullscreen')).toHaveText('已人工修改 1 项');
      await expect(driver.editedCount('inline')).toHaveText('已人工修改 1 项');
    }, 'S6 已改后计数为 1');
    await check(pair, slug, await compareFullscreen(pair, 'S6@fullscreen', `${STATES[5]!.name}·全屏`, slug));
    await closeFullscreen(pair);
    await check(pair, slug, await compareInline(pair, 'S6', STATES[5]!.name, ['R-C'], slug));
    // S7 单项还原：恢复原值与原状态，计数回到 0
    await openFullscreen(pair);
    await both(pair, (driver) => driver.field('fullscreen', EDITED_FIELD, 'reset').click());
    await advance(pair, 400);
    await expectBoth(pair, async (driver) => {
      await expect(driver.field('fullscreen', EDITED_FIELD).locator('..')).not.toHaveClass(driver.editedClass);
      await expect(driver.editedCount('fullscreen')).toHaveText('已人工修改 0 项');
    }, 'S7 单项还原后计数归零');
    const restored = await pair.reference.field('fullscreen', EDITED_FIELD).innerText();
    await expect(pair.example.field('fullscreen', EDITED_FIELD)).toHaveText(restored);
    await check(pair, slug, await compareFullscreen(pair, 'S7@fullscreen', `${STATES[6]!.name}·全屏`, slug));
    await closeFullscreen(pair);
    await check(pair, slug, await compareInline(pair, 'S7', STATES[6]!.name, ['R-C'], slug));

    // 再改一次，供 S8、S9 使用
    await both(pair, (driver) => typeIntoField(driver, 'inline', EDITED_VALUE));
    await advance(pair, 400);
    await expectBoth(pair, async (driver) => { await expect(driver.editedCount('inline')).toHaveText('已人工修改 1 项'); }, '再次编辑后计数为 1');
    // S8 重新预检：全屏列表前置一行，分数不变（E4）
    await openFullscreen(pair);
    await both(pair, (driver) => driver.clickRecheck());
    await advance(pair, 400);
    const recheckLine = await pair.reference.firstScreenCheck().innerText();
    await expect(pair.example.firstScreenCheck()).toHaveText(recheckLine);
    expect(recheckLine.trim()).toBe('✓ 已按当前 1 项人工修正字段重新预检（演示）');
    await advance(pair, PROTOTYPE_TIMING.toast);
    await check(pair, slug, await compareFullscreen(pair, 'S8@fullscreen', `${STATES[7]!.name}·全屏`, slug));
    // S9 全部还原：直接发生（E6）；含提示条的瞬时画面也一致
    // 还原前先在全屏里滚动：生产侧要求还原后不重建视图，示例的滚动位置与焦点都应保留（原型会重建全屏，不作此要求）。
    await pair.example.setFullscreenScroll(300, 120);
    await both(pair, (driver) => driver.clickResetAll());
    await advance(pair, 120);
    await expectBoth(pair, async (driver) => { await expect(driver.editedCount('inline')).toHaveText('已人工修改 0 项'); }, 'S9 内嵌计数归零');
    await expectBoth(pair, async (driver) => { await expect(driver.toast()).toHaveText('已还原全部 AI 原始值'); }, 'S9 提示条');
    // 宿主在字段元数据里声明了 edited：标记要等保存返回重建的视图才清，上面的计数断言已经等到那一步。
    expect(await pair.example.fullscreenScroll()).toEqual({ fields: 300, side: 120 });
    expect(await pair.example.activeElement()).toContain('还原全部');
    await check(pair, slug, await compareFullscreen(pair, 'S9@fullscreen+toast', `${STATES[8]!.name}·全屏·含提示条`, slug));
    // E2：全屏胶囊按原件保留旧计数
    expect((await pair.example.editedCount('fullscreen').innerText()).trim()).toBe((await pair.reference.editedCount('fullscreen').innerText()).trim());
    expect((await pair.reference.editedCount('fullscreen').innerText()).trim()).toBe('已人工修改 1 项');
    await advance(pair, PROTOTYPE_TIMING.toast);
    await check(pair, slug, await compareFullscreen(pair, 'S9@fullscreen', `${STATES[8]!.name}·全屏`, slug));
    await closeFullscreen(pair);
    await check(pair, slug, await compareInline(pair, 'S9', STATES[8]!.name, ['R-C'], slug));

    // S10 已提交：有阻断项也出回执（E5）
    await toReceipt(pair);
    await check(pair, slug, await compareInline(pair, 'S10', STATES[9]!.name, ['R-A', 'R-B', 'R-C', 'R-D'], slug));

    // S11 通过分支：从原回执进入部门领导审批，结论「同意」
    await both(pair, (driver) => driver.receiptButton(0, '开始处理部门领导审批 →').click());
    await approve(pair, '同意', '同意申报，按流程推进');
    await waitForChatText(pair, '部门领导审批已完成并流转');
    await check(pair, slug, await compareReceipt(pair, 0, 'S11-pass', '回执已通过', slug));
    await expectBoth(pair, async (driver) => {
      await expect(driver.receiptMessage(0)).toContainText('审批通过');
      await expect(driver.receiptMessage(0)).toContainText('部门领导已通过 · 待客服风险审批');
    }, 'S11 通过分支的徽标与进度');
    // 关联入口都是只读导航：进入风险处理、进入进度查询、打开全流程弹窗并返回
    await both(pair, (driver) => driver.receiptButton(0, '开始客服风险审批 →').click());
    await expectBoth(pair, async (driver) => {
      await expect(driver.page.locator('#chatBody .qstep').last()).toContainText('风险审批结论与意见');
    }, '「开始客服风险审批 →」进入风险处理');
    await both(pair, (driver) => driver.receiptButton(0, '查看进度').click());
    await advance(pair, PROTOTYPE_TIMING.query + 50);
    await waitForChatText(pair, '全流程进度');
    await both(pair, (driver) => driver.receiptButton(0, '查看该单全流程进度 →').click());
    await advance(pair, PROTOTYPE_TIMING.query + 50);
    await waitForChatText(pair, '全流程进度');
    await both(pair, (driver) => driver.receiptButton(0, '打开全流程弹窗').click());
    await expectBoth(pair, async (driver) => {
      await expect(driver.page.locator('#fpMask.on')).toBeVisible();
      await driver.page.locator('#fpMask .fp-hd .x').click();
      await expect(driver.page.locator('#fpMask.on')).toHaveCount(0);
    }, '「打开全流程弹窗」的落点与返回');
    await advance(pair, PROTOTYPE_TIMING.toast * 2);
    // 滚回原回执再比一次：导航前后回执内容不变
    await check(pair, slug, await compareReceipt(pair, 0, 'S11-pass-after-navigation', '回执已通过·关联入口返回后', slug));
    await recordObservation(`${slug}-states`, STATES.map((state) => state.id));
  });

  test(`自动识别路径（auto）· ${viewport.label}`, async ({ context }) => {
    test.setTimeout(600_000);
    const slug = `${slugOf(test.info().title)}-${viewport.width}x${viewport.height}`;
    const pair = await openPair(context, viewport);
    assertSameEnvironment(await pair.reference.environment(), await pair.example.environment());
    await toTypeCard(pair, AUTO_QUESTION);
    await both(pair, (driver) => driver.clickAutoDetect());
    await check(pair, slug, await compareInline(pair, 'A1', '自动识别·识别中', ['R-A'], slug));
    await advance(pair, PROTOTYPE_TIMING.recognize);
    await check(pair, slug, await compareInline(pair, 'A2', '自动识别·识别结果', ['R-A'], slug));
    // 自动路径没有 R-B
    await expectBoth(pair, async (driver) => { await expect(driver.page.locator('#chatBody .case-hint, #chatBody [data-iui-id="rb-upload"]')).toHaveCount(0); }, '自动路径没有案例上传卡');
    await advance(pair, PROTOTYPE_TIMING.recognizeToParse);
    await check(pair, slug, await compareInline(pair, 'A3', '自动识别·解析中', ['R-A'], slug));
    await advance(pair, PROTOTYPE_TIMING.parse + 50);
    await both(pair, (driver) => driver.waitDraft());
    await check(pair, slug, await compareInline(pair, 'S4-auto', '自动识别·草稿就绪', ['R-A', 'R-C'], slug));
    await openFullscreen(pair);
    await check(pair, slug, await compareFullscreen(pair, 'S4-auto@fullscreen', '自动识别·草稿就绪·全屏', slug));
    await closeFullscreen(pair, 'close');
    await toReceipt(pair);
    await check(pair, slug, await compareInline(pair, 'S10-auto', '自动识别·已提交', ['R-A', 'R-C', 'R-D'], slug));
  });

  test(`状态矩阵 S11 驳回分支与重新提交（receipt）· ${viewport.label}`, async ({ context }) => {
    test.setTimeout(900_000);
    const slug = `${slugOf(test.info().title)}-${viewport.width}x${viewport.height}`;
    const pair = await openPair(context, viewport);
    assertSameEnvironment(await pair.reference.environment(), await pair.example.environment());
    await toTypeCard(pair);
    await toDraft(pair);
    await toReceipt(pair);
    await both(pair, (driver) => driver.receiptButton(0, '开始处理部门领导审批 →').click());
    await approve(pair, '退回修改', '材料不齐，请补充');
    await waitForChatText(pair, '部门领导审批已驳回');
    await check(pair, slug, await compareReceipt(pair, 0, 'S11-reject', '回执已驳回', slug));
    await expectBoth(pair, async (driver) => {
      await expect(driver.receiptMessage(0)).toContainText('已驳回');
      await expect(driver.receiptMessage(0)).toContainText('已驳回 · 待重新提交');
    }, 'S11 驳回分支的徽标与进度');
    // 「↺ 重新提交审批」：回到初始待审批，生成一张新的待审批回执
    await both(pair, (driver) => driver.receiptButton(0, '↺ 重新提交审批').click());
    await both(pair, async (driver) => { await driver.receiptMessage(1).waitFor(); });
    await expectBoth(pair, async (driver) => {
      await expect(driver.receiptMessage(1)).toContainText('已提交');
      await expect(driver.receiptMessage(1)).toContainText('已提交 · 待部门领导审批');
    }, '重新提交后回到待部门领导审批');
    await advance(pair, PROTOTYPE_TIMING.toast + 50);
    await check(pair, slug, await compareReceipt(pair, 1, 'S11-resubmit', '驳回后重新提交', slug));
  });
}

/** 九类各自的触发问句：命中该类首个识别词，且不含键序更靠前的类的识别词。 */
const AUTO_QUESTIONS: Readonly<Record<TemplateKey, string>> = {
  basic: '基础套餐怎么填', addon: '叠加包怎么填', rights: '权益及创新产品怎么填', combo: '资费产品组合怎么填',
  fin: '金融合约怎么填', fee: '资费非金融怎么填', giftbiz: '赠业务怎么填', discount: '折扣怎么填', modify: '变更怎么填',
};

test('九类模板两条路径逐类对照（manual auto）：手选与自动识别的顺序、落点与文案一致', async ({ context }) => {
  test.setTimeout(1_500_000);
  const slug = slugOf(test.info().title);
  const viewport = VIEWPORTS[0]!;
  let pair = await openPair(context, viewport);
  let renderedFields = 0;
  for (const key of TEMPLATE_KEYS) {
    // 每类各走两份新会话。
    for (const path of ['manual', 'auto'] as const) {
      await toTypeCard(pair, path === 'manual' ? FIRST_QUESTION : AUTO_QUESTIONS[key]);
      if (path === 'manual') {
        await both(pair, (driver) => driver.pick(key));
        await check(pair, slug, await compareInline(pair, `${key}-${path}-S2`, `${key} 手选·已选类型`, ['R-A', 'R-B'], slug, 'ends'));
        await both(pair, (driver) => driver.clickUpload());
      } else {
        await both(pair, (driver) => driver.clickAutoDetect());
        await advance(pair, PROTOTYPE_TIMING.recognize + PROTOTYPE_TIMING.recognizeToParse);
      }
      await advance(pair, PROTOTYPE_TIMING.parse + 50);
      await both(pair, (driver) => driver.waitDraft());
      const referenceFields = await pair.reference.page.locator('#chatBody .fv-f').count();
      const exampleFields = await pair.example.page.locator('#chatBody [data-iui-id="rc-form"] .iui-field').count();
      expect(exampleFields, `${key} ${path} 渲染的字段数`).toBe(referenceFields);
      renderedFields += exampleFields;
      await check(pair, slug, await compareInline(pair, `${key}-${path}-S4`, `${key} ${path}·草稿就绪`, ['R-A', 'R-C'], slug, 'ends'));
      await openFullscreen(pair);
      await check(pair, slug, await compareFullscreen(pair, `${key}-${path}-fullscreen`, `${key} ${path}·全屏`, slug));
      await closeFullscreen(pair, 'close');
      await toReceipt(pair);
      await check(pair, slug, await compareInline(pair, `${key}-${path}-S10`, `${key} ${path}·已提交`, ['R-A', 'R-C', 'R-D'], slug, 'ends'));
      await pair.blank.close();
      await pair.example.page.close();
      await pair.reference.page.close();
      pair = await openPair(context, viewport);
    }
  }
  // 九类合计 531 项：两条路径各自渲染一遍。
  expect(renderedFields).toBe(531 * 2);
});
