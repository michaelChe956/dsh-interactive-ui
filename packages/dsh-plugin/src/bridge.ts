/**
 * Studio 受管进程通道客户端（P07-T1）。
 *
 * 通道是换行分隔的 UTF-8 JSON 帧流：宿主先经插件读端送出唯一一帧有界初始化帧 `{version, generation}` 绑定代次，
 * 插件经写端逐帧写出请求，回执按 requestId 归属到在途请求。本模块只实现受管本地通道客户端：
 * - 导入时不读任何描述符；握手只在显式调用 openStudioChannel 后开始，且不同步阻塞调用方；
 * - JSON 解析沿用 @iui/protocol 的严格解析（拒绝重复键与尾随内容），不另建解析器；
 * - 任何失败都不自动重发；代次不符的帧完成不了任何请求。
 *
 * 读写句柄由通道接管：握手失败或 close() 时销毁它们。
 */
import type { Readable, Writable } from 'node:stream';
import { TextDecoder } from 'node:util';
import { parseStrictJSON } from '@iui/protocol';
import type { IUIError, IUIErrorCode, Result } from '@iui/protocol';

export const IUI_CHANNEL_VERSION = 'iui/1.0';
/** 单帧上限：按 UTF-8 字节计、不含结尾换行，与宿主逐行读取的口径一致。 */
export const IUI_CHANNEL_FRAME_LIMIT_BYTES = 128 * 1024;
/** 默认等待回执的上限（毫秒）：只等宿主接收，不等人。 */
export const IUI_CHANNEL_MEET_TIMEOUT_MS = 10_000;

const CHANNEL_COMMANDS: readonly string[] = ['present', 'update', 'close', 'lookup'];
const ACK_STATUSES: readonly string[] = ['ok', 'pending', 'rejected'];

export type ChannelCommand = 'present' | 'update' | 'close' | 'lookup';
export type AckStatus = 'ok' | 'pending' | 'rejected';

/** 请求帧（插件 → 宿主），一行一帧；payload 必须是该次工具调用的完整参数对象。 */
export interface RequestFrame {
  version: typeof IUI_CHANNEL_VERSION;
  generation: string;
  requestId: string;
  sessionId: string;
  callId: string;
  command: ChannelCommand;
  payload: Record<string, unknown>;
}

/** 回执帧（宿主 → 插件）：成功给卡片 ID 与版本，拒绝给错误码，不回传表单。 */
export interface AckFrame {
  version: typeof IUI_CHANNEL_VERSION;
  generation: string;
  requestId: string;
  status: AckStatus;
  surfaceId: string;
  revision: number;
  code: string;
}

export interface StudioChannelOptions {
  read: Readable;
  write: Writable;
  generation: string;
  /** 等待回执的上限（毫秒），只等宿主接收；默认 IUI_CHANNEL_MEET_TIMEOUT_MS。 */
  meetTimeoutMs?: number;
}

/** 受管入口提供的握手材料：固定管道的读写句柄与初始化超时，别无其他。 */
export interface IUIBootstrap {
  read: Readable;
  write: Writable;
  initTimeoutMs: number;
}

function failure(code: IUIErrorCode, message: string): IUIError {
  return { code, message };
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** 发送前的本地校验：不合法的请求帧不出现在通道上。 */
function inspectRequest(frame: RequestFrame, generation: string): IUIError | undefined {
  if (frame.generation !== generation) return failure('GENERATION_STALE', '请求帧声明的代次与通道不符，未写出');
  if (!isText(frame.requestId) || !isText(frame.sessionId) || !isText(frame.callId)) {
    return failure('MALFORMED_FRAME', '请求帧缺少 requestId、sessionId 或 callId，未写出');
  }
  if (!CHANNEL_COMMANDS.includes(frame.command)) return failure('MALFORMED_FRAME', '请求帧的 command 不在协议内，未写出');
  if (!isPlainObject(frame.payload)) return failure('MALFORMED_FRAME', '请求帧的 payload 必须是完整参数对象，未写出');
  return undefined;
}

/** 初始化帧只认 `{version, generation}`，版本与代次都必须可用。 */
function parseInitFrame(line: string): Result<string> {
  const parsed = parseStrictJSON(line);
  if (!parsed.ok) return parsed;
  const raw = parsed.value;
  if (!isPlainObject(raw) || raw.version !== IUI_CHANNEL_VERSION || !isText(raw.generation) || Object.keys(raw).length !== 2) {
    return { ok: false, error: failure('MALFORMED_FRAME', '初始化帧不是 {version, generation} 或版本不符') };
  }
  return { ok: true, value: raw.generation };
}

/**
 * 归一化回执：只保留协议的七个字段，按状态校验必填项。
 * requestId 与 generation 由调用方先行确认；其余字段在这里校验类型。
 */
function normalizeAck(raw: {
  requestId: string;
  generation: string;
  status: unknown;
  surfaceId: unknown;
  revision: unknown;
  code: unknown;
}): Result<AckFrame> {
  const { requestId, generation, status, surfaceId, revision, code } = raw;
  const malformed = (message: string): Result<AckFrame> => ({ ok: false, error: failure('MALFORMED_FRAME', message) });
  if (typeof status !== 'string' || !ACK_STATUSES.includes(status)) return malformed('回执状态不在协议内');
  if (surfaceId !== undefined && typeof surfaceId !== 'string') return malformed('回执的 surfaceId 不是字符串');
  if (code !== undefined && typeof code !== 'string') return malformed('回执的 code 不是字符串');
  if (revision !== undefined && !(typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0)) {
    return malformed('回执的 revision 不是非负安全整数');
  }
  const ack: AckFrame = {
    version: IUI_CHANNEL_VERSION,
    generation,
    requestId,
    status: status as AckStatus,
    surfaceId: surfaceId ?? '',
    revision: revision ?? 0,
    code: code ?? '',
  };
  if (status === 'ok' && ack.surfaceId === '') return malformed('成功回执缺少卡片 ID');
  if (status === 'rejected' && ack.code === '') return malformed('拒绝回执缺少错误码');
  return { ok: true, value: ack };
}

interface FrameSink {
  /** 完整的一行，不含换行符，已确认是合法 UTF-8。 */
  onLine(line: string): void;
  /** 超限或坏编码的帧：无法归属，拒收后读入器继续工作。 */
  onBadFrame(error: IUIError): void;
  /** 读侧终止（EOF、出错），之后不再有帧。 */
  onEnd(error: IUIError): void;
}

/**
 * 读侧的有界逐行读入器。握手与通道共用同一个读入器，中途不摘监听，帧不会丢也不会错位。
 */
class FrameReader {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private sink: FrameSink | undefined;
  /** 暂无使用者期间到达的完整帧，交给下一位使用者。 */
  private readonly queued: string[] = [];
  private segments: Buffer[] = [];
  private buffered = 0;
  private oversized = false;
  private stopped = false;
  private terminal: IUIError | undefined;

  private constructor(private readonly source: Readable) {}

  static start(source: Readable): FrameReader {
    const reader = new FrameReader(source);
    if (source.readableEnded || source.destroyed) {
      reader.finish(failure('CHANNEL_CLOSED', '读侧管道已关闭'));
      return reader;
    }
    source.on('data', reader.onData);
    source.on('end', reader.onEnd);
    source.on('close', reader.onEnd);
    source.on('error', reader.onError);
    return reader;
  }

  /** 切换使用者；传 undefined 表示暂时无人接收，后续帧先排队。 */
  adopt(sink: FrameSink | undefined): void {
    this.sink = sink;
    if (this.stopped) {
      sink?.onEnd(this.terminal ?? failure('CHANNEL_CLOSED', '读侧管道已关闭'));
      return;
    }
    for (const line of this.queued.splice(0)) sink?.onLine(line);
  }

  /** 停止读取并摘掉监听，之后不再向使用者报告任何事件。 */
  stop(): void {
    this.stopped = true;
    this.sink = undefined;
    this.queued.length = 0;
    this.detach();
  }

  private readonly onData = (chunk: Buffer | string): void => {
    const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    let offset = 0;
    while (offset < data.length) {
      const newline = data.indexOf(0x0a, offset);
      if (newline === -1) {
        this.collect(data.subarray(offset));
        break;
      }
      this.collect(data.subarray(offset, newline));
      this.deliver();
      offset = newline + 1;
    }
  };

  private readonly onEnd = (): void => this.finish(failure('CHANNEL_CLOSED', '读侧管道已关闭'));

  private readonly onError = (error: { code?: unknown }): void => {
    const detail = typeof error.code === 'string' ? `（${error.code}）` : '';
    this.finish(failure('CHANNEL_UNAVAILABLE', `读侧管道不可用${detail}`));
  };

  private collect(segment: Buffer): void {
    if (this.oversized) return;
    this.buffered += segment.length;
    if (this.buffered > IUI_CHANNEL_FRAME_LIMIT_BYTES) {
      // 超限帧立刻拒收并丢弃到下一个换行符，缓存不超过单帧上限
      this.oversized = true;
      this.segments = [];
      this.sink?.onBadFrame(failure('LIMIT_EXCEEDED', '入站帧超过 128 KiB 上限'));
      return;
    }
    this.segments.push(segment);
  }

  private deliver(): void {
    if (this.oversized) {
      this.oversized = false;
      this.buffered = 0;
      return;
    }
    const bytes = Buffer.concat(this.segments, this.buffered);
    this.segments = [];
    this.buffered = 0;
    let line: string;
    try {
      line = this.decoder.decode(bytes);
    } catch {
      this.sink?.onBadFrame(failure('MALFORMED_FRAME', '入站帧不是合法 UTF-8'));
      return;
    }
    const sink = this.sink;
    if (sink) sink.onLine(line);
    else this.queued.push(line);
  }

  private finish(error: IUIError): void {
    if (this.stopped) return;
    this.stopped = true;
    this.terminal = error;
    this.segments = [];
    this.buffered = 0;
    this.detach();
    this.sink?.onEnd(error);
  }

  private detach(): void {
    this.source.off('data', this.onData);
    this.source.off('end', this.onEnd);
    this.source.off('close', this.onEnd);
    this.source.off('error', this.onError);
  }
}

interface PendingRequest {
  /** signal 中止即结束等待，中止原因就是失败原因。 */
  controller: AbortController;
  timer: NodeJS.Timeout | undefined;
  settle(ack: AckFrame): void;
}

/**
 * 一条通道的全部状态：读入器、写端、代次与按 requestId 建立的等待表。
 */
class ChannelSession implements FrameSink {
  private readonly pending = new Map<string, PendingRequest>();
  /** 本通道用过的 requestId：同一编号只对应一次请求，迟到回执永远对不上别的请求。 */
  private readonly used = new Set<string>();
  private closed = false;

  constructor(
    private readonly reader: FrameReader,
    private readonly read: Readable,
    private readonly write: Writable,
    readonly generation: string,
    private readonly meetTimeoutMs: number,
  ) {}

  start(): void {
    this.write.on('error', this.onWriteBroken);
    this.write.on('close', this.onWriteBroken);
    if (this.write.destroyed) this.onWriteBroken();
    this.reader.adopt(this);
  }

  send(frame: RequestFrame): Promise<AckFrame> {
    if (this.closed) return Promise.reject(failure('CHANNEL_CLOSED', '通道已关闭'));
    const problem = inspectRequest(frame, this.generation);
    if (problem) return Promise.reject(problem);
    if (this.used.has(frame.requestId)) return Promise.reject(failure('MALFORMED_FRAME', 'requestId 在本通道已用过，未写出'));
    let line: string;
    try {
      // JSON 字符串里的换行一律转义，序列化结果必然是单行
      line = JSON.stringify(frame);
    } catch {
      return Promise.reject(failure('MALFORMED_FRAME', '请求帧无法序列化为 JSON，未写出'));
    }
    const bytes = Buffer.from(`${line}\n`, 'utf8');
    if (bytes.length - 1 > IUI_CHANNEL_FRAME_LIMIT_BYTES) {
      return Promise.reject(failure('LIMIT_EXCEEDED', '请求帧超过 128 KiB 上限，未写出'));
    }

    const { promise, resolve, reject } = Promise.withResolvers<AckFrame>();
    const controller = new AbortController();
    const entry: PendingRequest = { controller, timer: undefined, settle: resolve };
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason as IUIError), { once: true });
    // 超时用 AbortSignal 计时：到点即结束等待，不重发
    entry.timer = setTimeout(() => controller.abort(failure('TIMEOUT', '等待回执超时')), this.meetTimeoutMs);
    entry.timer.unref();
    this.used.add(frame.requestId);
    this.pending.set(frame.requestId, entry);
    this.write.write(bytes);
    return promise;
  }

  close(): void {
    this.shutdown(failure('CHANNEL_CLOSED', '通道已关闭'));
  }

  onLine(line: string): void {
    const parsed = parseStrictJSON(line);
    if (parsed.ok) this.route(parsed.value);
    else this.failAll(parsed.error);
  }

  onBadFrame(error: IUIError): void {
    this.failAll(error);
  }

  onEnd(error: IUIError): void {
    this.shutdown(error);
  }

  private readonly onWriteBroken = (): void => this.shutdown(failure('CHANNEL_CLOSED', '写侧管道已断'));

  private route(raw: unknown): void {
    if (!isPlainObject(raw) || raw.version !== IUI_CHANNEL_VERSION || typeof raw.generation !== 'string') {
      this.failAll(failure('MALFORMED_FRAME', '回执不是合法帧，无法归属'));
      return;
    }
    if (raw.generation !== this.generation) {
      // 管道上出现了别的代次的流量：当前代次已被撤销，完成不了任何请求
      this.shutdown(failure('GENERATION_STALE', '回执代次与通道不符'));
      return;
    }
    if (!isText(raw.requestId)) {
      // 没有可信的 requestId，就没有任何在途请求能拿到可信回执
      this.failAll(failure('MALFORMED_FRAME', '回执缺少 requestId，无法归属'));
      return;
    }
    const ack = normalizeAck({
      requestId: raw.requestId,
      generation: raw.generation,
      status: raw.status,
      surfaceId: raw.surfaceId,
      revision: raw.revision,
      code: raw.code,
    });
    // 不属于任何在途请求的回执（迟到或重复）在这里自然落空
    if (ack.ok) this.complete(raw.requestId, ack.value);
    else this.fail(raw.requestId, ack.error);
  }

  private complete(requestId: string, ack: AckFrame): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.settle(ack);
  }

  private fail(requestId: string, error: IUIError): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.controller.abort(error);
  }

  private failAll(error: IUIError): void {
    for (const requestId of this.pending.keys()) this.fail(requestId, error);
  }

  private shutdown(error: IUIError): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(error);
    this.reader.stop();
    this.write.off('error', this.onWriteBroken);
    this.write.off('close', this.onWriteBroken);
    this.read.destroy();
    this.write.destroy();
  }
}

/** openStudioChannel 在同一读侧上先行启动的读入器，构造通道时直接接管而不再挂第二个监听。 */
const ADOPTED_READER = Symbol('adoptedReader');

export class StudioChannel {
  readonly #session: ChannelSession;

  constructor(options: StudioChannelOptions) {
    const internal = options as StudioChannelOptions & { [ADOPTED_READER]?: FrameReader };
    const reader = internal[ADOPTED_READER] ?? FrameReader.start(options.read);
    this.#session = new ChannelSession(
      reader,
      options.read,
      options.write,
      options.generation,
      options.meetTimeoutMs ?? IUI_CHANNEL_MEET_TIMEOUT_MS,
    );
    this.#session.start();
  }

  /** 握手绑定的当前代次；请求帧必须声明同一代次。 */
  get generation(): string {
    return this.#session.generation;
  }

  /**
   * 唯一的发送入口，内部不重发。
   *
   * 收到合法回执即以该回执完成（含宿主拒绝的 `rejected`）；本地失败以 IUIError 拒绝：
   * LIMIT_EXCEEDED、MALFORMED_FRAME、GENERATION_STALE、TIMEOUT、CHANNEL_CLOSED、CHANNEL_UNAVAILABLE。
   * requestId 在同一通道内只能使用一次。
   */
  send(frame: RequestFrame): Promise<AckFrame> {
    return this.#session.send(frame);
  }

  /** 关闭通道：在途请求以 CHANNEL_CLOSED 失败，停止读写并销毁句柄；可重复调用。 */
  close(): void {
    this.#session.close();
  }
}

/**
 * 读取宿主送出的唯一一帧初始化帧并绑定代次，成功后进入 StudioChannel。
 *
 * 只在被调用时开始握手，且不会同步阻塞：首帧晚于调用返回也能完成。
 * 失败一律拒绝并释放句柄：帧坏或版本不符 MALFORMED_FRAME、超限 LIMIT_EXCEEDED、
 * 读端在首帧前结束 CHANNEL_CLOSED、读端出错 CHANNEL_UNAVAILABLE、超时 TIMEOUT。
 */
export function openStudioChannel(bootstrap: IUIBootstrap): Promise<StudioChannel> {
  const { read, write, initTimeoutMs } = bootstrap;
  const reader = FrameReader.start(read);
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const fail = (error: IUIError): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reader.stop();
    read.destroy();
    write.destroy();
    reject(error);
  };
  timer = setTimeout(() => fail(failure('TIMEOUT', '等待初始化帧超时')), initTimeoutMs);
  timer.unref();
  reader.adopt({
    onLine: (line) => {
      const init = parseInitFrame(line);
      if (!init.ok) {
        fail(init.error);
        return;
      }
      settled = true;
      clearTimeout(timer);
      // 初始化帧之后到达的帧留给通道
      reader.adopt(undefined);
      resolve(init.value);
    },
    onBadFrame: fail,
    onEnd: fail,
  });
  return promise.then((generation) => {
    const options: StudioChannelOptions & { [ADOPTED_READER]: FrameReader } = {
      read,
      write,
      generation,
      [ADOPTED_READER]: reader,
    };
    return new StudioChannel(options);
  });
}
