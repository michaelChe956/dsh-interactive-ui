import { expect, test, type Locator, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { COMPONENT_TYPES } from '../packages/protocol/src/index.js';
import type {} from '../examples/gallery/shell-demo.js';

const artifacts = new URL('./artifacts/gallery/', import.meta.url);
const CONTRAST_INK = '#392455';
const FOCUSABLE = 'a[href], button, input, textarea, summary, [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
const EDITABLE = 'input:not([type="hidden"]), textarea, [contenteditable="true"]';

/** 组件类型对应的渲染器根类名：iui-<kebab>。 */
const rootClass = (type: string): string => `.iui-${type.replace(/[A-Z]/g, (char, index) => (index === 0 ? '' : '-') + char.toLowerCase())}`;
/** 按开头的标签文字找文本输入：本人修改后标签后会多出「已修改」，同名的还原按钮是另一个角色。 */
const textBox = (region: Locator, label: string): Locator => region.getByRole('textbox', { name: new RegExp(`^${label}`) });
const demo = (page: Page, id: string): Locator => page.locator('#' + id);
const status = (page: Page, stateId: string): Locator => page.getByTestId(`status-${stateId}`);
const shot = (name: string): string => fileURLToPath(new URL(name, artifacts));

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
    const region = page.locator('#' + type).and(page.getByRole('region', { name: type, exact: true }));
    await expect(region).toHaveAttribute('aria-labelledby', 'title-' + type);
    await expect(region.getByRole('heading', { name: type, exact: true })).toBeAttached();
    await expect(region.getByText('未实现', { exact: true })).toHaveCount(0);
    const demos = region.locator('.gallery-demo');
    expect(await demos.count(), type).toBeGreaterThan(0);
    // 每一节真的渲染了该类型的根元素，没有落成安全文本。
    await expect(region.locator(rootClass(type)).first(), type).toBeAttached();
    await expect(region.locator('.iui-unknown'), type).toHaveCount(0);
    // 图鉴里每张卡的保存状态都是「已保存」：没有示例卡带着未保存修改出场。
    for (const line of await region.locator('.gallery-demo__status').all()) {
      await expect(line).toHaveAttribute('data-surface-state', 'saved');
    }
    expect(await overflowOf(region), `${type} 横向溢出`).toEqual([]);
    await region.screenshot({ path: shot(`${type}.png`), animations: 'disabled' });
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

test('键盘可达：每一节里的控件都能用 Tab 聚焦，焦点可见', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectErrors(page);
  await page.goto('/examples/gallery/');
  for (const type of COMPONENT_TYPES) {
    const focusables = demo(page, type).locator(`${FOCUSABLE}:visible`);
    const count = await focusables.count();
    // 纯展示的节没有可聚焦元素，这本身是对的：没有东西把焦点困住。
    if (count === 0) continue;
    const first = focusables.first();
    await first.scrollIntoViewIfNeeded();
    await first.focus();
    // 用键盘离开再回来：焦点确实落回这一节的第一个控件。
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    expect(await first.evaluate((element) => element === document.activeElement), `${type} Tab 回到第一个控件`).toBe(true);
    // 焦点可见：匹配 :focus-visible，且描边不是 none。
    const ring = await page.evaluate(() => {
      const element = document.activeElement;
      if (element === null) return { visible: false, outline: 'none', width: '0px' };
      const style = getComputedStyle(element);
      return { visible: element.matches(':focus-visible'), outline: style.outlineStyle, width: style.outlineWidth };
    });
    expect(ring.visible, `${type} 焦点可见`).toBe(true);
    expect(ring.outline !== 'none' && ring.outline !== '', `${type} 焦点描边`).toBe(true);
    expect(ring.width, `${type} 焦点描边宽度`).not.toBe('0px');
  }
  expect(errors).toEqual([]);
});

test('输入组件经真实控制器写回：修改后保存并抬高版本，能还原；只读示例没有控件', async ({ page }) => {
  test.setTimeout(60_000);
  const errors = collectErrors(page);
  await page.goto('/examples/gallery/');

  /** 改一个值，等它从「未保存」变成「已保存」，并核对版本号。 */
  const saved = async (stateId: string, revision: string): Promise<void> => {
    await expect(status(page, stateId)).toHaveAttribute('data-surface-state', 'unsaved');
    await expect(status(page, stateId)).toHaveAttribute('data-surface-state', 'saved', { timeout: 5_000 });
    await expect(status(page, stateId)).toHaveAttribute('data-revision', revision);
  };

  // TextInput：改、保存、标记已修改、还原回到初值（又是一次保存）。
  const name = textBox(demo(page, 'TextInput-default'), '收件人');
  await name.fill('李四');
  await saved('TextInput-default', '2');
  await expect(demo(page, 'TextInput-default').locator('.iui-field.is-edited')).toHaveCount(1);
  await demo(page, 'TextInput-default').getByRole('button', { name: '还原收件人' }).click();
  await expect(name).toHaveValue('张三');
  await saved('TextInput-default', '3');
  await expect(demo(page, 'TextInput-default').locator('.iui-field.is-edited')).toHaveCount(0);

  // NumberInput、DateInput、Choice 同样能写回。
  await textBox(demo(page, 'NumberInput-range'), '报销金额').fill('1500');
  await saved('NumberInput-range', '2');
  await textBox(demo(page, 'NumberInput-range'), '报销金额').fill('99999');
  // 越界不写回：版本不动，字段下给出说明。
  await expect(demo(page, 'NumberInput-range').getByText('错误：不能大于 5000')).toBeVisible();
  await expect(status(page, 'NumberInput-range')).toHaveAttribute('data-revision', '2');
  await demo(page, 'DateInput-default').getByLabel('出发日期', { exact: true }).fill('2026-12-20');
  await saved('DateInput-default', '2');
  // date-time 是可编辑完整偏移的文本：原样写回带秒与偏移的合规值。
  const moment = demo(page, 'DateInput-datetime').getByRole('textbox', { name: /^出发时间/ });
  await expect(moment).toHaveAttribute('contenteditable', 'true');
  await expect(moment).toHaveText('2026-12-08T09:30:00+08:00');
  await moment.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('2026-12-20T18:00:00.5+08:00');
  await page.keyboard.press('Tab');
  await saved('DateInput-datetime', '2');
  await expect(moment).toHaveText('2026-12-20T18:00:00.5+08:00');
  await demo(page, 'Choice-default').getByRole('radio', { name: '近三十天' }).check();
  await saved('Choice-default', '2');
  await demo(page, 'Choice-multi').getByRole('checkbox', { name: '餐饮' }).check();
  await saved('Choice-multi', '2');

  // Form 的字符串字段：改文字后失焦提交。
  const field = demo(page, 'Form-flat').locator('[data-iui-path="/name"] [role="textbox"]');
  await field.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('李四');
  await page.keyboard.press('Tab');
  await saved('Form-flat', '2');
  await expect(field).toHaveText('李四');
  await demo(page, 'Form-flat').locator('[data-iui-path="/qty"] input').fill('5');
  await saved('Form-flat', '3');

  // 只读示例：没有任何可编辑控件，值照常显示。
  for (const type of ['Choice', 'TextInput', 'NumberInput', 'DateInput', 'Form']) {
    const readonly = demo(page, `${type}-readonly`);
    await expect(readonly.locator(EDITABLE), `${type} 只读示例不该有控件`).toHaveCount(0);
    await expect(readonly.locator('.iui-field--readonly').first()).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('表格能翻页与排序，行键随行走', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/examples/gallery/');
  const region = demo(page, 'Table-paged');
  const keys = (): Promise<Array<string | null>> => region.locator('tbody tr').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-row-key')));
  expect(await keys()).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
  await region.getByRole('button', { name: '下一页' }).click();
  expect(await keys()).toEqual(['row-6', 'row-7', 'row-8', 'row-9', 'row-10']);
  await region.getByRole('button', { name: '下一页' }).click();
  expect(await keys()).toEqual(['row-11', 'row-12']);
  await expect(region.getByRole('button', { name: '下一页' })).toBeDisabled();
  await region.getByRole('button', { name: '上一页' }).click();
  expect(await keys()).toEqual(['row-6', 'row-7', 'row-8', 'row-9', 'row-10']);

  // 按编码升序：C A E B D C A E B D C A → A A A B B C C C D D E E；翻页回到第一页。
  const code = region.locator('th', { hasText: '编码' }).getByRole('button');
  await code.click();
  await expect(region.locator('th', { hasText: '编码' })).toHaveAttribute('aria-sort', 'ascending');
  expect(await keys()).toEqual(['row-2', 'row-7', 'row-12', 'row-4', 'row-9']);
  await code.click();
  await expect(region.locator('th', { hasText: '编码' })).toHaveAttribute('aria-sort', 'descending');
  expect(await keys()).toEqual(['row-3', 'row-8', 'row-5', 'row-10', 'row-1']);
  await region.getByRole('button', { name: '下一页' }).click();
  expect(await keys()).toEqual(['row-6', 'row-11', 'row-4', 'row-9', 'row-2']);
  await code.click();
  await expect(region.locator('th', { hasText: '编码' })).toHaveAttribute('aria-sort', 'none');
  expect(await keys()).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
  expect(errors).toEqual([]);
});

test('全屏：Esc 关闭并把焦点还给触发器，收起后修改仍在', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/examples/gallery/');
  const region = demo(page, 'TextInput-fullscreen');
  const trigger = region.getByRole('button', { name: '展开全屏' });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  const box = textBox(dialog, '收件人');
  await box.fill('王五');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // 同一个控制器：收起后内嵌视图里是全屏中输入的值，随后照常保存。
  await expect(textBox(region, '收件人')).toHaveValue('王五');
  await expect(status(page, 'TextInput-fullscreen')).toHaveAttribute('data-revision', '2', { timeout: 5_000 });
  // 再次展开仍是同一份草稿。
  await trigger.click();
  await expect(textBox(dialog, '收件人')).toHaveValue('王五');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect(errors).toEqual([]);
});

test('本地动作真的到达宿主；ActionBar 在有未保存修改时禁用主按钮', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/examples/gallery/');
  const log = page.getByTestId('gallery-log');

  await demo(page, 'Button-variants').getByRole('button', { name: '主要操作' }).click();
  await expect(log).toContainText('已受理本地动作 go');

  // 文件上传：选择入口只申请文件引用，宿主随后把引用写回数据。
  const upload = demo(page, 'FileUpload-pick');
  await expect(upload.locator('.iui-file-list__empty')).toHaveText('暂无附件');
  await upload.getByRole('button', { name: '选择文件' }).click();
  await expect(log).toContainText('负载 {"accept":["application/pdf","image/*"],"multiple":true}');
  await expect(upload.locator('.iui-file-list__item')).toHaveCount(2, { timeout: 5_000 });
  await expect(status(page, 'FileUpload-pick')).toHaveAttribute('data-revision', '2');

  // ActionBar：干净时可点；有未保存修改时禁用并说明；保存后恢复。
  const bar = demo(page, 'ActionBar-primary');
  const submit = bar.getByRole('button', { name: '提交报销' });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(log).toContainText('已受理本地动作 go');
  await textBox(bar, '收件人').fill('李四');
  await expect(submit).toBeDisabled();
  await expect(bar.locator('.iui-action-bar__status')).toHaveText('有未保存的修改');
  await expect(status(page, 'ActionBar-primary')).toHaveAttribute('data-surface-state', 'saved', { timeout: 5_000 });
  await expect(submit).toBeEnabled();
  await expect(bar.locator('.iui-action-bar__status')).toHaveCount(0);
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
