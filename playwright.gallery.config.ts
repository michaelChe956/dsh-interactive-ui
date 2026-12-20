import { defineConfig } from '@playwright/test';
import { homedir } from 'node:os';
import { join } from 'node:path';

const baseURL = 'http://127.0.0.1:5182';
// Playwright 1.65.2 对应已缓存的 Chromium 1255；也可显式指定其他本机缓存路径。
const executablePath = process.env.IUI_CHROMIUM_EXECUTABLE ??
  join(homedir(), '.cache', 'ms-playwright', 'chromium-1255', 'chrome-linux64', 'chrome');

/**
 * 组件图鉴专用的浏览器用例配置：独立端口 5182，另起一个 vite，只跑 e2e/gallery.spec.ts。
 * 根配置的 5179 被其它任务占用，这里不去碰它。
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: /gallery\.spec\.ts/,
  use: {
    baseURL,
    browserName: 'chromium',
    deviceScaleFactor: 1,
    viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath },
  },
  webServer: {
    command: 'pnpm exec vite --port 5182 --strictPort --host 127.0.0.1',
    url: baseURL + '/examples/gallery/',
  },
});
