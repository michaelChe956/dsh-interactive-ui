import { defineConfig } from '@playwright/test';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * P08-A5 浏览器往返用例的独立配置。
 *
 * 与根 `playwright.config.ts`（组件图鉴）分开：这里跑的是按契约实现的假 Studio 服务，
 * 端口 5183，不复用图鉴的 5179。
 */
const baseURL = 'http://127.0.0.1:5183';
// 与根配置一致：优先用环境变量指定本机 Chromium，否则用已缓存的 1255。
const executablePath =
  process.env.IUI_CHROMIUM_EXECUTABLE ??
  join(homedir(), '.cache', 'ms-playwright', 'chromium-1255', 'chrome-linux64', 'chrome');

export default defineConfig({
  testDir: './packages/studio-adapter/e2e',
  testMatch: /studio-roundtrip\.spec\.ts$/,
  use: {
    baseURL,
    browserName: 'chromium',
    deviceScaleFactor: 1,
    viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath },
  },
  webServer: {
    command: 'node packages/studio-adapter/e2e/fake-studio-server.mjs',
    url: baseURL,
    reuseExistingServer: !process.env['CI'],
    stdout: 'pipe',
  },
});