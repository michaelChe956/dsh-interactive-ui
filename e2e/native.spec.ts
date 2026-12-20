/**
 * 原生 DSH Web 端到端：测试宿主是真实锁版 DSH，模型边界默认由官方 Messages/SSE 假模型替代。
 * 代理循环、ui_present 工具执行、原生 Host/SQLite 与浏览器正文渲染均是真实实现。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  NATIVE_HOST_STATE_FILE,
  NATIVE_PORT,
  REAL_LLM_MODE,
  restartMockServer,
  restartWebHost,
  type HostState,
} from '../packages/dsh-plugin/e2e/native-host.ts';

test.use({ baseURL: `http://127.0.0.1:${NATIVE_PORT}` });

/** 依赖假模型的场景只在默认模式下运行；真实模型模式只有一个可选的冒烟用例。 */
function mockOnly(): void {
  test.skip(REAL_LLM_MODE, '真实模型模式不启动假模型，只运行可选冒烟用例');
}

function host(): HostState {
  return JSON.parse(readFileSync(NATIVE_HOST_STATE_FILE, 'utf8')) as HostState;
}

async function openWorkspace(page: Page, url: string): Promise<void> {
  await page.goto(url);
  const notice = page.getByRole('button', { name: 'Continue' });
  if (await notice.count()) await notice.click();
  // 工作区是浏览器端的选择：profile 里已有工作区时页面会自行恢复。先等输入框离开「选择工作区」占位再判断，
  // 读到加载中的瞬态会误开切换菜单；只有确实没有工作区时才走目录选择器
  const composer = page.locator('[data-composer-input]');
  await expect(composer).toBeVisible();
  await expect(composer).not.toHaveAttribute('data-placeholder', 'Choose a workspace to start', { timeout: 8_000 }).catch(() => undefined);
  if ((await composer.getAttribute('data-placeholder')) === 'Choose a workspace to start') {
    await page.getByRole('button', { name: /Choose workspace/ }).click();
    const picker = page.getByRole('dialog');
    await picker.getByRole('button', { name: 'workspace', exact: true }).click();
    await picker.getByRole('button', { name: 'Open', exact: true }).click();
  }
  // 每个场景都在一个全新的会话里发消息，互不影响
  const newSession = page.getByRole('button', { name: 'New Session', exact: true });
  if (await newSession.count()) await newSession.click();
  await expect(page.getByRole('textbox', { name: /Describe what you want/ })).toBeVisible();
}

async function sendPrompt(page: Page, prompt: string): Promise<void> {
  const composer = page.getByRole('textbox', { name: /Describe what you want/ });
  await composer.fill(prompt);
  await composer.press('Enter');
}

/** 收集页面里的脚本错误与控制台错误；断言为空即「没有因为本插件报错」。 */
function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${String(error).slice(0, 200)}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text().slice(0, 200)}`);
  });
  return errors;
}

test.describe('原生 DSH Web', () => {
  test('Node 半侧已激活：日志有启动记录，存储落在私有 profile 目录', async () => {
    const state = host();
    const log = readFileSync(state.log, 'utf8');
    const line = log.split('\n').find((item) => item.includes('"event":"native_started"'));
    expect(line, '启动日志里应当有一行激活记录').toBeDefined();
    const started = JSON.parse(line ?? '{}') as { plugin?: string; event?: string; tools?: number; store?: string };
    expect(started).toMatchObject({ plugin: 'interactive-ui', event: 'native_started', tools: 3 });
    expect(started.store).toBe(join(state.home, 'profiles', 'web', 'interactive-ui', 'store.sqlite'));
    expect(existsSync(started.store ?? '')).toBe(true);
    expect(log).not.toContain('did not activate');
    expect(log).not.toContain('原生宿主启动失败');
  });

  test('经认证的同源请求到达本插件的宿主接口，未知卡片返回协议逻辑码', async ({ page }) => {
    const state = host();
    await page.goto(state.url);
    const response = await page.request.get('/api/interactive-ui/v1/sessions/s1/surfaces/sf_none');
    expect(response.status()).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: 'ACCESS_DENIED', message: '卡片不存在或不可见', detail: 'not_found' },
    });
    expect(response.headers()['cache-control']).toBe('no-store');
  });

  test('未带同源凭据的写请求在到达本插件之前就被宿主拒绝', async ({ request }) => {
    const response = await request.patch('/api/interactive-ui/v1/sessions/s1/surfaces/sf_none', {
      headers: { 'x-iui': '1' },
      data: { baseRevision: 0, mutationId: 'm1', changes: [{ op: 'set', path: '/note', value: 'x' }] },
    });
    expect(response.status()).toBe(401);
  });

  test('浏览器半侧被宿主加载并物化：外壳样式已注入，页面没有脚本错误', async ({ page }) => {
    const errors = watchErrors(page);
    await page.goto(host().url);
    const theme = page.locator('style[data-iui-theme]');
    await expect(theme).toHaveCount(1, { timeout: 30_000 });
    expect(await theme.textContent()).toContain('.iui-surface');
    await page.waitForTimeout(2000);
    expect(errors).toEqual([]);
  });

  test('消息驱动真实 DSH 代理发现并调用 ui_present，正文出现选择卡', async ({ page }) => {
    mockOnly();
    const state = host();
    await openWorkspace(page, state.url);
    await sendPrompt(page, '请创建一张报销周期选择卡，提供近七天和近三十天两个选项。');
    const card = page.locator('[data-iui-anchor]');
    await expect(card).toHaveCount(1, { timeout: 45_000 });
    await expect(card.getByRole('radio', { name: '近七天' })).toBeVisible({ timeout: 20_000 });
    await expect(card.getByRole('radio', { name: '近三十天' })).toBeVisible();
    expect(readFileSync(state.mockLog, 'utf8')).toContain('"scriptBehavior":"tool_call_success"');
  });

  test('正文有且仅有一张带两项单选项的选择卡', async ({ page }) => {
    mockOnly();
    let state = host();
    state = await restartMockServer(state, { sequence: ['tool_call_success', 'success'] });
    await openWorkspace(page, state.url);
    await sendPrompt(page, '请创建一张报销周期选择卡，提供近七天和近三十天两个选项。');
    const cards = page.locator('[data-iui-anchor]');
    await expect(cards).toHaveCount(1, { timeout: 45_000 });
    await expect(cards.getByRole('radiogroup')).toBeVisible({ timeout: 20_000 });
    await expect(cards.getByRole('radio', { name: '近七天' })).toBeChecked();
    await expect(cards.getByRole('radio', { name: '近三十天' })).not.toBeChecked();
  });

  test('完成轮次自动折叠工具过程，独立卡片仍在正文中可见', async ({ page }) => {
    mockOnly();
    let state = host();
    state = await restartMockServer(state, { sequence: ['tool_call_success', 'success'] });
    await openWorkspace(page, state.url);
    await sendPrompt(page, '请创建一张报销周期选择卡，提供近七天和近三十天两个选项。');
    const card = page.locator('[data-iui-anchor]');
    await expect(card.getByRole('radio', { name: '近七天' })).toBeVisible({ timeout: 45_000 });
    await expect(page.getByText('Completed', { exact: true })).toBeVisible();
    // DSH 默认 Standard mode 在已完成轮次里自动折叠 process；自定义节点位于 turn 级，不随 process 收起。
    const processToggle = page.locator('button[data-process-activity]').last();
    await expect(processToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(processToggle).toBeHidden();
    await expect(card.getByRole('radiogroup')).toBeVisible();
  });

  test('编辑选择值后确认继续，真实 Host 投递普通用户消息并启动下一轮', async ({ page }) => {
    mockOnly();
    let state = host();
    state = await restartMockServer(state, { sequence: ['tool_call_success', 'success', 'success'], dumpMessages: true });
    await openWorkspace(page, state.url);
    await sendPrompt(page, '请创建一张报销周期选择卡，提供近七天和近三十天两个选项。');
    const card = page.locator('[data-iui-anchor]');
    await expect(card.getByRole('radio', { name: '近七天' })).toBeVisible({ timeout: 45_000 });
    const next = card.getByRole('radio', { name: '近三十天' });
    await next.check();
    await expect(next).toBeChecked();
    // 卡片里声明的「继续分析」按钮：经外壳的统一动作出口先预览，再由用户明确确认。
    // 模型能申请的动作没有 label，出口按动作 ID 标注面板与回执
    await card.getByRole('button', { name: '继续分析', exact: true }).click();
    const confirmation = card.getByRole('region', { name: 'analyze确认' });
    await expect(confirmation).toContainText('继续对话并发送：period = "30d"');
    await confirmation.getByRole('button', { name: '确认并执行', exact: true }).click();
    // 卡片没有声明 Receipt 组件：受理回执由外壳的固定出口显示
    const receipt = card.locator('.iui-action-outlet__receipt');
    await expect(receipt).toContainText('analyze：处理中');
    await expect(receipt).toContainText('操作号：op_');
    // 这条消息由真实 Host 投递给活跃 Agent，在正文里是一条普通的用户消息
    const followUp = page.getByText(/来自卡片「原生验收卡片」的继续请求/);
    await expect(followUp).toBeVisible({ timeout: 20_000 });
    // 后续轮次完成：正文里有两轮各自的助手回复（会话标题等其他位置不计）
    await expect(page.locator('p', { hasText: /^模型已完成这次处理$/ })).toHaveCount(2, { timeout: 45_000 });
    // 查询同一操作号：真实 Host 已把这次投递办结
    await receipt.getByRole('button', { name: '查询状态', exact: true }).click();
    await expect(receipt).toContainText('analyze：成功');
    // 模型边界上也能看到：后续请求里带着这条普通用户消息，且只投递了一次
    const delivered = readFileSync(state.mockLog, 'utf8').split('\n').filter((line) => line.startsWith('MOCK_MESSAGES') && line.includes('继续请求'));
    expect(delivered).toHaveLength(1);
  });

  test('确认执行后不点「查询状态」，回执也自动到达终态', async ({ page }) => {
    mockOnly();
    // 待修（归属 packages/react）：宿主已推送操作失效通知，控制器也自行重查并拿到了终态回执，
    // 但外壳的动作出口仍显示执行当时记下的「处理中」，只有点「查询状态」才更新。出口改为跟随控制器回执后把这一行去掉。
    test.fixme(true, '外壳动作出口尚未随控制器的回执更新显示（packages/react）');
    let state = host();
    state = await restartMockServer(state, { sequence: ['tool_call_success', 'success', 'success'] });
    await openWorkspace(page, state.url);
    await sendPrompt(page, '请创建一张报销周期选择卡，提供近七天和近三十天两个选项。');
    const card = page.locator('[data-iui-anchor]');
    await expect(card.getByRole('radio', { name: '近七天' })).toBeVisible({ timeout: 45_000 });
    await card.getByRole('radio', { name: '近三十天' }).check();
    await card.getByRole('button', { name: '继续分析', exact: true }).click();
    await card.getByRole('region', { name: 'analyze确认' }).getByRole('button', { name: '确认并执行', exact: true }).click();
    const receipt = card.locator('.iui-action-outlet__receipt');
    await expect(receipt).toContainText('analyze：处理中');
    // 不点「查询状态」：只靠宿主推送的失效通知与控制器的自行重查
    await expect(receipt).toContainText('analyze：成功', { timeout: 15_000 });
    await expect(receipt.getByRole('button', { name: '查询状态' })).toHaveCount(0);
  });

  test('重启真实 DSH Web 进程后，同一会话的卡片从原 profile 存储恢复并保留已保存的值', async ({ page }) => {
    mockOnly();
    let state = host();
    state = await restartMockServer(state, { sequence: ['tool_call_success', 'success'] });
    await openWorkspace(page, state.url);
    await sendPrompt(page, '请创建一张报销周期选择卡，提供近七天和近三十天两个选项。');
    const card = page.locator('[data-iui-anchor]');
    await expect(card.getByRole('radio', { name: '近七天' })).toBeVisible({ timeout: 45_000 });
    const surfaceId = (await card.getAttribute('data-iui-surface')) ?? '';
    await card.getByRole('radio', { name: '近三十天' }).check();
    await expect(card.getByText('修改已保存')).toBeVisible({ timeout: 20_000 });

    // 只重启 Web 进程：DSH_HOME、SQLite 库与假模型都保持不变
    state = await restartWebHost(state);
    await page.goto(state.url);
    const notice = page.getByRole('button', { name: 'Continue' });
    if (await notice.count()) await notice.click();
    // 新进程不会自动回到旧会话：从会话列表重新打开它
    await page.getByRole('tree', { name: 'Sessions' }).locator('[role=treeitem]', { hasNotText: 'workspace' }).first().click();
    // 外壳自己的根节点也带 data-iui-surface：这里定位会话正文里的卡片包裹节点
    const restored = page.locator(`[data-iui-anchor][data-iui-surface="${surfaceId}"]`);
    await expect(restored).toHaveCount(1, { timeout: 30_000 });
    await expect(restored.getByRole('radio', { name: '近三十天' })).toBeChecked();
    await expect(restored.getByRole('radio', { name: '近七天' })).not.toBeChecked();
  });

  test('工具调用被宿主拒绝时不产生成功卡', async ({ page }) => {
    mockOnly();
    let state = host();
    // 根组件不存在：真实的 ui_present 会按协议拒绝这次创建
    const rejected = { title: '无效卡片', summary: '根组件不存在，应被拒绝', view: { modes: ['inline'], root: 'missing', components: [], actions: [] } };
    state = await restartMockServer(state, { sequence: ['tool_call_success', 'success'], toolArguments: JSON.stringify(rejected) });
    await openWorkspace(page, state.url);
    await sendPrompt(page, '请创建一张根组件不存在的卡片。');
    const failedRow = page.locator('[data-iui-toolview="ui_present"][data-iui-result="failed"]');
    await expect(failedRow).toHaveCount(1, { timeout: 45_000 });
    await expect(failedRow).toContainText('未成功');
    await expect(page.getByText('Completed', { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(page.locator('[data-iui-anchor]')).toHaveCount(0);
    await expect(page.locator('[data-iui-toolview="ui_present"][data-iui-result="ok"]')).toHaveCount(0);
  });

  test('真实模型可选冒烟：模型调用 ui_present 则验证卡片与一条普通用户后续消息，否则记为未验证', async ({ page }, testInfo) => {
    test.skip(!REAL_LLM_MODE, '仅 IUI_E2E_REAL_LLM=1 时运行，不计入门槛');
    // 模型没调工具、或卡片没有可继续的普通对话动作时，按约定记为未验证：不算失败，也不改写状态
    const unverified = (reason: string): never => {
      testInfo.annotations.push({ type: 'unverified', description: reason });
      return test.skip(true, reason) as never;
    };
    await openWorkspace(page, host().url);
    await sendPrompt(page, '请用交互卡片让我选择报销周期：近七天或近三十天；卡片上要有一个继续分析的按钮。');
    const card = page.locator('[data-iui-anchor]');
    const completed = page.getByText('Completed', { exact: true });
    await expect
      .poll(async () => (await card.count()) > 0 || (await completed.count()) > 0, { timeout: 120_000 })
      .toBe(true);
    if ((await card.count()) === 0) unverified('真实模型没有调用 ui_present');

    await expect(card).toHaveCount(1);
    // 改值：卡片里第二个单选项，没有单选项时取第一个复选框
    const option = card.getByRole('radio').nth(1).or(card.getByRole('checkbox').first());
    if ((await option.count()) === 0) unverified('卡片没有可修改的选项');
    await option.click();

    // 继续：卡片里第一个可用的普通对话动作按钮，经外壳出口预览
    const go = card.getByRole('button', { name: /继续|分析/ }).first();
    if ((await go.count()) === 0 || !(await go.isEnabled())) unverified('卡片没有可用的普通对话动作');
    await go.click();
    const confirmation = card.locator('.iui-action-outlet__confirm');
    await expect(confirmation).toBeVisible({ timeout: 20_000 });
    await confirmation.getByRole('button', { name: '确认并执行', exact: true }).click();
    // 外壳回执与真实 Host 投递的普通用户消息
    await expect(card.locator('.iui-action-outlet__receipt')).toContainText('操作号：op_', { timeout: 20_000 });
    await expect(page.getByText(/来自卡片「.*」的继续请求/)).toBeVisible({ timeout: 60_000 });
  });
});
