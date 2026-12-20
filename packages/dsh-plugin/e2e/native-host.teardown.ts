/**
 * 原生 DSH Web 端到端的全局 teardown：关停宿主并清理系统临时目录里的 DSH_HOME。
 * 由 playwright.native.config.ts 的 globalTeardown 指向。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { NATIVE_HOST_STATE_FILE, stopHost, type HostState } from './native-host.ts';

export default async function teardown(): Promise<void> {
  if (!existsSync(NATIVE_HOST_STATE_FILE)) return;
  await stopHost(JSON.parse(readFileSync(NATIVE_HOST_STATE_FILE, 'utf8')) as HostState);
  rmSync(NATIVE_HOST_STATE_FILE, { force: true });
}
