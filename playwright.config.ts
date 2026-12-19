import { defineConfig } from '@playwright/test';
import { homedir } from 'node:os';
import { join } from 'node:path';

const baseURL = 'http://127.0.0.1:5179';
// Playwright 1.65.2 对应已缓存的 Chromium 1255；也可显式指定其他本机缓存路径。
const executablePath = process.env.IUI_CHROMIUM_EXECUTABLE ??
  join(homedir(), '.cache', 'ms-playwright', 'chromium-1255', 'chrome-linux64', 'chrome');

export default defineConfig({
  testDir: './e2e',
  use: {
    baseURL,
    browserName: 'chromium',
    deviceScaleFactor: 1,
    viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath },
  },
  webServer: {
    command: 'pnpm exec vite --port 5179 --strictPort --host 127.0.0.1',
    url: baseURL + '/examples/gallery/',
  },
});
