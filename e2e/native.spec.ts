/**
 * 原生 DSH Web 端到端：把本插件的本地包装进全新 DSH_HOME 的空白 Web profile（不启动 Studio），
 * 验证两个半侧在真实宿主里各自就位。宿主由 playwright.native.config.ts 的全局 setup 拉起。
 *
 * 这里只放不依赖模型就能验证的部分。模型驱动的场景（工具创建卡片、折叠后仍可见、改值并继续、
 * 重启恢复、工具失败不产生成功卡）需要一个可用的模型上游，本环境没有，也没有获授权的凭据。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  NATIVE_HOST_STATE_FILE,
  NATIVE_PORT,
  type HostState,
} from '../packages/dsh-plugin/e2e/native-host.ts';

test.use({ baseURL: `http://127.0.0.1:${NATIVE_PORT}` });

function host(): HostState {
  return JSON.parse(readFileSync(NATIVE_HOST_STATE_FILE, 'utf8')) as HostState;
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
});
