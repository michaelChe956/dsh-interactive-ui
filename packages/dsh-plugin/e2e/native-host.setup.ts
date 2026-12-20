/**
 * 原生 DSH Web 端到端的全局 setup：拉起宿主并把连接信息交给测试进程。
 * 由 playwright.native.config.ts 的 globalSetup 指向。
 */
import { rmSync, writeFileSync } from 'node:fs';
import { NATIVE_HOST_STATE_FILE, bootHost } from './native-host.ts';

export default async function setup(): Promise<void> {
  rmSync(NATIVE_HOST_STATE_FILE, { force: true });
  writeFileSync(NATIVE_HOST_STATE_FILE, JSON.stringify(await bootHost()));
}
