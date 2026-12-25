/**
 * Web 准入与路由（P04）：把已认证的浏览器请求接到卡片领域服务上。
 *
 * 宿主的 /api 前缀由 client-connection 持有：它先做来源校验与登录认证（没有有效 cookie 的请求在到达这里之前
 * 已被 401/403 拒绝），再把请求交给 connection/request。本模块只认相对于宿主挂载点的
 * `/api/interactive-ui/v1/` 路径与固定方法，其余请求原样交给下游。
 *
 * 准入在宿主认证之上再加几道：
 * - 卡片按路径里的会话定位；别的会话、未发布、调用号不符的卡片一律按不存在处理，不泄露它是否存在；
 * - 写请求必须带同源凭据（Sec-Fetch-Site 同源，或 Origin 等于 Host）与自定义防伪头，且是 JSON；
 * - 请求体有上限、读取有超时；应答不带缓存。
 *
 * 事件通知走同源的 SSE：只带版本与标识，不带数据，也不作为权威状态——客户端收到后回源。
 */
import { TextDecoder } from 'node:util';
import { parseStrictJSON, type HostEvent, type Mutation } from '@iui/protocol';
import type { Context } from '@deepseek-ai/cordis';
import { API_PREFIX, MAX_REQUEST_BYTES, REQUEST_TIMEOUT_MS } from './constants.js';
import { HostError, hostError, toHostError } from './error.js';
import { OperationLifecycle, type ResultEvidence } from './lifecycle.js';
import { ProviderHost, createProviderHost } from './provider.js';
import {
  SurfaceService,
  type ActionCommand,
  type HostNotice,
  type SurfaceEnvelope,
  type SurfaceServiceOptions,
} from './service.js';
import { CommandRejectedError, SURFACE_TOOLS, type CommandContext, type CommandSink, type CommandReceipt } from '../tools.js';

export { API_PREFIX };

/** 每个路由允许的方法。 */
type Method = 'GET' | 'PATCH' | 'POST';

interface Route {
  method: Method;
  sessionId: string;
  surfaceId: string | null;
  operationId: string | null;
  kind: 'load' | 'save' | 'prepare' | 'execute' | 'operation' | 'events';
}

const SEGMENT = /^[A-Za-z0-9._~-]+$/;

function pathnameOf(url: string): string {
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

function queryOf(url: string): URLSearchParams {
  const query = url.indexOf('?');
  return new URLSearchParams(query === -1 ? '' : url.slice(query + 1));
}

function headerOf(request: DshConnectionRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function isSegment(value: string | undefined): value is string {
  return value !== undefined && SEGMENT.test(value) && value !== '.' && value !== '..';
}

/** 解析路径：不是本插件的路径返回 null；是前缀之内但不认识的路径由调用方按 404 处理。 */
export function parseRoute(method: string, url: string): Route | null {
  const path = pathnameOf(url);
  if (path !== API_PREFIX && !path.startsWith(`${API_PREFIX}/`)) return null;
  const rest = path === API_PREFIX ? '' : path.slice(API_PREFIX.length + 1);
  const [head, sessionId, ...tail] = rest.split('/');
  if (head !== 'sessions' || !isSegment(sessionId)) throw hostError('ACCESS_DENIED', '接口不存在', { detail: 'not_found' });
  if (tail.length === 1 && tail[0] === 'events') {
    if (method !== 'GET') throw hostError('INVALID_FIELD', '该方法不支持', { detail: 'method_not_allowed' });
    return { method, sessionId, surfaceId: null, operationId: null, kind: 'events' };
  }
  if (tail[0] !== 'surfaces' || !isSegment(tail[1])) throw hostError('ACCESS_DENIED', '接口不存在', { detail: 'not_found' });
  const surfaceId = tail[1];
  const sub = tail.slice(2);
  const base = { sessionId, surfaceId, operationId: null };
  if (sub.length === 0) {
    if (method !== 'GET' && method !== 'PATCH') throw methodNotAllowed();
    return { ...base, method, kind: method === 'GET' ? 'load' : 'save' };
  }
  if (sub.length === 1 && sub[0] === 'prepare') return expectMethod(method, 'POST', { ...base, kind: 'prepare' });
  if (sub.length === 1 && sub[0] === 'actions') return expectMethod(method, 'POST', { ...base, kind: 'execute' });
  if (sub.length === 2 && sub[0] === 'operations' && isSegment(sub[1])) {
    return expectMethod(method, 'GET', { sessionId, surfaceId, operationId: sub[1], kind: 'operation' });
  }
  throw hostError('ACCESS_DENIED', '接口不存在', { detail: 'not_found' });
}

function methodNotAllowed(): HostError {
  return hostError('INVALID_FIELD', '该方法不支持', { detail: 'method_not_allowed' });
}

function expectMethod(actual: string, expected: Method, route: Omit<Route, 'method'>): Route {
  if (actual !== expected) throw methodNotAllowed();
  return { ...route, method: expected };
}

/** 协议逻辑码到 HTTP 状态的映射；逻辑码本身放在应答体里。 */
export function statusOf(error: HostError): number {
  if (error.detail === 'method_not_allowed') return 405;
  if (error.detail === 'body_too_large') return 413;
  if (error.detail === 'body_timeout') return 408;
  if (error.detail === 'request_shape') return 400;
  switch (error.code) {
    case 'ACCESS_DENIED':
      return error.detail === 'not_found' || error.detail === 'unpublished' ? 404 : 403;
    case 'MALFORMED_FRAME':
      return 400;
    case 'REVISION_CONFLICT':
    case 'DUPLICATE_CONFLICT':
    case 'CONFIRMATION_STALE':
    case 'HUMAN_CHANGES_PENDING':
    case 'OUTCOME_UNKNOWN':
      return 409;
    case 'INVALID_FIELD':
    case 'UNSUPPORTED_VERSION':
      return 400;
    case 'LIMIT_EXCEEDED':
      return 413;
    case 'SURFACE_EXPIRED':
      return 410;
    case 'HOST_UNAVAILABLE':
    case 'TIMEOUT':
      return 503;
    default:
      return 500;
  }
}

export interface WebHostOptions extends Omit<SurfaceServiceOptions, 'providers'> {
  /** 替换默认的空提供方宿主（接入方登记了业务提供方时）。 */
  providers?: ProviderHost;
  /** 宿主建好后同步回调：入口用它取回宿主，安排周期任务并登记工具。 */
  onReady?: (host: WebHost) => void;
}

export interface WebHost {
  readonly service: SurfaceService;
  readonly lifecycle: OperationLifecycle;
  readonly providers: ProviderHost;
  /** 工具命令的接收方：ui_present、ui_update、ui_close 进来后的受理。 */
  readonly sink: CommandSink;
  /** 一条已提交的 tool/result 作为证据：发布待核对的创建，或确认失败后清理。 */
  publishResult(evidence: ResultEvidence): Promise<void>;
  /** 会话在本进程变活跃时，用它已加载的日志给待核对的创建对账。 */
  reconcileSession(session: { id: string; events(): readonly { seq: number; type: string; data: unknown }[] }): Promise<void>;
  /** 处理一条已认证的请求；不是本插件的路径时交给下游。 */
  handle(request: DshConnectionRequest, response: DshConnectionResponse, next: () => Promise<void>): Promise<void>;
  dispose(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shapeError(path: string, message: string): HostError {
  return hostError('INVALID_FIELD', message, { path, detail: 'request_shape' });
}

function requireInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw shapeError(path, '必须是非负安全整数');
  return value;
}

function requireText(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) throw shapeError(path, '必须是非空字符串');
  return value;
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw shapeError(path, '必须是对象');
  return value;
}

/** 严格解码用的 UTF-8 解码器：非法字节序列直接报错，不替换成 U+FFFD。 */
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** 帧损坏：原始字节不是合法帧。逻辑码 MALFORMED_FRAME 映射到 400。 */
function malformedFrame(message: string, path?: string): HostError {
  return path === undefined
    ? hostError('MALFORMED_FRAME', message, { detail: 'malformed_frame' })
    : hostError('MALFORMED_FRAME', message, { detail: 'malformed_frame', path });
}

/**
 * 严格解析动作帧：非法 UTF-8、非法 JSON、重复键、未配对的代理项与尾随内容一律判为帧损坏。
 * 未知顶层字段按原生既有行为忽略。
 */
function parseActionFrame(raw: Buffer): Record<string, unknown> {
  let text: string;
  try {
    text = STRICT_UTF8.decode(raw);
  } catch {
    throw malformedFrame('请求体不是合法的 UTF-8');
  }
  const parsed = parseStrictJSON(text);
  if (!parsed.ok) throw malformedFrame(parsed.error.message);
  return requireObject(parsed.value, '');
}

/**
 * 取一个可选键：显式 null 是帧损坏，缺省与显式值必须可区分。
 * 缺省返回 present=false，显式值返回 present=true。
 */
function frameField(frame: Record<string, unknown>, key: string): { present: boolean; value: unknown } {
  if (!Object.hasOwn(frame, key)) return { present: false, value: undefined };
  const value = frame[key];
  if (value === null) throw malformedFrame(`字段不能是显式 null：/${key}`, `/${key}`);
  return { present: true, value };
}

/** 创建 Web 宿主：领域服务、操作生命周期与命令接收方共用一份依赖；不含任何 Cordis 接线。 */
export function createWebHost(options: WebHostOptions): WebHost {
  const listeners = new Map<string, Set<(event: HostEvent) => void>>();
  const providers = options.providers ?? createProviderHost();
  const service = new SurfaceService({
    ...options,
    providers,
    notify: (notice: HostNotice) => {
      options.notify?.(notice);
      for (const listener of listeners.get(notice.sessionId) ?? []) listener(notice.event);
    },
  });
  const lifecycle = new OperationLifecycle(service.context);

  const sink: CommandSink = {
    async accept(command, context: CommandContext): Promise<CommandReceipt> {
      try {
        if (command.tool === 'ui_present') return await service.present(context, command.args);
        if (command.tool === 'ui_update') return await service.update(context, command.args);
        return await service.close(context, command.args);
      } catch (cause) {
        const error = toHostError(cause);
        throw new CommandRejectedError(error.toIUIError());
      }
    },
  };

  function respond(response: DshConnectionResponse, status: number, body: unknown): void {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(JSON.stringify(body));
  }

  /** 写请求的同源与防伪检查：跨站或非浏览器请求拿不到自定义头，也过不了同源判定。 */
  function admitWrite(request: DshConnectionRequest): void {
    const denied = (detail: string): HostError => hostError('ACCESS_DENIED', '写请求缺少同源凭据', { detail });
    const contentType = headerOf(request, 'content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType !== 'application/json') throw denied('content_type');
    if (headerOf(request, 'x-iui') !== '1') throw denied('missing_token_header');
    const site = headerOf(request, 'sec-fetch-site');
    const origin = headerOf(request, 'origin');
    const host = headerOf(request, 'host');
    if (site !== undefined) {
      if (site !== 'same-origin' && site !== 'none') throw denied('cross_site');
      return;
    }
    if (origin === undefined || host === undefined || origin !== `http://${host}` && origin !== `https://${host}`) {
      throw denied('origin_mismatch');
    }
  }

  /** 有上限、有超时地读完请求体，返回原始字节。 */
  async function readRawBody(request: DshConnectionRequest): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    const read = (async () => {
      for await (const chunk of request) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
        size += buffer.byteLength;
        if (size > MAX_REQUEST_BYTES) throw hostError('LIMIT_EXCEEDED', '请求体超过上限', { detail: 'body_too_large' });
        chunks.push(buffer);
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeout = Promise.withResolvers<never>();
    timer = setTimeout(() => timeout.reject(hostError('TIMEOUT', '读取请求体超时', { detail: 'body_timeout' })), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      await Promise.race([read, timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
    return Buffer.concat(chunks);
  }

  /** 有上限、有超时地读完请求体并解析成 JSON 对象。 */
  async function readJsonBody(request: DshConnectionRequest): Promise<Record<string, unknown>> {
    const raw = await readRawBody(request);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw shapeError('', '不是合法的 JSON');
    }
    return requireObject(parsed, '');
  }

  function operationOf(route: Route): string {
    return route.operationId ?? '';
  }

  async function dispatch(route: Route, request: DshConnectionRequest, response: DshConnectionResponse, url: string): Promise<void> {
    const { sessionId, surfaceId } = route;
    switch (route.kind) {
      case 'load': {
        const call = queryOf(url).get('call') ?? undefined;
        const envelope: SurfaceEnvelope = await service.load(sessionId, surfaceId ?? '', call);
        respond(response, 200, envelope);
        return;
      }
      case 'save': {
        admitWrite(request);
        const body = await readJsonBody(request);
        const mutation: Mutation = {
          baseRevision: requireInteger(body.baseRevision, '/baseRevision'),
          mutationId: requireText(body.mutationId, '/mutationId'),
          changes: body.changes as Mutation['changes'],
        };
        if (!Array.isArray(body.changes) || body.changes.length === 0) throw shapeError('/changes', '必须是非空数组');
        respond(response, 200, await service.save(sessionId, surfaceId ?? '', mutation));
        return;
      }
      case 'prepare': {
        admitWrite(request);
        const frame = parseActionFrame(await readRawBody(request));
        // 显式 null 先于取值判定：帧损坏时不得构造任何动作命令
        const input = frameField(frame, 'input');
        respond(
          response,
          200,
          await service.prepare(sessionId, surfaceId ?? '', {
            actionId: requireText(frame.actionId, '/actionId'),
            baseRevision: requireInteger(frame.baseRevision, '/baseRevision'),
            input: input.present ? requireObject(input.value, '/input') : {},
          }),
        );
        return;
      }
      case 'execute': {
        admitWrite(request);
        const frame = parseActionFrame(await readRawBody(request));
        // 显式 null 先于取值判定：帧损坏时不得构造任何动作命令
        const input = frameField(frame, 'input');
        const confirmation = frameField(frame, 'confirmationRef');
        const acknowledged = frameField(frame, 'acknowledgedWarningIds');
        const command: ActionCommand = {
          operationId: requireText(frame.operationId, '/operationId'),
          actionId: requireText(frame.actionId, '/actionId'),
          baseRevision: requireInteger(frame.baseRevision, '/baseRevision'),
          input: input.present ? requireObject(input.value, '/input') : {},
        };
        // 缺省保持 undefined，显式空数组传空数组：两者的摘要材料必须可区分
        if (confirmation.present) command.confirmationRef = requireText(confirmation.value, '/confirmationRef');
        if (acknowledged.present) {
          if (!Array.isArray(acknowledged.value)) throw shapeError('/acknowledgedWarningIds', '必须是字符串数组');
          command.acknowledgedWarningIds = acknowledged.value.map((id) => requireText(id, '/acknowledgedWarningIds'));
        }
        const receipt = await service.accept(sessionId, surfaceId ?? '', command);
        respond(response, 200, receipt);
        // 应答已发出，再去执行：外部调用在事务之外，不拖住浏览器
        void lifecycle.runOutbox().catch(() => undefined);
        return;
      }
      case 'operation': {
        respond(response, 200, await service.operation(sessionId, surfaceId ?? '', operationOf(route)));
        return;
      }
      case 'events': {
        await stream(sessionId, response);
      }
    }
  }

  /** 同源的事件流：只推本会话的卡片通知，连接关闭即退订。 */
  function stream(sessionId: string, response: DshConnectionResponse): Promise<void> {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    response.write(': connected\n\n');
    const { promise, resolve } = Promise.withResolvers<void>();
    let open = true;
    const listener = (event: HostEvent): void => {
      if (!open) return;
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const subscribers = listeners.get(sessionId) ?? new Set();
    subscribers.add(listener);
    listeners.set(sessionId, subscribers);
    const heartbeat = setInterval(() => {
      if (open) response.write(': ping\n\n');
    }, 25_000);
    heartbeat.unref?.();
    const close = (): void => {
      if (!open) return;
      open = false;
      clearInterval(heartbeat);
      subscribers.delete(listener);
      if (subscribers.size === 0) listeners.delete(sessionId);
      response.end();
      resolve();
    };
    response.on('close', close);
    return promise;
  }

  return {
    service,
    lifecycle,
    providers,
    sink,
    publishResult: (evidence) => lifecycle.publishResult(evidence),
    reconcileSession: (session) => lifecycle.reconcileSession(session),
    async handle(request, response, next) {
      const url = request.url ?? '/';
      let route: Route | null;
      try {
        route = parseRoute(request.method ?? 'GET', url);
      } catch (cause) {
        respond(response, statusOf(toHostError(cause)), { error: toHostError(cause).toIUIError() });
        return;
      }
      if (route === null) {
        await next();
        return;
      }
      try {
        await dispatch(route, request, response, url);
      } catch (cause) {
        const error = toHostError(cause);
        if (route.kind === 'events') throw error;
        respond(response, statusOf(error), { error: error.toIUIError() });
      }
    },
    dispose() {
      for (const subscribers of listeners.values()) subscribers.clear();
      listeners.clear();
    },
  };
}

/** 挂到一个 Cordis 上下文上：注册 /api 准入、发布证据与恢复对账；返回卸载函数。 */
export function mountWeb(
  ctx: Pick<Context, 'on' | 'inject'>,
  options: WebHostOptions,
): () => void {
  const host = createWebHost(options);
  options.onReady?.(host);
  const toolNames = new Map<string, string>();
  const disposers = [
    ctx.on('connection/request', (request, response, next) => host.handle(request, response, next)),
    ctx.on('session/event', (session, event) => {
      if (event.type === 'tool/call') {
        const data = event.data as { callId?: unknown; name?: unknown };
        if (typeof data.callId === 'string' && typeof data.name === 'string' && SURFACE_TOOLS.includes(data.name)) {
          toolNames.set(`${String(session.id)}:${data.callId}`, data.name);
        }
        return;
      }
      if (event.type !== 'tool/result') return;
      const data = event.data as { message?: { toolCallId?: unknown; isError?: unknown } };
      const callId = data.message?.toolCallId;
      if (typeof callId !== 'string') return;
      const toolName = toolNames.get(`${String(session.id)}:${callId}`);
      if (toolName === undefined) return;
      void host
        .publishResult({
          sessionId: String(session.id),
          seq: event.seq,
          callId,
          toolName,
          isError: data.message?.isError === true,
        })
        .finally(() => toolNames.delete(`${String(session.id)}:${callId}`));
    }),
    ctx.on('session/created', (session) => {
      void host.reconcileSession({
        id: String(session.id),
        events: () => session.snapshotEvents(),
      });
    }),
  ];
  return () => {
    for (const dispose of disposers.splice(0)) dispose();
    host.dispose();
  };
}

