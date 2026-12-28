/**
 * 客户端的纯逻辑：会话正文节点的定义、卡片 meta 的识别、经 HTTP 的宿主端口与同源事件流的解析。
 *
 * 不含 React 与 DOM，可以在 node 里单测。正文节点只凭持久事件里的宿主 meta 与当前会话向 Host 取数，
 * 不信任 Markdown、回执里的可变字符串或模型给的授权信息。
 */
import type {
  Confirmation,
  DispatchIntent,
  HostEvent,
  HostPort,
  IUIError,
  Mutation,
  Receipt,
} from '@iui/protocol';
import type {
  ConversationLocation,
  ConversationNodeContext,
  ConversationNodeDefinition,
  ConversationMatch,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client';
import { IUI_META_MARK } from '../tools.js';
import { API_PREFIX } from '../host/constants.js';
import type { SurfaceEnvelope } from '../host/service.js';

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    'iui-surface': SurfaceNodeData;
  }
}

/** 正文节点在 Chat 里的种类；同名的 key 也是 keyed slot 的键。 */
export const NODE_KIND = 'iui-surface';

/** Chat 节点载荷：只放定位与版本，不放卡片数据。 */
export interface SurfaceNodeData {
  surfaceId: string;
  /** 创建这次卡片的工具调用号；节点凭它与当前会话向 Host 取数。 */
  anchorCallId: string;
  /** 最近一次得知的卡片版本。 */
  revision: number;
  /** 创建结果在会话日志里的序号，用作节点的锚点。 */
  callSeq: number;
  /** 每次收到更新结果加一：组件据此回源，而不是把事件当成权威状态。 */
  refresh: number;
}

interface SurfaceState {
  readonly surfaceId: string;
  readonly anchorCallId: string;
  readonly revision: number;
  readonly callSeq: number;
  readonly location: ConversationLocation;
  /** 名称证据与 meta 一致才发布；对不上时保留 Context 但不出节点。 */
  readonly promoted: boolean;
  readonly refresh: number;
}

interface SurfaceMeta {
  readonly kind: 'present' | 'update' | 'close';
  readonly surfaceId: string;
  readonly revision: number;
  readonly anchorCallId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dataOf(event: SessionEventLike): unknown {
  return (event as { readonly data?: unknown }).data;
}

/** 工具结果里由宿主写入的 meta；形状不对或不是本插件的标记时返回 null。 */
export function surfaceMetaOf(event: SessionEventLike): SurfaceMeta | null {
  if (event.type !== 'tool/result') return null;
  const data = dataOf(event);
  if (!isRecord(data)) return null;
  const meta = data.meta;
  if (!isRecord(meta) || meta.iui !== IUI_META_MARK) return null;
  const { kind, surfaceId, revision, anchorCallId } = meta;
  if (
    (kind !== 'present' && kind !== 'update' && kind !== 'close') ||
    typeof surfaceId !== 'string' ||
    surfaceId.length === 0 ||
    !Number.isSafeInteger(revision) ||
    typeof anchorCallId !== 'string' ||
    anchorCallId.length === 0
  ) {
    return null;
  }
  return { kind, surfaceId, revision: revision as number, anchorCallId };
}

/** 工具结果是否是失败结果；失败结果不提升也不刷新卡片。 */
function toolResultFailed(event: SessionEventLike): boolean {
  const data = dataOf(event);
  return isRecord(data) && isRecord(data.message) && data.message.isError === true;
}

/** 工具调用号的名称账本：只保留最近的一批，超限后丢最早的。 */
interface ToolNameLedger {
  remember(callId: string, name: string): void;
  nameOf(callId: string): string | undefined;
}

const TOOL_NAME_LIMIT = 4096;

function createToolNameLedger(): ToolNameLedger {
  const names = new Map<string, string>();
  return {
    remember(callId, name) {
      names.delete(callId);
      names.set(callId, name);
      if (names.size > TOOL_NAME_LIMIT) {
        const oldest = names.keys().next().value;
        if (oldest !== undefined) names.delete(oldest);
      }
    },
    nameOf: (callId) => names.get(callId),
  };
}

/**
 * 一条匹配归约到节点状态：成功的 ui_present 结果在名称证据一致时发布；
 * 更新与关闭的结果只推进已发布卡片的版本；没有可用 meta 时原样保留。
 */
function reduceState(
  context: ConversationNodeContext<SurfaceState>,
  match: ConversationMatch,
  ledger: ToolNameLedger,
): SurfaceState {
  const previous = context.state;
  const meta = surfaceMetaOf(match.event);
  if (meta?.kind === 'present') {
    // 同一创建调用的结果重复到达（重放）不改变已发布的状态
    if (previous?.promoted === true) return previous;
    // 名称证据：这次调用在已见窗口里记的名字不是 ui_present 就不发布；不在窗口里时只凭宿主 meta
    const callName = ledger.nameOf(context.id);
    return {
      surfaceId: meta.surfaceId,
      anchorCallId: context.id,
      revision: meta.revision,
      callSeq: match.event.seq,
      location: locationOf(context),
      promoted: callName === undefined || callName === 'ui_present',
      refresh: 0,
    };
  }
  if (meta === null || previous === undefined) {
    return (
      previous ?? {
        surfaceId: '',
        anchorCallId: context.id,
        revision: 0,
        callSeq: match.event.seq,
        location: locationOf(context),
        promoted: false,
        refresh: 0,
      }
    );
  }
  return { ...previous, revision: meta.revision, refresh: previous.refresh + 1 };
}

function locationOf(context: ConversationNodeContext<SurfaceState>): ConversationLocation {
  return context.start?.location ?? context.matches[0]?.location ?? { kind: 'unresolved' };
}

/**
 * 会话正文节点：成功的 ui_present 结果是唯一的开始信号；ui_update、ui_close 的成功结果只刷新原卡；
 * 失败的结果不提升也不刷新。同一创建调用只对应一个 Context，历史前插与窗口重建都按稳定键去重。
 * 工具调用本身不进 Context，只把名字记进自带的有界账本，作为之后创建结果的名称证据。
 */
export function createSurfaceDefinition(): ConversationNodeDefinition<SurfaceState> {
  const ledger = createToolNameLedger();
  const reduce = (context: ConversationNodeContext<SurfaceState>, match: ConversationMatch): SurfaceState =>
    reduceState(context, match, ledger);
  return {
    kind: NODE_KIND,
    target: 'chat',
    match(event): { id: string; role: 'start' | 'update' } | null {
      if (event.type === 'tool/call') {
        const data = dataOf(event);
        if (isRecord(data) && typeof data.callId === 'string' && typeof data.name === 'string') {
          ledger.remember(data.callId, data.name);
        }
        return null;
      }
      const meta = surfaceMetaOf(event);
      if (meta === null || toolResultFailed(event)) return null;
      return { id: meta.anchorCallId, role: meta.kind === 'present' ? 'start' : 'update' };
    },
    start: reduce,
    update: reduce,
    buildViewNode(context): ChatConversationViewNode | null {
      const state = context.state;
      if (state === undefined || !state.promoted || state.surfaceId.length === 0) return null;
      return {
        key: context.key,
        kind: NODE_KIND,
        id: context.id,
        target: 'chat',
        anchorSeq: state.callSeq,
        location: state.location,
        visibility: 'visible',
        // 留在整轮折叠之外：工具过程收起后卡片仍然可见
        groupTree: 'turn',
        data: {
          surfaceId: state.surfaceId,
          anchorCallId: state.anchorCallId,
          revision: state.revision,
          callSeq: state.callSeq,
          refresh: state.refresh,
        } satisfies SurfaceNodeData,
      };
    },
  };
}

/** 默认的会话正文节点：自带一个有界的名称账本。 */
export const surfaceDefinition: ConversationNodeDefinition<SurfaceState> = createSurfaceDefinition();

//#region 经 HTTP 的宿主端口

/** 宿主不可达或应答不合形状时抛出的错误；带协议逻辑码。 */
export class PortError extends Error {
  readonly code: IUIError['code'];
  readonly path: string | undefined;
  readonly detail: string | undefined;
  constructor(error: IUIError) {
    super(error.message);
    this.name = 'PortError';
    this.code = error.code;
    this.path = error.path;
    this.detail = error.detail;
  }
}

export interface HttpPortOptions {
  sessionId: string;
  /** 相对于宿主挂载点的前缀，默认取宿主的接口前缀。 */
  prefix?: string;
  /** 请求超时（毫秒），默认 15000。 */
  timeoutMs?: number;
  /** 可替换的 fetch；默认用宿主的全局 fetch。 */
  fetch?: typeof fetch;
}

/** 一个卡片专用的宿主端口：所有请求都带当前会话，写请求带同源凭据与防伪头。 */
export interface HttpHostPort extends HostPort {
  /** 读取卡片信封：公开快照、不可变初值与宿主能力；可带创建调用号做归属校验。 */
  envelope(surfaceId: string, createCallId?: string): Promise<SurfaceEnvelope>;
}

interface Transport {
  readonly fetch: typeof fetch;
  readonly prefix: string;
  readonly timeoutMs: number;
}

/** 应答体里是宿主给的协议逻辑码；宿主同源可信，形状不对时按宿主不可用处理。 */
function errorFromBody(status: number, body: unknown): PortError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  const code = error && typeof error.code === 'string' && error.code.length > 0 ? error.code : 'HOST_UNAVAILABLE';
  return new PortError({
    code: code as IUIError['code'],
    message: error && typeof error.message === 'string' ? error.message : `宿主返回了 ${String(status)}`,
    ...(error && typeof error.path === 'string' ? { path: error.path } : {}),
    ...(error && typeof error.detail === 'string' ? { detail: error.detail } : {}),
  });
}

function portUnavailable(cause: unknown): PortError {
  const aborted = typeof cause === 'object' && cause !== null && 'name' in cause && (cause as { name?: unknown }).name === 'TimeoutError';
  return aborted
    ? new PortError({ code: 'TIMEOUT', message: '请求超时，结果不明' })
    : new PortError({ code: 'HOST_UNAVAILABLE', message: '宿主不可达，结果不明' });
}

async function callJson(transport: Transport, method: 'GET' | 'PATCH' | 'POST', path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await transport.fetch(`${transport.prefix}${path}`, {
      method,
      headers: { 'x-iui': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(transport.timeoutMs),
      credentials: 'same-origin',
    });
  } catch (cause) {
    throw portUnavailable(cause);
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok) throw errorFromBody(response.status, parsed);
  return parsed;
}

function envelopeOf(value: unknown): SurfaceEnvelope {
  if (!isRecord(value) || !isRecord(value.snapshot) || !isRecord(value.initialData)) {
    throw new PortError({ code: 'HOST_UNAVAILABLE', message: '宿主返回的信封不合形状' });
  }
  return value as unknown as SurfaceEnvelope;
}

/** 事件流池：同一路径的订阅者共用一条同源事件流。 */
interface EventStreamPool {
  /** 订阅一条事件流；同一路径的订阅共用一条连接。返回的解除函数可重复调用。 */
  subscribe(url: string, listener: (event: HostEvent) => void): () => void;
  /** 关掉池里的全部连接。 */
  dispose(): void;
}

/** 池里的一条连接；断开后靠身份核对认出它已经过期。 */
interface PoolConnection {
  readonly controller: AbortController;
}

/** 一次订阅：独立记录，解除只作废自己那一条。 */
interface PoolSubscription {
  readonly listener: (event: HostEvent) => void;
  /** 作废后不再收事件。 */
  alive: boolean;
}

/** 池项：同一路径的全部订阅与它们共用的连接。 */
interface PoolEntry {
  readonly url: string;
  /** 订阅记录；作废的记录事后压缩掉。 */
  readonly subscriptions: PoolSubscription[];
  /** 还活着的订阅数；归零时摘掉池项。 */
  alive: number;
  /** 正在派发：派发中解除的订阅只作废，事后压缩。 */
  dispatching: boolean;
  /** 有作废的记录待压缩。 */
  dirty: boolean;
  /** 当前连接；断开后为空，等下一个订阅者重新开流。 */
  connection: PoolConnection | null;
}

/**
 * 建一个事件流池：同一路径只开一条流，订阅者各自解绑。
 * 流断开只清理这一条连接，不自动重连；下一个订阅者会另开一条流，已挂载的订阅者照常收事件。
 */
function createEventStreamPool(resolveFetch: () => typeof fetch): EventStreamPool {
  const entries = new Map<string, PoolEntry>();
  let disposed = false;

  /** 压缩掉作废的订阅记录：原地整理，不再分配。 */
  const compact = (entry: PoolEntry): void => {
    const subscriptions = entry.subscriptions;
    let kept = 0;
    for (let index = 0; index < subscriptions.length; index += 1) {
      const subscription = subscriptions[index];
      if (subscription === undefined || !subscription.alive) continue;
      subscriptions[kept] = subscription;
      kept += 1;
    }
    subscriptions.length = kept;
    entry.dirty = false;
  };

  const open = (entry: PoolEntry): void => {
    const controller = new AbortController();
    const connection: PoolConnection = { controller };
    entry.connection = connection;
    void subscribeEvents(
      resolveFetch,
      entry.url,
      controller.signal,
      (event) => {
        // 只有当前连接派发：旧连接迟到的帧不干扰刚开的新流
        if (entry.connection !== connection) return;
        const subscriptions = entry.subscriptions;
        // 入帧时固定长度：这一帧里新增的订阅从下一帧开始收
        const limit = subscriptions.length;
        entry.dispatching = true;
        for (let index = 0; index < limit; index += 1) {
          const subscription = subscriptions[index];
          // 逐个复核：前面回调里解除的订阅不再收这一帧
          if (subscription === undefined || !subscription.alive) continue;
          try {
            subscription.listener(event);
          } catch {
            // 单个订阅者出错：不影响其他订阅者，也不中断这条流
          }
        }
        entry.dispatching = false;
        if (entry.dirty) compact(entry);
      },
      () => {
        // 流结束或出错：只收尾这一条连接，不自动重连
        if (entry.connection !== connection) return;
        entry.connection = null;
        controller.abort();
      },
    );
  };

  return {
    subscribe(url, listener) {
      if (disposed) return () => undefined;
      let entry = entries.get(url);
      if (entry === undefined) {
        entry = { url, subscriptions: [], alive: 0, dispatching: false, dirty: false, connection: null };
        entries.set(url, entry);
      }
      // 每次订阅一条独立记录：同一个回调订阅多次也互不相干
      const subscription: PoolSubscription = { listener, alive: true };
      entry.subscriptions.push(subscription);
      entry.alive += 1;
      if (entry.connection === null) open(entry);
      let released = false;
      return () => {
        // 解除幂等：重复调用不重复中止，也不影响其他订阅
        if (released) return;
        released = true;
        if (!subscription.alive) return;
        subscription.alive = false;
        entry.alive -= 1;
        entry.dirty = true;
        if (entry.alive > 0) {
          // 还有别的订阅：派发中只作废，事后压缩
          if (!entry.dispatching) compact(entry);
          return;
        }
        // 最后一位订阅者离开：先摘池项再中止连接，不留残留。
        // 顺序要紧：中止回调里若同步重订阅，池项已摘走，重订阅会另开一条流，不会丢流。
        const connection = entry.connection;
        entry.connection = null;
        entries.delete(url);
        connection?.controller.abort();
      };
    },
    dispose() {
      disposed = true;
      for (const entry of entries.values()) {
        for (const subscription of entry.subscriptions) subscription.alive = false;
        entry.subscriptions.length = 0;
        entry.alive = 0;
        entry.connection?.controller.abort();
        entry.connection = null;
      }
      entries.clear();
    },
  };
}

/** 建一个宿主端口：读写各走自己的路径，事件流走池里这条路径的连接。 */
function createPort(transport: Transport, eventsUrl: string, pool: EventStreamPool): HttpHostPort {
  const locate = (surfaceId: string, suffix = ''): string => `/${encodeURIComponent(surfaceId)}${suffix}`;
  return {
    async envelope(surfaceId, createCallId) {
      const query = createCallId === undefined ? '' : `?call=${encodeURIComponent(createCallId)}`;
      return envelopeOf(await callJson(transport, 'GET', locate(surfaceId, query)));
    },
    async load(surfaceId) {
      return envelopeOf(await callJson(transport, 'GET', locate(surfaceId))).snapshot;
    },
    async save(surfaceId, mutation: Mutation) {
      return envelopeOf(await callJson(transport, 'PATCH', locate(surfaceId), mutation)).snapshot;
    },
    async dispatch(surfaceId, intent: DispatchIntent): Promise<Confirmation | Receipt> {
      const body = {
        actionId: intent.actionId,
        baseRevision: intent.baseRevision,
        input: intent.input ?? {},
        ...(intent.phase === 'execute' ? { operationId: intent.operationId ?? '' } : {}),
        ...(intent.confirmationRef === undefined ? {} : { confirmationRef: intent.confirmationRef }),
        ...(intent.acknowledgedWarningIds === undefined ? {} : { acknowledgedWarningIds: intent.acknowledgedWarningIds }),
      };
      const value = await callJson(transport, 'POST', locate(surfaceId, intent.phase === 'prepare' ? '/prepare' : '/actions'), body);
      return value as Confirmation | Receipt;
    },
    async getOperation(surfaceId, operationId) {
      return (await callJson(transport, 'GET', locate(surfaceId, `/operations/${encodeURIComponent(operationId)}`))) as Receipt;
    },
    subscribe(listener): () => void {
      return pool.subscribe(eventsUrl, listener);
    },
    async pickFile(): Promise<never> {
      throw new PortError({ code: 'ACTION_UNAVAILABLE', message: '当前宿主不提供附件选择' });
    },
    async openFile(): Promise<never> {
      throw new PortError({ code: 'ACTION_UNAVAILABLE', message: '当前宿主不提供附件打开' });
    },
  };
}

/** 创建经 HTTP 的宿主端口；路径与宿主 `mountWeb` 的路由一一对应。 */
export function createHttpHostPort(options: HttpPortOptions): HttpHostPort {
  const transport: Transport = {
    // 浏览器原生 fetch 需要全局对象作为 receiver；裸保存后由 transport.fetch 调用会拒绝请求。
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    prefix: `${options.prefix ?? API_PREFIX}/sessions/${encodeURIComponent(options.sessionId)}/surfaces`,
    timeoutMs: options.timeoutMs ?? 15_000,
  };
  const eventsUrl = `${options.prefix ?? API_PREFIX}/sessions/${encodeURIComponent(options.sessionId)}/events`;
  return createPort(transport, eventsUrl, createEventStreamPool(() => transport.fetch));
}

/** 宿主端口工厂的选项。 */
export interface HostPortFactoryOptions {
  /** 相对于宿主挂载点的前缀，默认取宿主的接口前缀。 */
  prefix?: string;
  /** 可替换的 fetch；默认用宿主的全局 fetch。 */
  fetch?: typeof fetch;
}

/**
 * 一个插件实例内的宿主端口工厂：同一会话的卡片共用一条同源事件流，
 * 不同会话各开各的流；不同实例即使会话与地址相同也不共流。工厂释放后全部关掉。
 */
export interface HostPortFactory {
  /** 当前会话的宿主端口；同一会话的多个端口共用一条事件流。 */
  port(sessionId: string): HttpHostPort;
  /** 关掉本实例的全部事件流。 */
  dispose(): void;
}

/**
 * 创建宿主端口工厂：一个实例一个池，池里按完整的 `/events` 路径隔开会话。
 * 浏览器对同一主机的长连接有上限，卡片多时每张卡各开一条流会占满；同会话共用一条即可。
 */
export function createHostPortFactory(options: HostPortFactoryOptions = {}): HostPortFactory {
  const prefix = options.prefix ?? API_PREFIX;
  // fetch 在真正开流时才取：工厂可以先在没有 fetch 的环境里建起来
  const pool = createEventStreamPool(() => options.fetch ?? globalThis.fetch.bind(globalThis));
  return {
    port(sessionId) {
      const transport: Transport = {
        fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
        prefix: `${prefix}/sessions/${encodeURIComponent(sessionId)}/surfaces`,
        timeoutMs: 15_000,
      };
      const eventsUrl = `${prefix}/sessions/${encodeURIComponent(sessionId)}/events`;
      return createPort(transport, eventsUrl, pool);
    },
    dispose() {
      pool.dispose();
    },
  };
}

/** 解析一段事件流文本里的完整帧；返回帧里的数据与剩余的半帧。 */
export function parseEventFrames(text: string): { events: HostEvent[]; rest: string } {
  const events: HostEvent[] = [];
  let rest = text;
  for (;;) {
    const end = rest.indexOf('\n\n');
    if (end === -1) break;
    const frame = rest.slice(0, end);
    rest = rest.slice(end + 2);
    const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data.length === 0) continue;
    try {
      const event = JSON.parse(data) as unknown;
      if (isRecord(event) && typeof event.type === 'string' && typeof event.surfaceId === 'string' && Number.isSafeInteger(event.revision)) {
        events.push(event as unknown as HostEvent);
      }
    } catch {
      // 坏帧丢弃：事件只是通知，权威状态靠回源
    }
  }
  return { events, rest };
}

/** 读取同源事件流并把帧交给监听器；连接出错不重试，客户端靠窗口重新聚焦时回源。 */
async function subscribeEvents(
  resolveFetch: () => typeof fetch,
  url: string,
  signal: AbortSignal,
  listener: (event: HostEvent) => void,
  onClose: () => void,
): Promise<void> {
  try {
    const response = await resolveFetch()(url, { signal, credentials: 'same-origin', headers: { accept: 'text/event-stream' } });
    if (!response.ok || response.body === null) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffered += decoder.decode(value, { stream: true });
      const parsed = parseEventFrames(buffered);
      buffered = parsed.rest;
      for (const event of parsed.events) listener(event);
    }
  } catch {
    // 中止或断流：不重试
  } finally {
    onClose();
  }
}
