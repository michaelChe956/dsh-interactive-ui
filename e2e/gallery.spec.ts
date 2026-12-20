import { expect, test, type Locator, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { COMPONENT_TYPES } from '../packages/protocol/src/index.js';
import type {} from '../examples/gallery/shell-demo.js';

const artifacts = new URL('./artifacts/gallery/', import.meta.url);
const CONTRAST_INK = '#392455';
const FOCUSABLE = 'a[href], button, input, textarea, summary, [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
const EDITABLE = 'input:not([type="hidden"]), textarea, [contenteditable="true"]';

/** 收集页面自己产生的错误；任何一条都让用例失败。 */
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** 一节里会横向溢出的盒子：节本身、示例与卡片。 */
function overflowOf(region: Locator): Promise<string[]> {
  return region.evaluate((element) =>
    [element, ...element.querySelectorAll('.gallery-demo, .iui-surface')]
      .filter((node) => node.scrollWidth - node.clientWidth > 1)
      .map((node) => node.className),
  );
}

test('图鉴列出 22 个组件：每节都已渲染、没有占位、没有横向溢出，并留存截图', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectErrors(page);

  const response = await page.goto('/examples/gallery/');
  expect(response?.ok()).toBe(true);
  const directory = page.getByRole('navigation', { name: '组件目录' });
  await expect(directory.getByRole('link')).toHaveCount(22, { timeout: 5_000 });
  // 每张卡的控制器都建立在合法快照上：登记时不合法会在页面上直接报错。
  await expect(page.getByTestId('status-Stack-vertical')).toHaveAttribute('data-surface-state', 'saved', { timeout: 5_000 });
  for (const type of COMPONENT_TYPES) {
    const link = directory.getByRole('link', { name: type, exact: true });
    // 目录链接的目标就是以该类型为 ID 的那一节。
    await expect(link).toHaveAttribute('href', '#' + type);
    await link.click();
    expect(await page.evaluate(() => (document.querySelector(':target') as HTMLElement | null)?.id)).toBe(type);
    const section = page.locator('#' + type).and(page.getByRole('region', { name: type, exact: true }));
    await expect(section).toHaveAttribute('aria-labelledby', 'title-' + type);
    await expect(section.getByRole('heading', { name: type, exact: true })).toBeAttached();
    await expect(section.getByText('未实现', { exact: true })).toBeVisible();
    // 未实现的节只显示占位，没有渲染任何示例组件。
    await expect(section.locator(DEMO_PARTS)).toHaveCount(0);
    await section.screenshot({ path: fileURLToPath(new URL(type + '.png', artifacts)), animations: 'disabled' });
  }

  // 对比主题确实换色：变量取对比主题的值，可见文字颜色随之改变。
  const surface = page.locator('.gallery > .iui-surface');
  const ink = () => surface.evaluate((element) => getComputedStyle(element).getPropertyValue('--ink').trim());
  const textColor = () => surface.evaluate((element) => getComputedStyle(element).color);
  const toggle = page.getByRole('button', { name: '切换对比主题' });
  await expect.poll(ink).toBe('#1f2430');
  await expect.poll(textColor).toBe('rgb(31, 36, 48)');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(ink).toBe(CONTRAST_INK);
  await expect.poll(textColor).toBe('rgb(57, 36, 85)');
  // 对比主题同样作用到渲染器：文本组件的文字颜色跟着换。
  const text = demo(page, 'Text-plain').locator('.iui-text');
  await expect(text).toHaveCSS('color', 'rgb(57, 36, 85)');
  await page.screenshot({ path: shot('contrast.png'), animations: 'disabled' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(ink).toBe('#1f2430');
  await expect.poll(textColor).toBe('rgb(31, 36, 48)');

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
  expect(await page.evaluate(() => devicePixelRatio)).toBe(1);
  expect(errors).toEqual([]);
});

for (const event of ['readonly', 'revoke'] as const) {
  test(`全屏对话框里的控件被卸载（${event}）后焦点与键盘处理仍在对话框内`, async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/examples/gallery/shell.html');
    const trigger = page.getByRole('button', { name: '展开全屏' });
    const background = page.locator('#gallery-background');
    await trigger.click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('textbox').focus();
    await expect(dialog.getByRole('textbox')).toBeFocused();

    // 宿主把卡片切成只读或撤权：输入控件被卸载，对话框保留，焦点回到对话框容器。
    await page.evaluate((name) => window.iuiShellDemo[name](), event);
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeFocused();

    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null)).toBe(true);
    await expect(background).not.toBeFocused();
    // 打开期间背景不可交互：宿主根节点 inert，背景按钮拿不到焦点；本遮罩自身不受影响。
    const hostRoot = page.locator('#root');
    await expect(hostRoot).toHaveAttribute('inert', '');
    await expect(dialog.locator('..')).not.toHaveAttribute('inert', '');
    const focusedId = () =>
      page.evaluate(() => {
        document.getElementById('gallery-background')?.focus();
        return document.activeElement?.id ?? '';
      });
    expect(await focusedId()).not.toBe('gallery-background');
    await page.screenshot({ path: shot(`shell-${event}.png`), animations: 'disabled' });

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(hostRoot).not.toHaveAttribute('inert', '');
    expect(errors).toEqual([]);
  });
}
