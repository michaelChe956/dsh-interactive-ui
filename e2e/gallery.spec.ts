import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { COMPONENT_TYPES } from '../packages/protocol/src/index.js';

const artifacts = new URL('./artifacts/gallery/', import.meta.url);

test('图鉴列出 22 个组件、显示占位、切换主题并留存各节截图', async ({ page }) => {
  test.setTimeout(30_000);
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));

  const response = await page.goto('/examples/gallery/');
  expect(response?.ok()).toBe(true);
  const directory = page.getByRole('navigation', { name: '组件目录' });
  await expect(directory.getByRole('link')).toHaveCount(22, { timeout: 2_000 });
  for (const type of COMPONENT_TYPES) {
    await expect(directory.getByRole('link', { name: type, exact: true })).toHaveAttribute('href', '#'+type);
    const section = page.getByRole('region', { name: type, exact: true });
    await expect(section.getByText('未实现', { exact: true })).toBeVisible();
    await section.screenshot({ path: fileURLToPath(new URL(type + '.png', artifacts)), animations: 'disabled' });
  }

  const root = page.locator('.iui-surface--inline');
  await expect.poll(() => root.evaluate((element) => getComputedStyle(element).getPropertyValue('--ink').trim())).toBe('#1f2430');
  const toggle = page.getByRole('button', { name: '切换对比主题' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => root.evaluate((element) => getComputedStyle(element).getPropertyValue('--ink').trim())).not.toBe('#1f2430');
  await toggle.click();
  await expect.poll(() => root.evaluate((element) => getComputedStyle(element).getPropertyValue('--ink').trim())).toBe('#1f2430');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
  expect(await page.evaluate(() => devicePixelRatio)).toBe(1);
  expect(errors).toEqual([]);
});
