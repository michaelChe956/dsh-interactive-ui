/**
 * 原生 DSH Web 端到端的独立配置：端口固定 5180，不动根配置的 5179。
 * 宿主的拉起与关停在 packages/dsh-plugin/e2e 的夹具里；这里只负责指向它们。
 */
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const fixture = resolve(import.meta.dirname, 'packages', 'dsh-plugin', 'e2e');

export default defineConfig({
  testDir: './e2e',
  // 只看文件名：整条路径里带 native 时（例如检出目录叫 iui-native-verify）不能把图鉴与对照用例也收进来
  testMatch: /(^|\/)native[^/]*\.spec\.ts$/,
  workers: 1,
  timeout: 60_000,
  // 产物放在仓库之外：根配置的 Playwright 一启动就会清空整个 test-results/，并行的其他运行会删掉这里的临时 trace 文件
  outputDir: resolve(tmpdir(), 'iui-native-artifacts'),
  // 总预算要覆盖全局 setup 里的打包、安装与启动
  globalTimeout: 480_000,
  reporter: [['list']],
  use: {
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  globalSetup: resolve(fixture, 'native-host.setup.ts'),
  globalTeardown: resolve(fixture, 'native-host.teardown.ts'),
});
