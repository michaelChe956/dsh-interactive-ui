/**
 * P07-T2 Studio 受管桥接的插件侧入口与命令发送器行为用例。
 *
 * 两条 stream.PassThrough 充当宿主与插件之间的双向管道：toHost 承载插件写出的帧，toPlugin 承载宿主写出的帧；
 * 最后一组用例用真实子进程与固定描述符（fd 3 读、fd 4 写）验证受管入口。
 * 同步点只有数据事件与显式给出的短超时，不依赖真实等待。
 */
import { execFileSync } from 'node:child_process';
import { closeSync, constants, createReadStream, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { afterEach, describe, expect, it } from 'vitest';
import type { IUIError } from '@iui/protocol';
import {
  IUI_CHANNEL_FRAME_LIMIT_BYTES,
  IUI_CHANNEL_VERSION,
  createStudioCommandSender,
  openStudioChannel,
  openStudioChannelFromDescriptors,
  type AckFrame,
  type StudioChannel,
  type StudioCommandOutcome,
  type StudioCommandSender,
  type StudioExecContext,
} from '../src/bridge.js';

const GENERATION = 'gen_0123456789abcdef01234567';
const STALE_GENERATION = 'gen_ffffffffffffffffffffffff';

type Settled<T> = { ok: true; value: T } | { ok: false; error: IUIError };

/** 立刻挂上成败处理：等待期间不会出现未处理的拒绝，断言统一落在结果对象上。 */
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: IUIError) => ({ ok: false as const, error }),
  );
}

/** 宿主侧观测点：按换行切出插件写出的帧，等下一帧靠数据事件而不是计时。 */
class HostTap {
  private readonly decoder = new StringDecoder('utf8');
  private rest = '';
  private readonly lines: string[] = [];
  private readonly waiters: Array<(line: string) => void> = [];
  /** 到目前为止看到的完整帧数。 */
  seen = 0;

  constructor(stream: Readable) {
    stream.on('data', (chunk: Buffer) => {
      this.rest += this.decoder.write(chunk);
      for (let newline = this.rest.indexOf('\n'); newline !== -1; newline = this.rest.indexOf('\n')) {
        const line = this.rest.slice(0, newline);
        this.rest = this.rest.slice(newline + 1);
        this.seen += 1;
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

/** 回执帧：只给协议里的字段，其余由默认值补齐。 */
function ackLine(requestId: string, patch: Partial<AckFrame> = {}): string {
  const frame = {
    version: IUI_CHANNEL_VERSION,
    generation: GENERATION,
    requestId,
    status: 'ok',
    surfaceId: 'sur_1',
    revision: 1,
    code: '',
    message: '',
    ...patch,
  };
  return `${JSON.stringify(frame)}\n`;
}

/** 工具执行上下文：身份、会话与嵌套关系全部来自宿主。 */
function execContext(overrides: Partial<StudioExecContext> = {}): StudioExecContext {
  return {
    callId: 'call_1',
    rootCallId: 'call_1',
    name: 'ui_present',
    arguments: { title: '选择', options: ['A', 'B'] },
    agent: { session: { id: 'sess_root', header: { origin: 'main' } } },
    parent: undefined,
    signal: new AbortController().signal,
    ...overrides,
  };
}

interface Harness {
  channel: StudioChannel;
  sender: StudioCommandSender;
  host: HostTap;
  toPlugin: PassThrough;
}

const opened: StudioChannel[] = [];

afterEach(() => {
  for (const channel of opened.splice(0)) channel.close();
});

/** 走完握手再拿到通道与命令发送器。 */
async function harness(options: { meetTimeoutMs?: number } = {}): Promise<Harness> {
  const toHost = new PassThrough();
  const toPlugin = new PassThrough();
  const host = new HostTap(toHost);
  toPlugin.write(`${JSON.stringify({ version: IUI_CHANNEL_VERSION, generation: GENERATION })}\n`);
  const channel = await openStudioChannel({
    read: toPlugin,
    write: toHost,
    initTimeoutMs: 1000,
    meetTimeoutMs: options.meetTimeoutMs,
  });
  opened.push(channel);
  return { channel, sender: createStudioCommandSender(channel), host, toPlugin };
}

/** 宿主与插件之间的一对真实管道端：插件侧用继承来的描述符，宿主侧用另外两端。 */
interface ManagedFds {
  pluginRead: number;
  pluginWrite: number;
  hostWrite: number;
  hostRead: number;
  dispose(): void;
}

/**
 * 用两条命名管道造一对真实描述符。
 * 命名管道的打开要两两 rendezvous：先开一个非阻塞只读端，另一端才能阻塞打开；
 * 再开一个阻塞只读端，正式读端才不会在空闲时拿到 EAGAIN。
 */
function managedFds(): ManagedFds {
  const dir = mkdtempSync(join(tmpdir(), 'iui-bridge-'));
  const toPlugin = join(dir, 'to-plugin');
  const toHost = join(dir, 'to-host');
  execFileSync('mkfifo', [toPlugin]);
  execFileSync('mkfifo', [toHost]);
  const spareIn = openSync(toPlugin, constants.O_RDONLY | constants.O_NONBLOCK);
  const hostWrite = openSync(toPlugin, constants.O_WRONLY);
  const pluginRead = openSync(toPlugin, constants.O_RDONLY);
  closeSync(spareIn);
  const spareOut = openSync(toHost, constants.O_RDONLY | constants.O_NONBLOCK);
  const pluginWrite = openSync(toHost, constants.O_WRONLY);
  const hostRead = openSync(toHost, constants.O_RDONLY);
  closeSync(spareOut);
  return {
    pluginRead,
    pluginWrite,
    hostWrite,
    hostRead,
    dispose() {
      // 插件侧的两个描述符归通道所有：通道关闭时已经关过，这里不重复关
      closeQuietly(hostWrite);
      closeQuietly(hostRead);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 宿主写出一帧：真实描述符上直接写，字节不经内存流。 */
function fsWrite(fd: number, text: string): void {
  writeSync(fd, text);
}

/** 关闭描述符：通道可能已经关过，重复关闭不算失败。 */
function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // 描述符已被通道关掉
  }
}

describe('Studio 命令发送器', () => {
  it('正常往返：present 的帧字段齐整，回执 ok 给出卡片 ID 与版本', async () => {
    const h = await harness();
    const pending = settle(h.sender.present(execContext()));
    const frame = JSON.parse(await h.host.next()) as Record<string, unknown>;
    expect(frame).toMatchObject({
      version: IUI_CHANNEL_VERSION,
      generation: GENERATION,
      requestId: 'sess_root:call_1',
      sessionId: 'sess_root',
      callId: 'call_1',
      command: 'present',
      payload: { title: '选择', options: ['A', 'B'] },
    });
    h.toPlugin.write(ackLine('sess_root:call_1', { status: 'ok', surfaceId: 'sur_1', revision: 3 }));
    const outcome = await pending;
    expect(outcome).toEqual({
      ok: true,
      value: expect.objectContaining({ status: 'ok', surfaceId: 'sur_1', revision: 3, needsReview: false }),
    });
  });

  it('身份只取自执行上下文：模型参数里的 sessionId 与 callId 一律忽略', async () => {
    const h = await harness();
    const pending = settle(
      h.sender.present(
        execContext({ arguments: { sessionId: 'fake-session', callId: 'fake-call', title: '标题' } }),
      ),
    );
    const frame = JSON.parse(await h.host.next()) as Record<string, unknown>;
    expect(frame.sessionId).toBe('sess_root');
    expect(frame.callId).toBe('call_1');
    expect(frame.payload).toEqual({ sessionId: 'fake-session', callId: 'fake-call', title: '标题' });
    h.toPlugin.write(ackLine('sess_root:call_1', { status: 'ok', surfaceId: 'sur_2', revision: 1 }));
    await pending;
  });

  it('非根调用不发帧：无 Agent、有父调用、rootCallId 不同、代理会话都被拒绝', async () => {
    const h = await harness();
    const cases: StudioExecContext[] = [
      execContext({ agent: undefined }),
      execContext({ parent: { callId: 'parent_1' } }),
      execContext({ rootCallId: 'call_root_other' }),
      execContext({ agent: { session: { id: 'sess_sub', header: { origin: 'subagent' } } } }),
    ];
    for (const exec of cases) {
      const result = await settle(h.sender.present(exec));
      expect(result).toEqual({ ok: false, error: expect.objectContaining({ code: 'ROOT_CALL_REQUIRED' }) });
    }
    expect(h.host.seen).toBe(0);
  });

  it('命令不在协议内时不发帧并拒绝 MALFORMED_FRAME', async () => {
    const h = await harness();
    const result = await settle(h.sender.send('explode', execContext()));
    expect(result).toEqual({ ok: false, error: expect.objectContaining({ code: 'MALFORMED_FRAME' }) });
    expect(h.host.seen).toBe(0);
  });

  it('payload 超过 128 KiB 时不发帧并拒绝 LIMIT_EXCEEDED', async () => {
    const h = await harness();
    const result = await settle(
      h.sender.present(execContext({ arguments: { text: 'x'.repeat(IUI_CHANNEL_FRAME_LIMIT_BYTES) } })),
    );
    expect(result).toEqual({ ok: false, error: expect.objectContaining({ code: 'LIMIT_EXCEEDED' }) });
    expect(h.host.seen).toBe(0);
  });

  it('宿主拒绝时给出协议逻辑码、拒绝说明，且不重发', async () => {
    const h = await harness();
    const pending = settle(h.sender.present(execContext()));
    await h.host.next();
    h.toPlugin.write(
      ackLine('sess_root:call_1', {
        status: 'rejected',
        code: 'DUPLICATE_CONFLICT',
        message: '同一调用号已受理过不同内容的请求',
      }),
    );
    const outcome = await pending;
    expect(outcome).toEqual({
      ok: true,
      value: expect.objectContaining({
        status: 'rejected',
        code: 'DUPLICATE_CONFLICT',
        needsReview: false,
        message: '同一调用号已受理过不同内容的请求',
      }),
    });
    expect(h.host.seen).toBe(1);
  });

  it('宿主受理但还没有卡片时标记待核对', async () => {
    const h = await harness();
    const pending = settle(h.sender.present(execContext()));
    await h.host.next();
    h.toPlugin.write(ackLine('sess_root:call_1', { status: 'pending', surfaceId: '' }));
    const outcome = await pending;
    expect(outcome).toEqual({
      ok: true,
      value: expect.objectContaining({ status: 'pending', surfaceId: '', needsReview: true }),
    });
  });

  it('超时后只按原 requestId 查询，不重发 present', async () => {
    const h = await harness({ meetTimeoutMs: 30 });
    const pending = settle(h.sender.present(execContext()));
    const first = JSON.parse(await h.host.next()) as Record<string, unknown>;
    expect(first.command).toBe('present');
    // 宿主不回执：等待超时后按原 requestId 查询
    const second = JSON.parse(await h.host.next()) as Record<string, unknown>;
    expect(second.command).toBe('lookup');
    expect(second.requestId).toBe(first.requestId);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.callId).toBe(first.callId);
    expect(second.payload).toEqual(first.payload);
    h.toPlugin.write(ackLine(String(first.requestId), { status: 'ok', surfaceId: 'sur_late', revision: 5 }));
    const outcome = await pending;
    expect(outcome).toEqual({
      ok: true,
      value: expect.objectContaining({ status: 'ok', surfaceId: 'sur_late', revision: 5 }),
    });
    expect(h.host.seen).toBe(2);
  });

  it('超时后查不到原回执时给出待核对的失败结果', async () => {
    const h = await harness({ meetTimeoutMs: 30 });
    const pending = settle(h.sender.present(execContext()));
    const first = JSON.parse(await h.host.next()) as Record<string, unknown>;
    await h.host.next();
    h.toPlugin.write(
      ackLine(String(first.requestId), { status: 'rejected', surfaceId: '', code: 'RECEIPT_UNKNOWN' }),
    );
    const outcome = await pending;
    expect(outcome).toEqual({
      ok: true,
      value: expect.objectContaining({ status: 'failed', code: 'RECEIPT_UNKNOWN', needsReview: true }),
    });
    expect(h.host.seen).toBe(2);
  });

  it('等待期间执行信号中止时停止等待并拒绝 ABORTED', async () => {
    const h = await harness({ meetTimeoutMs: 1000 });
    const controller = new AbortController();
    const pending = settle(h.sender.present(execContext({ signal: controller.signal })));
    await h.host.next();
    controller.abort();
    const outcome = await pending;
    expect(outcome).toEqual({ ok: false, error: expect.objectContaining({ code: 'ABORTED' }) });
  });
});

describe('受管入口的握手', () => {
  it('初始化帧版本不符时拒绝握手，不写任何帧', async () => {
    const toHost = new PassThrough();
    const toPlugin = new PassThrough();
    const host = new HostTap(toHost);
    toPlugin.write(`${JSON.stringify({ version: 'iui/2.0', generation: GENERATION })}\n`);
    const result = await settle(openStudioChannel({ read: toPlugin, write: toHost, initTimeoutMs: 500 }));
    expect(result).toEqual({ ok: false, error: expect.objectContaining({ code: 'MALFORMED_FRAME' }) });
    expect(host.seen).toBe(0);
  });

  it('缺首帧时拒绝握手，不写任何帧', async () => {
    const toHost = new PassThrough();
    const toPlugin = new PassThrough();
    const host = new HostTap(toHost);
    toPlugin.end();
    const result = await settle(openStudioChannel({ read: toPlugin, write: toHost, initTimeoutMs: 500 }));
    expect(result).toEqual({ ok: false, error: expect.objectContaining({ code: 'CHANNEL_CLOSED' }) });
    expect(host.seen).toBe(0);
  });

  it('回执代次不符时让通道失效并拒绝 GENERATION_STALE', async () => {
    const h = await harness();
    const pending = settle(h.sender.present(execContext()));
    await h.host.next();
    h.toPlugin.write(ackLine('sess_root:call_1', { generation: STALE_GENERATION }));
    const outcome = await pending;
    expect(outcome).toEqual({ ok: false, error: expect.objectContaining({ code: 'GENERATION_STALE' }) });
  });

  it('受管入口从固定描述符读首帧，校验通过才允许发送', async () => {
    const fds = managedFds();
    const hostSide = new HostTap(createReadStream('', { fd: fds.hostRead, autoClose: false }));
    try {
      const opening = openStudioChannelFromDescriptors({ readFd: fds.pluginRead, writeFd: fds.pluginWrite });
      // 宿主先送出唯一一帧初始化帧，插件读到并校验通过后才允许发送
      fsWrite(fds.hostWrite, `${JSON.stringify({ version: IUI_CHANNEL_VERSION, generation: GENERATION })}\n`);
      const channel = await opening;
      opened.push(channel);
      expect(channel.generation).toBe(GENERATION);
      const sender = createStudioCommandSender(channel);
      const pending = sender.present(execContext());
      const frame = JSON.parse(await hostSide.next()) as Record<string, unknown>;
      expect(frame).toMatchObject({
        version: IUI_CHANNEL_VERSION,
        generation: GENERATION,
        sessionId: 'sess_root',
        callId: 'call_1',
        command: 'present',
      });
      fsWrite(
        fds.hostWrite,
        ackLine('sess_root:call_1', { status: 'ok', surfaceId: 'sur_fd', revision: 7 }),
      );
      const outcome: StudioCommandOutcome = await pending;
      expect(outcome).toEqual(expect.objectContaining({ status: 'ok', surfaceId: 'sur_fd', revision: 7 }));
    } finally {
      fds.dispose();
    }
  });
});
