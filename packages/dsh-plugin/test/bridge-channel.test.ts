/**
 * P07-T1 Studio 通道客户端的行为用例。
 *
 * 两条 stream.PassThrough 充当宿主与插件之间的双向管道：toHost 承载插件写出的帧，toPlugin 承载宿主写出的帧。
 * 同步点只有数据事件与显式拨动的假时钟，不依赖真实计时。
 */
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IUIError } from '@iui/protocol';
import {
  IUI_CHANNEL_FRAME_LIMIT_BYTES,
  IUI_CHANNEL_VERSION,
  StudioChannel,
  openStudioChannel,
  type AckFrame,
  type IUIBootstrap,
  type RequestFrame,
  type StudioChannelOptions,
} from '../src/bridge.js';

const GENERATION = 'gen_0123456789abcdef01234567';
const STALE_GENERATION = 'gen_ffffffffffffffffffffffff';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: IUIError };

/** 立刻挂上成败处理：等待期间不会出现未处理的拒绝，断言统一落在结果对象上。 */
function settle<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: IUIError) => ({ ok: false as const, error }),
  );
}

/** 让已排队的流事件跑完一轮事件循环，不涉及计时。 */
function flush(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

/** 宿主侧观测点：按换行切出插件写出的帧，等下一帧靠数据事件而不是计时。 */
class HostTap {
  private readonly chunks: Buffer[] = [];
  private readonly decoder = new StringDecoder('utf8');
  private rest = '';
  private readonly lines: string[] = [];
  private waiters: Array<(line: string) => void> = [];
  /** 到目前为止看到的完整帧数。 */
  seen = 0;

  constructor(stream: Readable) {
    stream.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk);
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

  /** 写到宿主侧的全部原始字节。 */
  raw(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

interface Pipes {
  toHost: PassThrough;
  toPlugin: PassThrough;
  host: HostTap;
}

function pipes(): Pipes {
  const toHost = new PassThrough();
  const toPlugin = new PassThrough();
  return { toHost, toPlugin, host: new HostTap(toHost) };
}

function request(overrides: Partial<RequestFrame> = {}): RequestFrame {
  return {
    version: IUI_CHANNEL_VERSION,
    generation: GENERATION,
    requestId: 'req_1',
    sessionId: 'sess_root',
    callId: 'call_1',
    command: 'present',
    payload: { text: 'hello' },
    ...overrides,
  };
}

function initLine(generation: string): string {
  return `${JSON.stringify({ version: IUI_CHANNEL_VERSION, generation })}\n`;
}

function ackLine(fields: Partial<AckFrame> & { requestId: string }): string {
  const { requestId, ...rest } = fields;
  const ack: AckFrame = {
    version: IUI_CHANNEL_VERSION,
    generation: GENERATION,
    requestId,
    status: 'ok',
    surfaceId: '',
    revision: 0,
    code: '',
    message: '',
    ...rest,
  };
  return `${JSON.stringify(ack)}\n`;
}

/** 可写出协议外字段的回执原文。 */
function rawAck(patch: Record<string, unknown>): string {
  return `${JSON.stringify({
    version: IUI_CHANNEL_VERSION,
    generation: GENERATION,
    requestId: 'req_1',
    status: 'ok',
    surfaceId: 'sur_1',
    revision: 1,
    code: '',
    ...patch,
  })}\n`;
}

const channels: StudioChannel[] = [];

function open(p: Pipes, meetTimeoutMs?: number): StudioChannel {
  const options: StudioChannelOptions = { read: p.toPlugin, write: p.toHost, generation: GENERATION };
  if (meetTimeoutMs !== undefined) options.meetTimeoutMs = meetTimeoutMs;
  const channel = new StudioChannel(options);
  channels.push(channel);
  return channel;
}

function bootstrap(p: Pipes, initTimeoutMs = 60_000): IUIBootstrap {
  return { read: p.toPlugin, write: p.toHost, initTimeoutMs };
}

/** 握手失败后的收尾：没有写出任何帧，读写句柄都已释放。 */
async function expectReleased(p: Pipes): Promise<void> {
  await flush();
  expect(p.host.seen).toBe(0);
  expect(p.toPlugin.destroyed).toBe(true);
  expect(p.toHost.destroyed).toBe(true);
}

afterEach(() => {
  channels.splice(0).forEach((channel) => channel.close());
  vi.useRealTimers();
});

describe('openStudioChannel 握手', () => {
  it('openStudioChannel 对错代次或缺失首帧报错，拒绝注册', async () => {
    // 首帧是别的代次留下的回执而不是初始化帧：不能据此绑定代次
    const stale = pipes();
    const staleOpening = settle(openStudioChannel(bootstrap(stale)));
    stale.toPlugin.write(ackLine({ requestId: 'req_old', generation: STALE_GENERATION, surfaceId: 'sur_old', revision: 1 }));
    expect(await staleOpening).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
    await expectReleased(stale);

    // 读端在没有任何首帧时结束
    const eof = pipes();
    const eofOpening = settle(openStudioChannel(bootstrap(eof)));
    eof.toPlugin.end();
    expect(await eofOpening).toMatchObject({ ok: false, error: { code: 'CHANNEL_CLOSED' } });
    await expectReleased(eof);

    // 只有半帧就断开，同样算缺失首帧
    const partial = pipes();
    const partialOpening = settle(openStudioChannel(bootstrap(partial)));
    partial.toPlugin.write('{"version":"iui/1.0","generation":"gen_');
    partial.toPlugin.end();
    expect(await partialOpening).toMatchObject({ ok: false, error: { code: 'CHANNEL_CLOSED' } });
    await expectReleased(partial);
  });

  it('openStudioChannel 对版本不符、重复键或缺字段的初始化帧报错', async () => {
    const badFrames = [
      '{"version":"iui/0.9","generation":"gen_a"}\n',
      '{"version":"iui/1.0","generation":"gen_a","generation":"gen_b"}\n',
      '{"version":"iui/1.0"}\n',
      '{"version":"iui/1.0","generation":""}\n',
      '{"version":"iui/1.0","generation":"gen_a","sessionId":"sess_1"}\n',
    ];
    for (const line of badFrames) {
      const p = pipes();
      const opening = settle(openStudioChannel(bootstrap(p)));
      p.toPlugin.write(line);
      expect(await opening, line).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
      await expectReleased(p);
    }
  });

  it('openStudioChannel 对含转义孤立代理项或非法 UTF-8 的初始化帧报错 MALFORMED_FRAME', async () => {
    // 转义解出的孤立代理项不是合法 Unicode：不能带着它完成握手
    const badLines = [
      '{"version":"iui/1.0","generation":"gen_\\ud83d"}\n',
      '{"version":"iui/1.0","generation":"gen_\\ude00"}\n',
      '{"version":"iui/1.0","generation":"gen_a","note":"\\ud83d\\ude00\\ud83d"}\n',
    ];
    for (const line of badLines) {
      const p = pipes();
      const opening = settle(openStudioChannel(bootstrap(p)));
      p.toPlugin.write(line);
      expect(await opening, line).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
      await expectReleased(p);
    }

    // 原始字节不是合法 UTF-8（CESU-8 编码的孤立代理项）：在逐行读入器的字节入口拒收，不会被替换成 U+FFFD 后放行
    const invalid = pipes();
    const invalidOpening = settle(openStudioChannel(bootstrap(invalid)));
    invalid.toPlugin.write(
      Buffer.concat([
        Buffer.from('{"version":"iui/1.0","generation":"gen_', 'utf8'),
        Buffer.from([0xed, 0xa0, 0xbd]),
        Buffer.from('"}\n', 'utf8'),
      ]),
    );
    expect(await invalidOpening).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
    await expectReleased(invalid);

    // 合法的转义代理对照常通过：解出的码点就是代次的一部分
    const paired = pipes();
    const pairedOpening = openStudioChannel(bootstrap(paired));
    paired.toPlugin.write('{"version":"iui/1.0","generation":"gen_\\ud83d\\ude00"}\n');
    const channel = await pairedOpening;
    channels.push(channel);
    const pending = settle(channel.send(request({ generation: 'gen_😀' })));
    await paired.host.next();
    paired.toPlugin.write(ackLine({ requestId: 'req_1', generation: 'gen_😀', surfaceId: 'sur_1', revision: 1 }));
    expect(await pending).toMatchObject({ ok: true, value: { surfaceId: 'sur_1' } });
  });

  it('openStudioChannel 在 initTimeoutMs 内没有首帧时拒绝 TIMEOUT', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const p = pipes();
    const outcome = settle(openStudioChannel(bootstrap(p, 1_000)));
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    await expectReleased(p);
  });

  it('openStudioChannel 拒绝超过单帧上限的初始化帧', async () => {
    const p = pipes();
    const opening = settle(openStudioChannel(bootstrap(p)));
    p.toPlugin.write(`{"version":"iui/1.0","generation":"${'x'.repeat(IUI_CHANNEL_FRAME_LIMIT_BYTES)}"}\n`);
    expect(await opening).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });
    await expectReleased(p);
  });

  it('openStudioChannel 拒绝读端出错时的握手并释放句柄', async () => {
    const p = pipes();
    const opening = settle(openStudioChannel(bootstrap(p)));
    p.toPlugin.destroy(new Error('EBADF'));
    expect(await opening).toMatchObject({ ok: false, error: { code: 'CHANNEL_UNAVAILABLE' } });
    await expectReleased(p);
  });

  it('握手完成后别的代次的帧让通道按 GENERATION_STALE 撤销', async () => {
    const p = pipes();
    const opening = openStudioChannel(bootstrap(p));
    p.toPlugin.write(initLine(GENERATION));
    const channel = await opening;
    channels.push(channel);
    const pending = settle(channel.send(request()));
    await p.host.next();
    p.toPlugin.write(initLine(STALE_GENERATION));
    expect(await pending).toMatchObject({ ok: false, error: { code: 'GENERATION_STALE' } });
    // 代次被撤销后通道不再可用
    expect(await settle(channel.send(request({ requestId: 'req_2' })))).toMatchObject({
      ok: false,
      error: { code: 'CHANNEL_CLOSED' },
    });
    expect(p.host.seen).toBe(1);
  });

  it('导入不等待首帧，握手只在调用 openStudioChannel 后开始且不同步阻塞', async () => {
    vi.resetModules();
    const p = pipes();
    // 必须动态导入：本用例观察的就是模块求值这一刻，顶部静态导入早已求值，无法观察。
    const bridge = await import('../src/bridge.js');
    expect(p.toPlugin.listenerCount('data')).toBe(0);
    expect(p.host.seen).toBe(0);

    const opening = bridge.openStudioChannel(bootstrap(p));
    const outcome = settle(opening);
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    // 首帧在调用返回之后才写入，握手仍然完成
    p.toPlugin.write(initLine(GENERATION));
    const channel = await opening;
    channels.push(channel);
    expect(channel.generation).toBe(GENERATION);
    const roundTrip = settle(channel.send(request()));
    await p.host.next();
    p.toPlugin.write(ackLine({ requestId: 'req_1', surfaceId: 'sur_1', revision: 1 }));
    expect(await roundTrip).toMatchObject({ ok: true, value: { surfaceId: 'sur_1' } });
  });
});

describe('StudioChannel.send', () => {
  it('StudioChannel.send 写出单行 UTF-8 JSON 帧并按 requestId 对应回执', async () => {
    const p = pipes();
    const channel = open(p);
    const frame = request({ payload: { 标题: '确认删除「订单 #1」？', 标记: '🧪' } });
    const pending = settle(channel.send(frame));
    await p.host.next();
    const raw = p.host.raw();
    // 以换行结尾，且只含一帧
    expect(raw[raw.length - 1]).toBe(0x0a);
    expect(raw.filter((byte) => byte === 0x0a)).toHaveLength(1);
    expect(raw.toString('utf8')).toBe(`${JSON.stringify(frame)}\n`);
    expect(p.host.seen).toBe(1);

    p.toPlugin.write(ackLine({ requestId: 'req_1', surfaceId: 'sur_1', revision: 3 }));
    expect(await pending).toEqual({
      ok: true,
      value: {
        version: IUI_CHANNEL_VERSION,
        generation: GENERATION,
        requestId: 'req_1',
        status: 'ok',
        surfaceId: 'sur_1',
        revision: 3,
        code: '',
        message: '',
      },
    });
  });

  it('StudioChannel.send 对超过 128 KiB 的帧不写出并拒绝 LIMIT_EXCEEDED', async () => {
    const p = pipes();
    const channel = open(p);
    // 字符数不到上限、UTF-8 字节数超过上限：按字节计
    const multibyte = request({ payload: { text: '中'.repeat(45_000) } });
    expect(await settle(channel.send(multibyte))).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });

    // 恰好等于上限的帧照常写出
    const edge = request({ requestId: 'req_edge', payload: { text: '' } });
    const overhead = Buffer.byteLength(JSON.stringify(edge), 'utf8');
    const exact = { ...edge, payload: { text: 'a'.repeat(IUI_CHANNEL_FRAME_LIMIT_BYTES - overhead) } };
    const exactPending = settle(channel.send(exact));
    const line = await p.host.next();
    expect(Buffer.byteLength(line, 'utf8')).toBe(IUI_CHANNEL_FRAME_LIMIT_BYTES);
    p.toPlugin.write(ackLine({ requestId: 'req_edge', surfaceId: 'sur_edge', revision: 0 }));
    expect(await exactPending).toMatchObject({ ok: true });

    // 多出一个字节就拒绝，且被拒的帧不出现在通道上
    const over = { ...edge, requestId: 'req_over', payload: { text: 'a'.repeat(IUI_CHANNEL_FRAME_LIMIT_BYTES - overhead + 1) } };
    expect(await settle(channel.send(over))).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });
    await flush();
    expect(p.host.seen).toBe(1);
  });

  it('StudioChannel.send 在 meetTimeoutMs 内未收到回执时拒绝 TIMEOUT 且通道上只有一帧', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const p = pipes();
    // 不传 meetTimeoutMs：默认等待 10 秒
    const channel = open(p);
    const pending = settle(channel.send(request()));
    expect(await p.host.next()).toBe(`${JSON.stringify(request())}`);
    await vi.advanceTimersByTimeAsync(9_999);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    // 之后也不会自动重发
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.host.seen).toBe(1);
  });

  it('回执 generation 与当前代次不同时拒绝 GENERATION_STALE', async () => {
    const p = pipes();
    const channel = open(p);
    const pending = settle(channel.send(request()));
    await p.host.next();
    p.toPlugin.write(ackLine({ requestId: 'req_1', generation: STALE_GENERATION, surfaceId: 'sur_x', revision: 1 }));
    expect(await pending).toMatchObject({ ok: false, error: { code: 'GENERATION_STALE' } });
  });

  it('含重复键的回执帧被拒绝 MALFORMED_FRAME', async () => {
    const p = pipes();
    const channel = open(p);
    const pending = settle(channel.send(request()));
    await p.host.next();
    p.toPlugin.write(
      `{"version":"iui/1.0","generation":"${GENERATION}","requestId":"req_1","status":"ok","status":"rejected","surfaceId":"sur_1","revision":1,"code":""}\n`,
    );
    expect(await pending).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
    // 被拒的帧没有完成请求，通道上也没有补发
    await flush();
    expect(p.host.seen).toBe(1);
  });

  it('含转义孤立代理项的回执帧被拒绝 MALFORMED_FRAME，合法的转义代理对照常接受', async () => {
    const p = pipes();
    const channel = open(p);
    const head = '{"version":"iui/1.0","generation":"' + GENERATION + '","requestId":"';
    const loneBodies = [
      '"status":"ok","surfaceId":"sur_1","revision":1,"code":"","message":"\\ud83d"',
      '"status":"rejected","surfaceId":"","revision":0,"code":"INVALID\\ude00FIELD"',
      '"status":"ok","surfaceId":"sur\\ud83d","revision":1,"code":""',
      '"status":"ok","surfaceId":"sur_1","revision":1,"code":"","message":"\\ud83d\\ude00\\ude00"',
    ];
    for (const [index, body] of loneBodies.entries()) {
      const requestId = `req_lone_${index}`;
      const pending = settle(channel.send(request({ requestId })));
      await p.host.next();
      p.toPlugin.write(`${head}${requestId}",${body}}\n`);
      expect(await pending, body).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
    }
    // 被拒的帧没有完成任何请求，通道上也没有补发
    await flush();
    expect(p.host.seen).toBe(loneBodies.length);

    // 合法的转义代理对照常接受：解出的码点原样进入拒绝说明
    const paired = settle(channel.send(request({ requestId: 'req_pair' })));
    await p.host.next();
    p.toPlugin.write(`${head}req_pair","status":"rejected","surfaceId":"","revision":0,"code":"INVALID_FIELD","message":"\\ud83d\\ude00"}\n`);
    expect(await paired).toEqual({ ok: true, value: expect.objectContaining({ status: 'rejected', message: '😀' }) });
    expect(p.host.seen).toBe(loneBodies.length + 1);
  });

  it('并发请求按 requestId 各自匹配，乱序与未知编号的回执不串单', async () => {
    const p = pipes();
    const channel = open(p);
    const first = settle(channel.send(request({ requestId: 'req_a', payload: { n: 1 } })));
    const second = settle(channel.send(request({ requestId: 'req_b', payload: { n: 2 } })));
    const state = { a: 'pending', b: 'pending' };
    void first.then((outcome) => {
      state.a = outcome.ok ? outcome.value.surfaceId : outcome.error.code;
    });
    void second.then((outcome) => {
      state.b = outcome.ok ? outcome.value.surfaceId : outcome.error.code;
    });
    expect(JSON.parse(await p.host.next()).requestId).toBe('req_a');
    expect(JSON.parse(await p.host.next())).toMatchObject({ requestId: 'req_b', payload: { n: 2 } });

    // 未知编号的回执不属于任何在途请求
    p.toPlugin.write(ackLine({ requestId: 'req_ghost', surfaceId: 'sur_ghost', revision: 9 }));
    await flush();
    expect(state).toEqual({ a: 'pending', b: 'pending' });

    // 乱序回执
    p.toPlugin.write(ackLine({ requestId: 'req_b', surfaceId: 'sur_b', revision: 2 }));
    expect(await second).toEqual({
      ok: true,
      value: expect.objectContaining({ requestId: 'req_b', surfaceId: 'sur_b', revision: 2 }),
    });
    p.toPlugin.write(ackLine({ requestId: 'req_a', surfaceId: 'sur_a', revision: 1 }));
    expect(await first).toEqual({
      ok: true,
      value: expect.objectContaining({ requestId: 'req_a', surfaceId: 'sur_a', revision: 1 }),
    });
    expect(state).toEqual({ a: 'sur_a', b: 'sur_b' });

    // 已完成请求的重复回执被丢弃
    p.toPlugin.write(ackLine({ requestId: 'req_b', surfaceId: 'sur_late', revision: 5 }));
    await flush();
    expect(state).toEqual({ a: 'sur_a', b: 'sur_b' });
  });

  it('别的代次的回执完成不了任何在途请求', async () => {
    const p = pipes();
    const channel = open(p);
    const first = settle(channel.send(request({ requestId: 'req_a' })));
    const second = settle(channel.send(request({ requestId: 'req_b' })));
    await p.host.next();
    await p.host.next();
    p.toPlugin.write(ackLine({ requestId: 'req_a', generation: STALE_GENERATION, surfaceId: 'sur_x', revision: 1 }));
    expect(await first).toMatchObject({ ok: false, error: { code: 'GENERATION_STALE' } });
    expect(await second).toMatchObject({ ok: false, error: { code: 'GENERATION_STALE' } });
  });

  it('回执的状态与字段按协议校验', async () => {
    const p = pipes();
    const channel = open(p);
    const badAcks: Record<string, unknown>[] = [
      { status: 'failed' },
      { version: 'iui/0.9' },
      { surfaceId: '' },
      { revision: -1 },
      { revision: 1.5 },
      { status: 'rejected', code: '' },
      { requestId: '' },
      { surfaceId: 7 },
      { message: 7 },
    ];
    for (const [index, patch] of badAcks.entries()) {
      const requestId = `req_${index}`;
      const pending = settle(channel.send(request({ requestId })));
      await p.host.next();
      p.toPlugin.write(rawAck({ requestId, ...patch }));
      expect(await pending, JSON.stringify(patch)).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
    }

    // 宿主拒绝是回执而不是本地失败：带回执状态、错误码与拒绝说明
    const rejected = settle(channel.send(request({ requestId: 'req_rejected' })));
    await p.host.next();
    p.toPlugin.write(ackLine({ requestId: 'req_rejected', status: 'rejected', code: 'DUPLICATE_CONFLICT', message: '同一调用号已受理过不同内容的请求' }));
    expect(await rejected).toMatchObject({
      ok: true,
      value: { status: 'rejected', code: 'DUPLICATE_CONFLICT', message: '同一调用号已受理过不同内容的请求' },
    });

    const pendingAck = settle(channel.send(request({ requestId: 'req_pending' })));
    await p.host.next();
    p.toPlugin.write(ackLine({ requestId: 'req_pending', status: 'pending' }));
    expect(await pendingAck).toMatchObject({ ok: true, value: { status: 'pending', surfaceId: '', revision: 0, code: '' } });
  });

  it('无法归属的坏帧让全部在途请求失败，之后通道继续可用', async () => {
    const p = pipes();
    const channel = open(p);
    const first = settle(channel.send(request({ requestId: 'req_a' })));
    const second = settle(channel.send(request({ requestId: 'req_b' })));
    await p.host.next();
    await p.host.next();
    p.toPlugin.write('not json\n');
    expect(await first).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
    expect(await second).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });

    const oversized = settle(channel.send(request({ requestId: 'req_c' })));
    await p.host.next();
    p.toPlugin.write(`{"version":"iui/1.0","generation":"${GENERATION}","requestId":"req_c","status":"ok","surfaceId":"${'x'.repeat(IUI_CHANNEL_FRAME_LIMIT_BYTES)}","revision":1,"code":""}\n`);
    expect(await oversized).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });

    // 坏帧之后的完整帧照常处理
    const after = settle(channel.send(request({ requestId: 'req_d' })));
    await p.host.next();
    p.toPlugin.write(ackLine({ requestId: 'req_d', surfaceId: 'sur_d', revision: 1 }));
    expect(await after).toMatchObject({ ok: true, value: { surfaceId: 'sur_d' } });
  });

  it('不是合法 UTF-8 的入站帧在字节入口被拒绝 MALFORMED_FRAME，之后通道继续可用', async () => {
    const p = pipes();
    const channel = open(p);
    const pending = settle(channel.send(request()));
    await p.host.next();
    // CESU-8 编码的孤立代理项：按字节看不是合法 UTF-8，读入器不得把它替换成 U+FFFD 再当合法回执
    p.toPlugin.write(
      Buffer.concat([
        Buffer.from(`{"version":"iui/1.0","generation":"${GENERATION}","requestId":"req_1","status":"ok","surfaceId":"sur_`, 'utf8'),
        Buffer.from([0xed, 0xa0, 0xbd]),
        Buffer.from('","revision":1,"code":""}\n', 'utf8'),
      ]),
    );
    expect(await pending).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
    await flush();
    expect(p.host.seen).toBe(1);

    // 坏字节之后的完整帧照常处理
    const after = settle(channel.send(request({ requestId: 'req_2' })));
    await p.host.next();
    p.toPlugin.write(ackLine({ requestId: 'req_2', surfaceId: 'sur_2', revision: 1 }));
    expect(await after).toMatchObject({ ok: true, value: { surfaceId: 'sur_2' } });
    expect(p.host.seen).toBe(2);
  });

  it('本地拒收的请求帧不写出', async () => {
    const p = pipes();
    const channel = open(p);
    // 别的代次的请求帧绝不上线
    expect(await settle(channel.send(request({ generation: STALE_GENERATION })))).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_STALE' },
    });
    expect(await settle(channel.send(request({ payload: [] as unknown as Record<string, unknown> })))).toMatchObject({
      ok: false,
      error: { code: 'MALFORMED_FRAME' },
    });
    expect(await settle(channel.send(request({ command: 'execute' as RequestFrame['command'] })))).toMatchObject({
      ok: false,
      error: { code: 'MALFORMED_FRAME' },
    });
    expect(await settle(channel.send(request({ sessionId: '' })))).toMatchObject({
      ok: false,
      error: { code: 'MALFORMED_FRAME' },
    });
    await flush();
    expect(p.host.seen).toBe(0);

    // 同一编号在途时不能再次发送，原请求不受影响
    const pending = settle(channel.send(request()));
    await p.host.next();
    expect(await settle(channel.send(request()))).toMatchObject({ ok: false, error: { code: 'MALFORMED_FRAME' } });
    p.toPlugin.write(ackLine({ requestId: 'req_1', surfaceId: 'sur_1', revision: 1 }));
    expect(await pending).toMatchObject({ ok: true });
    expect(p.host.seen).toBe(1);
  });

  it('超时后的迟到回执被丢弃，同号请求不能再次发送', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const p = pipes();
    const channel = open(p, 100);
    const first = settle(channel.send(request({ requestId: 'req_same' })));
    await p.host.next();
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });

    // 迟到回执到达时已没有在途请求
    p.toPlugin.write(ackLine({ requestId: 'req_same', surfaceId: 'sur_late', revision: 1 }));
    // 用过的编号不能再用，所以迟到回执永远对不上别的请求
    expect(await settle(channel.send(request({ requestId: 'req_same' })))).toMatchObject({
      ok: false,
      error: { code: 'MALFORMED_FRAME' },
    });
    const second = settle(channel.send(request({ requestId: 'req_fresh' })));
    await flush();
    await vi.advanceTimersByTimeAsync(99);
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    p.toPlugin.write(ackLine({ requestId: 'req_fresh', surfaceId: 'sur_fresh', revision: 1 }));
    expect(await second).toMatchObject({ ok: true, value: { surfaceId: 'sur_fresh' } });
    expect(p.host.seen).toBe(2);
  });
});

describe('关闭与断连收尾', () => {
  it('close 让在途请求以 CHANNEL_CLOSED 失败，之后不再写出并释放句柄', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const p = pipes();
    const channel = open(p);
    const pending = settle(channel.send(request()));
    await p.host.next();
    channel.close();
    channel.close();
    expect(await pending).toMatchObject({ ok: false, error: { code: 'CHANNEL_CLOSED' } });
    expect(await settle(channel.send(request({ requestId: 'req_2' })))).toMatchObject({
      ok: false,
      error: { code: 'CHANNEL_CLOSED' },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.host.seen).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(p.toPlugin.destroyed).toBe(true);
    expect(p.toHost.destroyed).toBe(true);
  });

  it('读端 EOF 使在途请求以 CHANNEL_CLOSED 失败', async () => {
    const p = pipes();
    const channel = open(p);
    const pending = settle(channel.send(request()));
    await p.host.next();
    p.toPlugin.end();
    expect(await pending).toMatchObject({ ok: false, error: { code: 'CHANNEL_CLOSED' } });
    expect(await settle(channel.send(request({ requestId: 'req_2' })))).toMatchObject({
      ok: false,
      error: { code: 'CHANNEL_CLOSED' },
    });
    expect(p.host.seen).toBe(1);
  });

  it('读端出错按 CHANNEL_UNAVAILABLE 收尾', async () => {
    const p = pipes();
    const channel = open(p);
    const pending = settle(channel.send(request()));
    await p.host.next();
    p.toPlugin.destroy(new Error('EIO'));
    expect(await pending).toMatchObject({ ok: false, error: { code: 'CHANNEL_UNAVAILABLE' } });
    expect(await settle(channel.send(request({ requestId: 'req_2' })))).toMatchObject({
      ok: false,
      error: { code: 'CHANNEL_CLOSED' },
    });
  });

  it('写端管道断裂使在途请求以 CHANNEL_CLOSED 失败', async () => {
    const p = pipes();
    const channel = open(p);
    const pending = settle(channel.send(request()));
    await p.host.next();
    p.toHost.destroy(new Error('EPIPE'));
    expect(await pending).toMatchObject({ ok: false, error: { code: 'CHANNEL_CLOSED' } });
    expect(await settle(channel.send(request({ requestId: 'req_2' })))).toMatchObject({
      ok: false,
      error: { code: 'CHANNEL_CLOSED' },
    });
  });
});
