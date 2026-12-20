/**
 * 原生 DSH Web 端到端的宿主夹具：在系统临时目录里用全新 DSH_HOME 装入本插件的本地包并启动锁版的
 * @deepseek-ai/dsh@0.2.2-rc.3（不启动 Studio），端口固定 5180。
 *
 * 由 playwright.native.config.ts 的全局 setup / teardown 调用；连接信息经系统临时目录里的一个文件
 * 交给测试进程。启动 URL 带一次性令牌，只保存在那个临时文件里，不写进测试输出。
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const NATIVE_PORT = 5180;
const HOST = '127.0.0.1';
const BOOT_TIMEOUT_MS = 60_000;
/** 插件包目录：本文件在 packages/dsh-plugin/e2e 下。 */
const pluginRoot = resolve(import.meta.dirname, '..');
const repo = resolve(pluginRoot, '..', '..');
/** 已安装的 dsh 命令行入口；用 DSH_CLI 指定（需要 @deepseek-ai/dsh@0.2.2-rc.3）。 */
const dshBin = process.env.DSH_CLI ?? '/tmp/iui-dsh/node_modules/.bin/dsh';

/** 宿主连接信息所在的文件：全局 setup 写，测试与全局 teardown 读。 */
export const NATIVE_HOST_STATE_FILE = join(tmpdir(), 'iui-native-host.json');

export interface HostState {
  readonly pid: number;
  readonly home: string;
  readonly url: string;
  readonly log: string;
}

/** 在仓库根目录跑一条子进程；给出 home 时让它成为这次的 DSH_HOME。 */
function run(command: string, args: readonly string[], home?: string): void {
  execFileSync(command, args, {
    cwd: repo,
    env: { ...process.env, ...(home === undefined ? {} : { DSH_HOME: home }) },
    stdio: 'pipe',
    timeout: 240_000,
  });
}

/** 打包并启动宿主，等到启动 URL 出现、插件写出激活记录为止。 */
export async function bootHost(): Promise<HostState> {
  if (!existsSync(dshBin)) {
    throw new Error(`找不到 dsh 命令行：${dshBin}；可用 DSH_CLI 指定 @deepseek-ai/dsh@0.2.2-rc.3 的入口`);
  }
  // 先把当前源码打成产物与本地包，保证测的是工作树里的插件
  run('pnpm', ['--filter', '@iui/dsh-plugin', 'build']);
  run('pnpm', ['--filter', '@iui/dsh-plugin', 'pack:plugin']);
  const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8')) as { name: string; version: string };
  const tarball = join(pluginRoot, 'dist', `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`);
  if (!existsSync(tarball)) throw new Error(`本地包没有生成：${tarball}`);

  const home = mkdtempSync(join(tmpdir(), 'iui-native-home-'));
  run(dshBin, ['plugin', '--profile', 'web', 'add', tarball], home);

  const log = join(home, 'web.log');
  // 命令行入口是个脚本：直接用当前 Node 运行它的真实文件，进程组独立，便于整组关停
  const entry = realpathSync(dshBin);
  const child: ChildProcess = spawn(
    process.execPath,
    [entry, 'web', '--port', String(NATIVE_PORT), '--host', HOST, '--no-open'],
    { cwd: repo, env: { ...process.env, DSH_HOME: home }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  const collect = (chunk: Buffer | string): void => {
    output += String(chunk);
    writeFileSync(log, output);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const pid = child.pid ?? 0;

  const pattern = new RegExp(`http://${HOST.replace(/\./g, '\\.')}:${NATIVE_PORT}/\\?token=[A-Za-z0-9_-]+`);
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  let url = '';
  while (url === '' && Date.now() < deadline && child.exitCode === null) {
    url = pattern.exec(output)?.[0] ?? '';
    if (url === '') await delay(250);
  }
  if (url === '') {
    await stopHost({ pid, home, url: '', log });
    // 令牌可能已经打印到一半：只报脱敏后的日志
    const redacted = output.replace(/token=[A-Za-z0-9_-]+/g, 'token=<redacted>');
    throw new Error(`DSH Web 没有在 ${BOOT_TIMEOUT_MS / 1000} 秒内启动。启动日志：${redacted.slice(-2000)}`);
  }
  // 再等一会儿：让插件完成开库与登记，日志里才会出现激活记录
  const ready = Date.now() + 15_000;
  while (Date.now() < ready && !output.includes('"event":"native_started"')) await delay(200);
  return { pid, home, url, log };
}

/** 关停整个进程组并删除这次用的 DSH_HOME。 */
export async function stopHost(state: HostState): Promise<void> {
  if (state.pid > 0) {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      try {
        process.kill(-state.pid, signal);
      } catch {
        // 进程组已经退出
      }
      await delay(signal === 'SIGTERM' ? 1500 : 0);
    }
  }
  rmSync(state.home, { recursive: true, force: true });
}
