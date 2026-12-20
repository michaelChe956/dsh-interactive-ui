/**
 * 原生 DSH Web 端到端的宿主夹具：在系统临时目录里用全新 DSH_HOME 装入本插件的本地包并启动锁版的
 * @deepseek-ai/dsh@0.2.2-rc.3（不启动 Studio），端口固定 5180，并同时启动官方本地 Messages 假模型。
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const NATIVE_PORT = 5180;
const HOST = '127.0.0.1';
const BOOT_TIMEOUT_MS = 60_000;
const pluginRoot = resolve(import.meta.dirname, '..');
const repo = resolve(pluginRoot, '..', '..');
const dshBin = process.env.DSH_CLI ?? '/tmp/iui-dsh/node_modules/.bin/dsh';
const mockPackageEntry = process.env.MOCK_PACKAGE_ENTRY ?? '/tmp/iui-dsh/node_modules/@deepseek-ai/dsh-llm-mock-server/lib/index.js';

export const NATIVE_HOST_STATE_FILE = join(tmpdir(), 'iui-native-host.json');

/** 可选的真实模型模式（不计入门槛）：不启动假模型，模型路由写进 profile，密钥只从进程环境读取。 */
export const REAL_LLM_MODE = process.env.IUI_E2E_REAL_LLM === '1';

export interface HostState {
  readonly pid: number;
  readonly mockPid: number;
  readonly home: string;
  readonly url: string;
  readonly log: string;
  readonly mockBaseURL: string;
  readonly mockLog: string;
}

function run(command: string, args: readonly string[], home?: string): void {
  execFileSync(command, args, {
    cwd: repo,
    env: { ...process.env, ...(home === undefined ? {} : { DSH_HOME: home }) },
    stdio: 'pipe',
    timeout: 240_000,
  });
}

async function stopProcessGroup(pid: number): Promise<void> {
  if (pid <= 0) return;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(-pid, signal);
    } catch {
      // 进程组已经退出
    }
    await delay(signal === 'SIGTERM' ? 1500 : 0);
  }
}

/** 打包并启动宿主与官方假模型，等到启动 URL 出现、插件写出激活记录为止。 */
export async function bootHost(): Promise<HostState> {
  if (!existsSync(dshBin)) throw new Error(`找不到 dsh 命令行：${dshBin}`);
  if (!REAL_LLM_MODE && !existsSync(mockPackageEntry)) throw new Error(`找不到官方假模型包：${mockPackageEntry}`);
  run('pnpm', ['--filter', '@iui/dsh-plugin', 'build']);
  run('pnpm', ['--filter', '@iui/dsh-plugin', 'pack:plugin']);
  const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8')) as { name: string; version: string };
  const tarball = join(pluginRoot, 'dist', `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`);
  if (!existsSync(tarball)) throw new Error(`本地包没有生成：${tarball}`);

  const home = mkdtempSync(join(tmpdir(), 'iui-native-home-'));
  run(dshBin, ['plugin', '--profile', 'web', 'add', tarball], home);

  if (REAL_LLM_MODE) writeRealModelPatch(home);

  const log = join(home, 'web.log');
  // 默认用官方假模型替代外部模型；真实模型模式不启动它，模型路由写在 profile 的用户层 patch 里
  const mock = REAL_LLM_MODE ? { pid: 0, baseURL: '', log: '' } : await startMock(home);
  let web: WebProcess;
  try {
    web = await startWeb(home, mock.baseURL === '' ? null : mock.baseURL, log);
  } catch (error) {
    await stopHost({ pid: 0, mockPid: mock.pid, home, url: '', log, mockBaseURL: mock.baseURL, mockLog: mock.log });
    throw error;
  }
  return { pid: web.pid, mockPid: mock.pid, home, url: web.url, log, mockBaseURL: mock.baseURL, mockLog: mock.log };
}

interface MockProcess {
  readonly pid: number;
  readonly baseURL: string;
  readonly log: string;
}

/** 启动官方 Messages 假模型并等到它报告监听地址。 */
async function startMock(home: string): Promise<MockProcess> {
  const mockLog = join(home, 'mock.log');
  const mockEntry = join(pluginRoot, 'e2e', 'native-mock-server.mjs');
  const mock = spawn(process.execPath, [mockEntry], {
    cwd: repo,
    env: {
      ...process.env,
      MOCK_PACKAGE_ENTRY: mockPackageEntry,
      MOCK_SEQUENCE: process.env.MOCK_SEQUENCE ?? 'tool_call_success,success,success,success,server_error',
      MOCK_REPEAT_LAST: process.env.MOCK_REPEAT_LAST ?? '1',
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let mockOutput = '';
  const collectMock = (chunk: Buffer | string): void => {
    mockOutput += String(chunk);
    writeFileSync(mockLog, mockOutput);
  };
  mock.stdout?.on('data', collectMock);
  mock.stderr?.on('data', collectMock);
  const mockDeadline = Date.now() + 30_000;
  let mockBaseURL = '';
  while (mockBaseURL === '' && Date.now() < mockDeadline && mock.exitCode === null) {
    mockBaseURL = /^MOCK_READY (.+)$/m.exec(mockOutput)?.[1] ?? '';
    if (mockBaseURL === '') await delay(100);
  }
  if (mockBaseURL === '') {
    await stopProcessGroup(mock.pid ?? 0);
    rmSync(home, { recursive: true, force: true });
    throw new Error(`本地假模型没有启动。日志：${mockOutput.slice(-2000)}`);
  }
  return { pid: mock.pid ?? 0, baseURL: mockBaseURL, log: mockLog };
}

/**
 * 真实模型模式：在 profile 的用户层 patch 里给 llm-pi-ai 加一条 anthropic-messages 路由，并覆盖默认模型。
 * 密钥只以环境变量名引用，由 DSH 从进程环境解析；这里不读取、不记录密钥的值。
 */
function writeRealModelPatch(home: string): void {
  const baseURL = process.env.IUI_E2E_LLM_BASE_URL;
  const model = process.env.IUI_E2E_LLM_MODEL;
  if (baseURL === undefined || baseURL === '' || model === undefined || model === '') {
    throw new Error('真实模型模式需要 IUI_E2E_LLM_BASE_URL 与 IUI_E2E_LLM_MODEL');
  }
  const patchPath = join(home, 'profiles', 'web', 'cordis.patch.yml');
  const existing = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '';
  const route = 'iui-e2e-real';
  const entries = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${route}:`,
    '        api: anthropic-messages',
    `        baseURL: ${JSON.stringify(baseURL)}`,
    '        apiKeyEnv: IUI_E2E_LLM_API_KEY',
    '        models:',
    `          - id: ${JSON.stringify(model)}`,
    `            name: ${JSON.stringify(model)}`,
    '- id: agent-default-model',
    '  config:',
    `    provider: ${route}`,
    `    model: ${JSON.stringify(model)}`,
    '',
  ];
  // 装插件后这个文件是一个空的 YAML 序列 `[]` 加几行注释：直接在后面追加会是非法 YAML，替换掉那一行；
  // 已经有别的条目时才在后面追加
  const lines = existing.split('\n');
  const emptyList = lines.findIndex((line) => line.trim() === '[]');
  const body = entries.join('\n');
  if (emptyList === -1) {
    const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
    writeFileSync(patchPath, `${existing}${separator}${body}`);
    return;
  }
  lines[emptyList] = body;
  writeFileSync(patchPath, lines.join('\n'));
}

interface WebProcess {
  readonly pid: number;
  readonly url: string;
  readonly output: string;
}

/** 启动真实 DSH Web 进程并等到登录 URL 与插件激活记录出现；日志写到给定文件，前面带上已有的内容。 */
async function startWeb(home: string, mockBaseURL: string | null, log: string, logPrefix = ''): Promise<WebProcess> {
  const child: ChildProcess = spawn(
    dshBin,
    ['web', '--port', String(NATIVE_PORT), '--host', HOST, '--no-open'],
    {
      cwd: repo,
      env: {
        ...process.env,
        DSH_HOME: home,
        // 只有假模型模式才把官方 DeepSeek 路由指到本地假模型；真实模型模式不设置这两个变量
        ...(mockBaseURL === null ? {} : { DEEPSEEK_BASE_URL: `${mockBaseURL}/v1`, DEEPSEEK_API_KEY: 'mock-key' }),
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const pid = child.pid ?? 0;
  let output = '';
  const collect = (chunk: Buffer | string): void => {
    output += String(chunk);
    writeFileSync(log, `${logPrefix}${output}`);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const pattern = new RegExp(`http://${HOST.replace(/\./g, '\\.')}:${NATIVE_PORT}/\\?token=[A-Za-z0-9_-]+`);
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  let url = '';
  while (url === '' && Date.now() < deadline && child.exitCode === null) {
    url = pattern.exec(output)?.[0] ?? '';
    if (url === '') await delay(250);
  }
  if (url === '') {
    await stopProcessGroup(pid);
    const redacted = output.replace(/token=[A-Za-z0-9_-]+/g, 'token=<redacted>');
    throw new Error(`DSH Web 没有在 ${BOOT_TIMEOUT_MS / 1000} 秒内启动。启动日志：${redacted.slice(-2000)}`);
  }
  const ready = Date.now() + 15_000;
  while (Date.now() < ready && !output.includes('"event":"native_started"')) await delay(200);
  return { pid, url, output };
}

/** 只重启真实 DSH Web 进程：保留同一个 DSH_HOME、SQLite 库与假模型进程，用于验证重启后恢复。 */
export async function restartWebHost(state: HostState): Promise<HostState> {
  await stopProcessGroup(state.pid);
  // 日志分段追加：之前的激活记录仍可读
  const previous = readFileSync(state.log, 'utf8');
  const web = await startWeb(state.home, state.mockBaseURL === '' ? null : state.mockBaseURL, state.log, `${previous}\n--- restart ---\n`);
  const updated = { ...state, pid: web.pid, url: web.url };
  writeFileSync(NATIVE_HOST_STATE_FILE, JSON.stringify(updated));
  return updated;
}

/** 为一个独立浏览器验收场景重置 mock FIFO；仍使用同一真实 DSH Web 与端口。 */
export async function restartMockServer(
  state: HostState,
  options: { sequence?: readonly string[]; toolArguments?: string; dumpMessages?: boolean } = {},
): Promise<HostState> {
  await stopProcessGroup(state.mockPid);
  const entry = join(pluginRoot, 'e2e', 'native-mock-server.mjs');
  const mockLog = state.mockLog;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MOCK_PORT: new URL(state.mockBaseURL).port,
    MOCK_API_KEY: 'mock-key',
    MOCK_SEQUENCE: options.sequence?.join(',') ?? 'tool_call_success,success',
    MOCK_REPEAT_LAST: '1',
    MOCK_PACKAGE_ENTRY: mockPackageEntry,
  };
  delete env.MOCK_TOOL_ARGUMENTS;
  delete env.MOCK_DUMP_MESSAGES;
  if (options.toolArguments !== undefined) env.MOCK_TOOL_ARGUMENTS = options.toolArguments;
  // 只在场景明确需要时记录消息角色与文本摘要；请求头与密钥从不记录
  if (options.dumpMessages === true) env.MOCK_DUMP_MESSAGES = '1';
  const child = spawn(process.execPath, [entry], {
    cwd: repo,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const collect = (chunk: Buffer | string): void => {
    output += String(chunk);
    writeFileSync(mockLog, output);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const deadline = Date.now() + 20_000;
  while (!output.includes('MOCK_READY') && Date.now() < deadline && child.exitCode === null) await delay(100);
  if (!output.includes('MOCK_READY')) {
    await stopProcessGroup(child.pid ?? 0);
    throw new Error('官方 Messages 假模型重启失败');
  }
  const updated = { ...state, mockPid: child.pid ?? 0, mockLog };
  writeFileSync(NATIVE_HOST_STATE_FILE, JSON.stringify(updated));
  return updated;
}

/** 关停整个进程组并删除这次用的 DSH_HOME。 */
export async function stopHost(state: HostState): Promise<void> {
  await stopProcessGroup(state.pid);
  await stopProcessGroup(state.mockPid);
  rmSync(state.home, { recursive: true, force: true });
}
