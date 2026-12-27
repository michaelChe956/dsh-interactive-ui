/**
 * Studio 受管进程入口的行为级验收：通道到命令接收方的映射，以及握手后登记工具、释放时注销。
 * 用真实的流与通道客户端驱动，不启动 DSH 或 Studio。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { IUI_CHANNEL_VERSION, StudioChannel, type AckFrame, type RequestFrame } from '../src/bridge.js';
import { CommandRejectedError, type CommandContext } from '../src/tools.js';
import { apply, bridgeSink } from '../src/studio-entry.js';

const GENERATION = 'gen_0123456789abcdef01234567';

const CONTEXT: CommandContext = {
  callId: 'call_1',
  rootCallId: 'call_1',
  toolName: 'ui_present',
  sessionId: 'sess_root',
  sessionIsSubagent: false,
  signal: undefined,
};

/** 宿主侧观测点：按换行切出插件写出的帧，等下一帧靠数据事件而不是计时。 */
class HostTap {
  private readonly decoder = new StringDecoder('utf8');
  private rest = '';
  private readonly lines: string[] = [];
  private readonly waiters: Array<(line: string) => void> = [];

  constructor(stream: Readable) {
    stream.on('data', (chunk: Buffer) => {
      this.rest += this.decoder.write(chunk);
      for (let newline = this.rest.indexOf('\n'); newline !== -1; newline = this.rest.indexOf('\n')) {
        const line = this.rest.slice(0, newline);
        this.rest = this.rest.slice(newline + 1);
        const waiter = this.waiters.shift();
        if (waiter) waiter(line);
        else this.lines.push(line);
      }
    });
  }

  next(): Promise<string> {
    const line = this.lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    const { promise, resolve } = Promise.withResolvers<string>();
    this.waiters.push(resolve);
    return promise;
  }
}

interface Pipes {
  readonly toHost: PassThrough;
  readonly toPlugin: PassThrough;
  readonly host: HostTap;
}

function pipes(): Pipes {
  const toHost = new PassThrough();
  const toPlugin = new PassThrough();
  return { toHost, toPlugin, host: new HostTap(toHost) };
}

const INIT = `${JSON.stringify({ version: IUI_CHANNEL_VERSION, generation: GENERATION })}\n`;

function ackLine(fields: Partial<AckFrame> & { requestId: string }): string {
  const ack: AckFrame = {
    version: IUI_CHANNEL_VERSION,
    generation: GENERATION,
    status: 'ok',
    surfaceId: '',
    revision: 0,
    code: '',
    message: '',
    ...fields,
  };
  return `${JSON.stringify(ack)}\n`;
}

/**
 * 受管入口的固定描述符：读端用命名管道（宿主一直开着，读端不会读到结尾），
 * 写端用临时文件，宿主事后读文件就能看到插件写出的帧。
 */
interface ManagedDescriptors {
  readFd: number;
  writeFd: number;
  hostWrite: number;
  dispose(): void;
}

function managedDescriptors(): ManagedDescriptors {
  const dir = mkdtempSync(join(tmpdir(), 'iui-entry-'));
  const fifo = join(dir, 'channel');
  const frames = join(dir, 'frames.jsonl');
  execFileSync('mkfifo', [fifo]);
  // 命名管道的打开要两两 rendezvous：先开一个非阻塞只读端，另一端才能阻塞打开
  const spare = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  const hostWrite = openSync(fifo, constants.O_WRONLY);
  const readFd = openSync(fifo, constants.O_RDONLY);
  closeSync(spare);
  const writeFd = openSync(frames, 'a');
  return {
    readFd,
    writeFd,
    hostWrite,
    dispose() {
      closeSync(hostWrite);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function caught(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
    return 'resolved';
  } catch (error) {
    return error;
  }
}

describe('bridgeSink', () => {
  it('每次工具调用发一帧：payload 是完整参数，成功回执映射成命令回执', async () => {
    const p = pipes();
    const channel = new StudioChannel({ read: p.toPlugin, write: p.toHost, generation: GENERATION });
    const sink = bridgeSink(channel);
    const args = { title: '报销单', summary: '一行摘要', view: { root: 'stack' }, data: { amount: 100 } };
    const sending = sink.accept({ tool: 'ui_present', args }, CONTEXT);
    const frame = JSON.parse(await p.host.next()) as RequestFrame;
    expect(frame).toEqual({
      version: IUI_CHANNEL_VERSION,
      generation: GENERATION,
      requestId: 'sess_root:call_1',
      sessionId: 'sess_root',
      callId: 'call_1',
      command: 'present',
      payload: args,
    });
    p.toPlugin.write(ackLine({ requestId: frame.requestId, surfaceId: 'sf_9', revision: 2 }));
    expect(await sending).toEqual({ surfaceId: 'sf_9', revision: 2, anchorCallId: 'call_1' });
    channel.close();
  });

  it('Form 初值类型冲突在发帧前拒绝，错误含实际路径且不发送帧', async () => {
    const send = vi.fn();
    const channel = { generation: GENERATION, send } as unknown as StudioChannel;
    const sink = bridgeSink(channel);
    const cases = [
      {
        schema: { type: 'object', properties: { bank_account: { type: 'string' } } },
        form: { bank_account: 6222000000000000 },
        path: '/form/bank_account',
        expected: '应为 string',
      },
      {
        schema: { type: 'object', properties: { count: { type: 'number' } } },
        form: { count: '5' },
        path: '/form/count',
        expected: '应为 number',
      },
      {
        schema: { type: 'object', properties: { day: { type: 'string', format: 'date' } } },
        form: { day: 20261220 },
        path: '/form/day',
        expected: '应为 string',
      },
    ];
    for (const testCase of cases) {
      const args = {
        title: '初值类型校验',
        summary: '测试',
        view: {
          modes: ['inline'],
          root: 'main',
          components: [
            { id: 'main', type: 'Stack', children: ['form'] },
            { id: 'form', type: 'Form', bind: '/form', writable: 'both', schema: testCase.schema },
          ],
          actions: [],
        },
        data: { form: testCase.form },
      };
      const rejected = await caught(() => sink.accept({ tool: 'ui_present', args }, CONTEXT));
      expect(rejected).toBeInstanceOf(CommandRejectedError);
      expect(rejected).toMatchObject({ code: 'INVALID_FIELD', path: testCase.path });
      expect((rejected as Error).message).toContain('表单初值类型不符');
      expect((rejected as Error).message).toContain(testCase.expected);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('Form 初值类型匹配时 payload 原样发送，保留前导零和数字类型', async () => {
    const p = pipes();
    const channel = new StudioChannel({ read: p.toPlugin, write: p.toHost, generation: GENERATION });
    const sink = bridgeSink(channel);
    const args = {
      title: '初值类型校验',
      summary: '测试',
      view: {
        modes: ['inline'],
        root: 'main',
        components: [
          { id: 'main', type: 'Stack', children: ['form'] },
          {
            id: 'form',
            type: 'Form',
            bind: '/form',
            writable: 'both',
            schema: {
              type: 'object',
              properties: { note: { type: 'string' }, count: { type: 'number' } },
            },
          },
        ],
        actions: [],
      },
      data: { form: { note: '000123', count: 5 } },
    };
    const expected = structuredClone(args);
    const sending = sink.accept({ tool: 'ui_present', args }, CONTEXT);
    const frame = JSON.parse(await p.host.next()) as RequestFrame;
    expect(frame.payload).toEqual(expected);
    expect(frame.payload).toEqual({
      ...expected,
      data: { form: { note: '000123', count: 5 } },
    });
    p.toPlugin.write(ackLine({ requestId: frame.requestId, surfaceId: 'sf_10', revision: 1 }));
    expect(await sending).toEqual({ surfaceId: 'sf_10', revision: 1, anchorCallId: 'call_1' });
    channel.close();
  });

  it('省略 data 的根 Form 标量 Schema 与原生一致，仍发送帧', async () => {
    const p = pipes();
    const channel = new StudioChannel({ read: p.toPlugin, write: p.toHost, generation: GENERATION });
    const sink = bridgeSink(channel);
    const args = {
      title: '省略数据',
      summary: '测试',
      view: {
        modes: ['inline'],
        root: 'form',
        components: [{ id: 'form', type: 'Form', schema: { type: 'string' } }],
        actions: [],
      },
    };
    const sending = sink.accept({ tool: 'ui_present', args }, CONTEXT);
    const frame = JSON.parse(await p.host.next()) as RequestFrame;
    expect(frame.payload).toEqual(args);
    p.toPlugin.write(ackLine({ requestId: frame.requestId, surfaceId: 'sf_11', revision: 1 }));
    expect(await sending).toEqual({ surfaceId: 'sf_11', revision: 1, anchorCallId: 'call_1' });
    channel.close();
  });

  it('更新与关闭分别映射成 update 与 close', async () => {
    const p = pipes();
    const channel = new StudioChannel({ read: p.toPlugin, write: p.toHost, generation: GENERATION });
    const sink = bridgeSink(channel);
    for (const [tool, command] of [
      ['ui_update', 'update'],
      ['ui_close', 'close'],
    ] as const) {
      // 请求号在同一通道内只能用一次：每次调用各有自己的调用号
      const sending = sink.accept(
        { tool, args: { surfaceId: 'sf_9' } },
        { ...CONTEXT, toolName: tool, callId: `call_${command}`, rootCallId: `call_${command}` },
      );
      const frame = JSON.parse(await p.host.next()) as RequestFrame;
      expect(frame.command).toBe(command);
      p.toPlugin.write(ackLine({ requestId: frame.requestId, surfaceId: 'sf_9', revision: 3 }));
      expect(await sending).toMatchObject({ surfaceId: 'sf_9', revision: 3 });
    }
    channel.close();
  });

  it('代理会话的调用被根调用门禁挡住，通道上不会出现帧', async () => {
    const p = pipes();
    const channel = new StudioChannel({ read: p.toPlugin, write: p.toHost, generation: GENERATION });
    const sink = bridgeSink(channel);
    const rejected = await caught(() => sink.accept({ tool: 'ui_present', args: {} }, { ...CONTEXT, sessionIsSubagent: true }));
    expect(rejected).toBeInstanceOf(CommandRejectedError);
    expect(rejected).toMatchObject({ code: 'ROOT_CALL_REQUIRED' });
    channel.close();
  });

  it('宿主拒绝的回执与通道自身的失败都变成带协议逻辑码的拒绝', async () => {
    const p = pipes();
    const channel = new StudioChannel({ read: p.toPlugin, write: p.toHost, generation: GENERATION });
    const sink = bridgeSink(channel);
    const sending = sink.accept({ tool: 'ui_present', args: {} }, CONTEXT);
    const frame = JSON.parse(await p.host.next()) as RequestFrame;
    p.toPlugin.write(
      ackLine({
        requestId: frame.requestId,
        status: 'rejected',
        code: 'INVALID_FIELD',
        message: 'INVALID_FIELD /view/modes: 视图模式必须是非空数组',
      }),
    );
    const rejected = await caught(() => sending);
    expect(rejected).toBeInstanceOf(CommandRejectedError);
    expect(rejected).toMatchObject({
      code: 'INVALID_FIELD',
      message: 'Studio 拒绝了这次请求：INVALID_FIELD /view/modes: 视图模式必须是非空数组',
    });

    channel.close();
    const closed = await caught(() => sink.accept({ tool: 'ui_present', args: {} }, CONTEXT));
    expect(closed).toBeInstanceOf(CommandRejectedError);
    expect(closed).toMatchObject({ code: 'CHANNEL_CLOSED' });
  });
});

describe('Studio 入口', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function context(): { ctx: Record<string, unknown>; tools: ToolDefinition[]; disposed: () => number; release(): void } {
    const tools: ToolDefinition[] = [];
    const disposers: Array<() => unknown> = [];
    let disposed = 0;
    const ctx = {
      effect(execute: () => (() => unknown) | void): void {
        const dispose = execute();
        if (typeof dispose === 'function') disposers.push(dispose);
      },
      tools: {
        register(definition: ToolDefinition): () => void {
          tools.push(definition);
          return () => {
            disposed += 1;
          };
        },
      },
    };
    return {
      ctx,
      tools,
      disposed: () => disposed,
      release(): void {
        for (const dispose of disposers.splice(0)) dispose();
      },
    };
  }

  it('受管入口从固定描述符握手：读到首帧之后才登记工具', async () => {
    const fds = managedDescriptors();
    const h = context();
    const { promise, resolve } = Promise.withResolvers<void>();
    try {
      apply(h.ctx as never, { descriptors: { readFd: fds.readFd, writeFd: fds.writeFd } });
      setImmediate(resolve);
      await promise;
      expect(h.tools).toEqual([]);
      writeSync(fds.hostWrite, INIT);
      await vi.waitFor(() => expect(h.tools.map((tool) => tool.name).sort()).toEqual(['ui_close', 'ui_present', 'ui_update']));
      h.release();
    } finally {
      fds.dispose();
    }
  });

  it('握手绑定代次后才登记三个工具；释放时注销工具并关闭通道', async () => {
    const p = pipes();
    const h = context();
    apply(h.ctx as never, { bootstrap: { read: p.toPlugin, write: p.toHost, initTimeoutMs: 5_000 } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.tools).toEqual([]);
    p.toPlugin.write(INIT);
    await vi.waitFor(() => expect(h.tools.map((tool) => tool.name).sort()).toEqual(['ui_close', 'ui_present', 'ui_update']));
    h.release();
    expect(h.disposed()).toBe(3);
    expect(p.toHost.destroyed || p.toHost.writable === false).toBe(true);
  });

  it('握手失败时不登记工具，也不向通道写出任何东西；诊断只进标准错误', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const p = pipes();
    let written = 0;
    p.toHost.on('data', () => {
      written += 1;
    });
    const h = context();
    apply(h.ctx as never, { bootstrap: { read: p.toPlugin, write: p.toHost, initTimeoutMs: 20 } });
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(String(error.mock.calls[0]?.[0])).toContain('interactive-ui');
    expect(h.tools).toEqual([]);
    expect(written).toBe(0);
    h.release();
  });
});

describe('Studio 入口打包产物', () => {
  it('是可独立导入的单文件 ESM，清单里的摘要与实际文件一致', async () => {
    const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const artifact = join(pkgRoot, 'dist', 'studio-entry.mjs');
    const manifestFile = join(pkgRoot, 'dist', 'studio-entry.manifest.json');
    // 源码比产物新时重新打包：产物是入参，不能拿旧的当新的
    const source = join(pkgRoot, 'src', 'studio-entry.ts');
    const stale =
      !existsSync(artifact) ||
      !existsSync(manifestFile) ||
      statSync(source).mtimeMs > statSync(artifact).mtimeMs;
    if (stale) {
      execFileSync(process.execPath, [join(pkgRoot, 'scripts', 'build-studio.mjs')], { cwd: pkgRoot, stdio: 'pipe' });
    }
    const bytes = readFileSync(artifact);
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { name: string; version: string; artifact: string; bytes: number; sha256: string };
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as { name: string; version: string };
    expect(manifest).toMatchObject({ name: pkg.name, version: pkg.version, artifact: 'studio-entry.mjs', bytes: bytes.byteLength });
    expect(manifest.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));

    // 产物在这次测试里才生成，路径运行期才确定，无法静态导入
    const imported = await import(pathToFileURL(artifact).href);
    expect(Object.keys(imported).sort()).toEqual(['apply', 'bridgeSink', 'inject', 'name']);
    expect(imported.name).toBe('harness-interactive-ui');
    expect(imported.inject).toEqual(['tools']);
    expect(typeof imported.apply).toBe('function');
    expect(typeof imported.bridgeSink).toBe('function');
  }, 60_000);
});
