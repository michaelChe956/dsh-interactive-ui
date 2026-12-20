/**
 * 实现页的对照入口：与原型页同一套环境守卫（基准、视口、DPR、时钟、过渡），加上真实点击的驱动。
 *
 * 原型数据只在内存里经初始化脚本转交：实现页据此渲染与原型相同的内容，仓库里不保存原件数据。
 */
import type { Page } from '@playwright/test';
import { DEVICE_SCALE_FACTOR, type ReferenceEnvironment } from './env.js';
import {
  FREEZE_MOTION_CSS, alignClock, freezeClock, measureEnvironment,
  type ClockMode, type EnvironmentSnapshot, type FontSources,
} from './reference.js';
import { REFERENCE_GLOBAL } from '../provider.js';

/** 实现页地址（相对测试基址）。 */
export const EXAMPLE_PATH = '/examples/fill/';

/** 实现页承载两个字体栈的选择器：正文取 body，等宽取 .code（样式表里有同名规则）。 */
const EXAMPLE_FONTS: FontSources = { sans: 'body', mono: '.code' };

export interface ExampleOptions {
  readonly clock?: ClockMode;
  /** 原型数据的 JSON（由对照页读出）；缺省时实现页使用仓库内的脱敏夹具。 */
  readonly reference?: string | undefined;
  readonly presentation?: 'demo' | 'production' | undefined;
  /** 直接打开的地址（含查询串）；缺省打开对话示例。 */
  readonly path?: string | undefined;
}

export interface ExampleHandle {
  readonly page: Page;
  /** 只读地测量实现页的对照环境。 */
  environment(): Promise<EnvironmentSnapshot>;
}

/** 打开实现页：钉死视口与 DPR、冻结时钟、禁用过渡，并在加载前注入原型数据与策略。 */
export async function openExample(page: Page, env: ReferenceEnvironment, options: ExampleOptions = {}): Promise<ExampleHandle> {
  const clock = options.clock ?? 'fixed';
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });
  if (options.reference !== undefined) {
    await page.addInitScript(
      ({ name, json }) => {
        (globalThis as Record<string, unknown>)[name] = JSON.parse(json);
      },
      { name: REFERENCE_GLOBAL, json: options.reference },
    );
  }
  await page.setViewportSize(env.viewport);
  await freezeClock(page, clock);
  const query = options.presentation === undefined ? '' : `?presentation=${options.presentation}`;
  await page.goto(options.path ?? `${EXAMPLE_PATH}${query}`);
  await page.addStyleTag({ content: FREEZE_MOTION_CSS });
  await alignClock(page, clock);
  await page.locator('#chatIn, .fill-stage').first().waitFor();
  const snapshot = await measureEnvironment(page, EXAMPLE_FONTS);
  const problems: string[] = [];
  if (snapshot.devicePixelRatio !== DEVICE_SCALE_FACTOR) problems.push(`DPR 是 ${snapshot.devicePixelRatio}`);
  if (snapshot.viewport.width !== env.viewport.width || snapshot.viewport.height !== env.viewport.height) {
    problems.push(`视口是 ${snapshot.viewport.width}×${snapshot.viewport.height}`);
  }
  if (snapshot.motion.animated !== 0 || snapshot.motion.running !== 0) problems.push('过渡或动画未禁用');
  if (pageErrors.length > 0) problems.push(`实现页脚本异常：${pageErrors[0]}`);
  if (problems.length > 0) throw new Error(`[parity] 实现页对照环境不成立：\n- ${problems.join('\n- ')}`);

  return {
    page,
    async environment() {
      if (pageErrors.length > 0) throw new Error(`[parity] 实现页脚本异常：${pageErrors[0]}`);
      return measureEnvironment(page, EXAMPLE_FONTS);
    },
  };
}
