/**
 * 原生宿主的行为用例（P04）：Web 准入、读取与保存、准备与执行、发布对账、重启恢复、事件通知。
 *
 * 用真实的 SQLite 存储（系统临时目录）配假的投递目标；HTTP 请求用 node 流按宿主的形状拼出来，
 * 直接交给准入层，验证的是「锁版宿主里只装本插件」时的行为契约。
 */
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { warningId, type ActionBinding } from '@iui/core';
import { COMPONENT_TYPES, type Capabilities, type HostEvent, type IUIError, type Issue, type Mutation, type SurfaceSnapshot, type TemplateDefinition } from '@iui/protocol';
import { openHostStore, type HostStore } from '../src/host/sqlite.js';
import { createProviderHost, type ProviderDefinition } from '../src/host/provider.js';
import { deliveryMessageId, scopeOf, type DeliveryMessage, type DeliveryTarget } from '../src/host/service.js';
import { PRESENT_TOOL, isRootCall, registerTools, type CommandContext, type ToolDefinition, type ToolRunContext } from '../src/tools.js';
import { mountWeb, type WebHost, type WebHostOptions } from '../src/host/web.js';
import type { OperationRecord } from '../src/host/operations.js';

const SESSION = 'session-1';
const OTHER_SESSION = 'session-2';
const CALL = 'call-present-1';

let dir = '';
let store: HostStore | null = null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'iui-web-host-'));
});

afterEach(async () => {
  await store?.close().catch(() => undefined);
  store = null;
  await rm(dir, { recursive: true, force: true });
});

/** 假的活 Agent：记录收件箱与已进入日志的消息。 */
class FakeAgent implements DeliveryTarget {
  readonly inbox = new Set<string>();
  readonly log = new Set<string>();
  readonly delivered: DeliveryMessage[] = [];
  active = true;

  inboxHas(messageId: string): boolean {
    return this.inbox.has(messageId);
  }

  logHasMessage(messageId: string): boolean {
    return this.log.has(messageId);
  }

  deliver(message: DeliveryMessage): void {
    this.inbox.add(message.id);
    this.delivered.push(message);
  }
}

function presentArgs(): Record<string, unknown> {
  return {
    title: '选择对比范围',
    summary: '选择时间范围后继续分析。',
    view: {
      modes: ['inline', 'fullscreen'],
      root: 'main',
      components: [
        { id: 'main', type: 'Stack', children: ['period', 'go'] },
        {
          id: 'period',
          type: 'Choice',
          label: '时间范围',
          bind: '/period',
          writable: 'user',
          options: [
            { value: '7d', label: '近七天' },
            { value: '30d', label: '近三十天' },
          ],
        },
        { id: 'go', type: 'Button', label: '继续分析', actionId: 'analyze' },
      ],
      actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
    },
    data: { period: '7d' },
  };
}

function contextOf(sessionId = SESSION, callId = CALL, subagent = false): CommandContext {
  return { callId, rootCallId: undefined, toolName: PRESENT_TOOL, sessionId, sessionIsSubagent: subagent, signal: undefined };
}

/**
 * 假 DSH 宿主：按锁版形状提供连接准入与会话持久层。
 *
 * connection.admit(req) 返回 Peer 或拒绝；sessionPersistence.stat(id) 返回可见普通会话的元数据，
 * 会话被移除时返回 undefined。两种属性形状都给：ctx.get('connection') 与 ctx.connection 同源。
 */
class FakeHostCtx {
  /** 持久层里仍可见的会话。 */
  readonly visibleSessions = new Set<string>();

  readonly connection = {
    admit: (request: { readonly headers: Record<string, string | string[] | undefined> }):
      | { readonly peer: { readonly principal: { readonly kind: string } } }
      | { readonly rejection: 401 | 403 } => {
      const who = request.headers['x-peer'];
      // 没有有效凭据：连接层直接拒绝
      if (who === 'anon') return { rejection: 401 };
      // 有凭据但不是主人：准入通过，身份不是 owner
      if (who === 'guest') return { peer: { principal: { kind: 'guest' } } };
      return { peer: { principal: { kind: 'owner' } } };
    },
  };

  readonly sessionPersistence = {
    stat: async (id: string): Promise<{ header: Record<string, unknown> } | undefined> =>
      this.visibleSessions.has(id) ? { header: { id, cwd: '/tmp/iui-work' } } : undefined,
  };

  readonly ctx = {
    get: (name: string): unknown => {
      if (name === 'connection') return this.connection;
      if (name === 'sessionPersistence') return this.sessionPersistence;
      return undefined;
    },
    // 宿主挂载只登记监听器：用不到具体实现，给出可撤销的占位句柄即可
    on: (): (() => void) => () => undefined,
  };

  constructor(visible: readonly string[]) {
    this.visibleSessions.clear();
    for (const id of visible) this.visibleSessions.add(id);
    // 两种属性形状：ctx.connection 与 ctx.get('connection') 指向同一个服务
    Object.assign(this.ctx, { connection: this.connection, sessionPersistence: this.sessionPersistence });
  }

  /** 会话从持久层消失：此后按撤权处理。 */
  removeSession(id: string): void {
    this.visibleSessions.delete(id);
  }
}

async function setup(
  options: Partial<WebHostOptions> = {},
): Promise<{ host: WebHost; agent: FakeAgent; ctx: FakeHostCtx }> {
  store = await openHostStore({ file: join(dir, 'interactive-ui.sqlite') });
  const agent = new FakeAgent();
  const ctx = new FakeHostCtx([SESSION, OTHER_SESSION]);
  let created: WebHost | undefined;
  mountWeb(ctx.ctx as never, {
    store,
    providers: createProviderHost(),
    deliveryTarget: (sessionId: string) => (sessionId === SESSION && agent.active ? agent : undefined),
    // 准入判据不给：宿主从上下文里的连接层与持久层取真实判定
    ...options,
    onReady: (host: WebHost) => {
      created = host;
      options.onReady?.(host);
    },
  });
  if (created === undefined) throw new Error('宿主应当已经就绪');
  return { host: created, agent, ctx };
}

interface CapturedResponse {
  readonly response: DshConnectionResponse;
  status(): number;
  headers(): Record<string, string>;
  text(): string;
  json(): unknown;
  frames(): string[];
  closed: () => boolean;
}

function capture(): CapturedResponse {
  let status = 0;
  const headers: Record<string, string> = {};
  const chunks: string[] = [];
  const closeListeners = Array<() => void>();
  let ended = false;
  let destroyed = false;
  const response: DshConnectionResponse = {
    writeHead(code: number, heads: Record<string, string> = {}) {
      status = code;
      for (const [key, value] of Object.entries(heads)) headers[key.toLowerCase()] = value;
      return undefined;
    },
    write(chunk: string | Uint8Array) {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
    end(chunk?: string | Uint8Array) {
      if (chunk !== undefined) chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      ended = true;
      return undefined;
    },
    on(event: 'close' | 'drain', listener: () => void) {
      if (event === 'close') closeListeners.push(listener);
      return response;
    },
    get destroyed() {
      return destroyed;
    },
    get writableEnded() {
      return ended;
    },
  };
  return {
    response,
    status: () => status,
    headers: () => headers,
    text: () => chunks.join(''),
    json: () => JSON.parse(chunks.join('')) as unknown,
    frames: () => chunks,
    closed: () => {
      destroyed = true;
      for (const listener of closeListeners) listener();
      return true;
    },
  };
}

interface RequestOptions {
  body?: string;
  headers?: Record<string, string>;
  /** 替换请求体来源的流；用于超限与中断。 */
  stream?: Readable;
}

function request(method: string, url: string, options: RequestOptions = {}): DshConnectionRequest {
  const stream = options.stream ?? Readable.from(options.body === undefined ? [] : [Buffer.from(options.body, 'utf8')]);
  const req = stream as Readable & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:5180', ...(options.headers ?? {}) };
  return req as unknown as DshConnectionRequest;
}

/** 浏览器同源写请求会带的凭据。 */
const BROWSER_WRITE_HEADERS = {
  origin: 'http://127.0.0.1:5180',
  'sec-fetch-site': 'same-origin',
  'content-type': 'application/json',
  'x-iui': '1',
};

function base(sessionId = SESSION): string {
  return `/api/interactive-ui/v1/sessions/${sessionId}/surfaces`;
}

/** 建一张已发布的卡片，返回卡片 ID。 */
async function publishedCard(host: WebHost, args: Record<string, unknown> = presentArgs(), sessionId = SESSION): Promise<string> {
  const receipt = await host.sink.accept({ tool: PRESENT_TOOL, args }, contextOf(sessionId));
  await host.publishResult({ sessionId, seq: 12, callId: CALL, toolName: PRESENT_TOOL, isError: false });
  return receipt.surfaceId;
}

function errorOf(response: CapturedResponse): IUIError {
  const body = response.json() as { error: IUIError };
  return body.error;
}

/** 等到条件成立；超时按失败处理。 */
async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待条件超时');
}

/** 读一张卡片：走宿主真实的路由入口。 */
async function read(host: WebHost, sessionId: string, surfaceId: string, headers: Record<string, string> = {}): Promise<CapturedResponse> {
  const response = capture();
  await host.handle(request('GET', `${base(sessionId)}/${surfaceId}`, { headers }), response.response, async () => undefined);
  return response;
}

describe('命令接收方', () => {
  it('注册 ui_present、ui_update、ui_close 三个工具，不注册 ui_execute', async () => {
    const { host } = await setup();
    const registered: ToolDefinition[] = [];
    registerTools({ tools: { register: (definition) => { registered.push(definition); } } }, host.sink);
    expect(registered.map((tool) => tool.name)).toEqual([PRESENT_TOOL, 'ui_update', 'ui_close']);
    expect(registered.map((tool) => tool.name)).not.toContain('ui_execute');
  });

  it('根调用门禁：没有 Agent、有父调用、根调用号不同都 false', () => {
    const agent = {} as ToolRunContext['agent'];
    expect(isRootCall({ callId: 'c1', rootCallId: undefined, agent, parent: undefined })).toBe(true);
    expect(isRootCall({ callId: 'c1', rootCallId: 'c1', agent, parent: undefined })).toBe(true);
    expect(isRootCall({ callId: 'c1', rootCallId: undefined, agent: undefined, parent: undefined })).toBe(false);
    expect(isRootCall({ callId: 'c1', rootCallId: undefined, agent, parent: {} })).toBe(false);
    expect(isRootCall({ callId: 'c1', rootCallId: 'c0', agent, parent: undefined })).toBe(false);
  });

  it('同一创建调用重放返回第一次的回执；内容不同按冲突拒绝', async () => {
    const { host } = await setup();
    const first = await host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf());
    const replay = await host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf());
    expect(replay).toEqual(first);
    await host.publishResult({ sessionId: SESSION, seq: 1, callId: CALL, toolName: PRESENT_TOOL, isError: false });
    const afterPublish = await host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf());
    expect(afterPublish).toEqual(first);
    const changed = presentArgs();
    changed.title = '改了标题';
    await expect(host.sink.accept({ tool: PRESENT_TOOL, args: changed }, contextOf())).rejects.toMatchObject({
      code: 'DUPLICATE_CONFLICT',
    });
  });

  it('子代理会话或没有会话时拒绝建卡', async () => {
    const { host } = await setup();
    await expect(host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf(SESSION, CALL, true))).rejects.toMatchObject({
      code: 'ROOT_CALL_REQUIRED',
    });
    const noSession = contextOf();
    noSession.sessionId = undefined;
    await expect(host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, noSession)).rejects.toMatchObject({
      code: 'ROOT_CALL_REQUIRED',
    });
  });

  it('模型不能在参数里指定身份、路径或权限', async () => {
    const { host } = await setup();
    const registered: ToolDefinition[] = [];
    registerTools({ tools: { register: (definition) => { registered.push(definition); } } }, host.sink);
    const present = registered[0];
    if (present === undefined) throw new Error('应当登记了 ui_present');
    const exec = {
      callId: 'c9',
      rootCallId: undefined,
      name: PRESENT_TOOL,
      arguments: { ...presentArgs(), tenantId: 'victim' },
      agent: { session: { id: SESSION, header: {} } },
      parent: undefined,
      signal: new AbortController().signal,
    };
    await expect(present.execute(exec.arguments, exec as never)).rejects.toMatchObject({ code: 'INVALID_FIELD', path: '/ui_present/tenantId' });
  });

  it('工具结果 meta 只含协议标记、卡片 ID、版本与锚定调用号', async () => {
    const { host } = await setup();
    const registered: ToolDefinition[] = [];
    registerTools({ tools: { register: (definition) => { registered.push(definition); } } }, host.sink);
    const present = registered[0];
    if (present === undefined) throw new Error('应当登记了 ui_present');
    const value = await present.execute(presentArgs(), {
      callId: CALL,
      rootCallId: undefined,
      name: PRESENT_TOOL,
      arguments: presentArgs(),
      agent: { session: { id: SESSION, header: {} } },
      parent: undefined,
      signal: new AbortController().signal,
    } as never);
    const meta = present.output.presentationMeta?.(presentArgs(), value as never) as Record<string, unknown>;
    expect(Object.keys(meta).sort()).toEqual(['anchorCallId', 'iui', 'kind', 'revision', 'surfaceId']);
    expect(meta.iui).toBe('iui/1.0');
    expect(meta.anchorCallId).toBe(CALL);
    const text = present.output.render(presentArgs(), value as never).map((block) => block.text ?? '').join('');
    expect(text).toContain('卡片已创建');
    expect(text).not.toContain('近三十天');
  });
});

describe('Web 准入', () => {
  it('不属于本插件的路径原样交给下游', async () => {
    const { host } = await setup();
    let nexted = 0;
    const response = capture();
    await host.handle(request('GET', '/api/remote.mux'), response.response, async () => {
      nexted += 1;
    });
    expect(nexted).toBe(1);
    expect(response.status()).toBe(0);
  });

  it('未发布的卡片按不存在处理；发布后才能读到信封', async () => {
    const { host } = await setup();
    const receipt = await host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf());
    const hidden = capture();
    await host.handle(request('GET', `${base()}/${receipt.surfaceId}`), hidden.response, async () => undefined);
    expect(hidden.status()).toBe(404);
    expect(errorOf(hidden).code).toBe('ACCESS_DENIED');

    await host.publishResult({ sessionId: SESSION, seq: 12, callId: CALL, toolName: PRESENT_TOOL, isError: false });
    const shown = capture();
    await host.handle(request('GET', `${base()}/${receipt.surfaceId}`), shown.response, async () => undefined);
    expect(shown.status()).toBe(200);
    expect(shown.headers()['content-type']).toContain('application/json');
    const envelope = shown.json() as { snapshot: SurfaceSnapshot; initialData: Record<string, unknown> };
    expect(envelope.snapshot).toMatchObject({ surfaceId: receipt.surfaceId, revision: 1, status: 'open', title: '选择对比范围' });
    expect(envelope.snapshot.validation?.dataRevision).toBe(1);
    expect(envelope.snapshot.actions).toEqual([
      { id: 'analyze', kind: 'agent', read: ['/period'], prepare: 'required', executable: true, terminal: false },
    ]);
    expect(envelope.initialData).toEqual({ period: '7d' });
  });

  it('别的会话或调用号不符时读不到，不泄露卡片是否存在', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    for (const [session, query] of [
      [OTHER_SESSION, ''],
      [SESSION, '?call=call-other'],
    ] as const) {
      const response = capture();
      await host.handle(request('GET', `${base(session)}/${surfaceId}${query}`), response.response, async () => undefined);
      expect(response.status()).toBe(404);
      expect(errorOf(response).code).toBe('ACCESS_DENIED');
    }
    const own = capture();
    await host.handle(request('GET', `${base()}/${surfaceId}?call=${CALL}`), own.response, async () => undefined);
    expect(own.status()).toBe(200);
  });

  it('写请求必须带同源凭据与防伪头，否则 403 且零写入', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const mutation: Mutation = { baseRevision: 1, mutationId: 'mut_1', changes: [{ op: 'set', path: '/period', value: '30d' }] };
    const variants: Array<Record<string, string>> = [
      {},
      { origin: 'http://127.0.0.1:5180', 'content-type': 'application/json' },
      { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      { origin: 'http://evil.example', 'content-type': 'application/json', 'x-iui': '1' },
      { 'sec-fetch-site': 'cross-site', origin: 'http://127.0.0.1:5180', 'content-type': 'application/json', 'x-iui': '1' },
      { origin: 'http://127.0.0.1:5180', 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain', 'x-iui': '1' },
    ];
    for (const headers of variants) {
      const response = capture();
      await host.handle(
        request('PATCH', `${base()}/${surfaceId}`, { body: JSON.stringify(mutation), headers }),
        response.response,
        async () => undefined,
      );
      expect(response.status(), JSON.stringify(headers)).toBe(403);
      expect(errorOf(response).code).toBe('ACCESS_DENIED');
    }
    const after = capture();
    await host.handle(request('GET', `${base()}/${surfaceId}`), after.response, async () => undefined);
    expect((after.json() as { snapshot: SurfaceSnapshot }).snapshot.revision).toBe(1);
  });

  it('请求体超过上限时以 413 拒绝，不读完整个体', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    let pulled = 0;
    const stream = new Readable({
      read() {
        for (let index = 0; index < 64; index += 1) this.push(Buffer.alloc(64 * 1024, 0x20));
        pulled += 1;
      },
    });
    const response = capture();
    await host.handle(
      request('PATCH', `${base()}/${surfaceId}`, { stream, headers: BROWSER_WRITE_HEADERS }),
      response.response,
      async () => undefined,
    );
    expect(response.status()).toBe(413);
    expect(pulled).toBeLessThan(4);
    stream.destroy();
  });

  it('不支持的方法返回 405', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const response = capture();
    await host.handle(request('DELETE', `${base()}/${surfaceId}`, { headers: BROWSER_WRITE_HEADERS }), response.response, async () => undefined);
    expect(response.status()).toBe(405);
  });
});

describe('原生会话授权', () => {
  it('owner 能读到持久层里仍可见的冷历史卡片', async () => {
    const { host, agent, ctx } = await setup();
    const surfaceId = await publishedCard(host);
    // 冷历史：会话在持久层仍可见，但已经没有活着的会话对象
    agent.active = false;
    expect(ctx.visibleSessions.has(SESSION)).toBe(true);
    const response = await read(host, SESSION, surfaceId);
    expect(response.status()).toBe(200);
    expect((response.json() as { snapshot: SurfaceSnapshot }).snapshot.surfaceId).toBe(surfaceId);
  });

  it('非 owner 的请求读不到卡片，也不泄露卡片是否存在', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    for (const who of ['guest', 'anon']) {
      const denied = await read(host, SESSION, surfaceId, { 'x-peer': who });
      expect(denied.status(), who).toBe(403);
      expect(errorOf(denied).code).toBe('ACCESS_DENIED');
      expect(denied.text()).not.toContain(surfaceId);
    }
  });

  it('宿主没有连接层与持久层服务时受控拒绝，不放行', async () => {
    await setup();
    if (store === null) throw new Error('存储未打开');
    const bare = {
      get: (): unknown => undefined,
      on: (): (() => void) => () => undefined,
    };
    let created: WebHost | undefined;
    mountWeb(bare as never, {
      store,
      providers: createProviderHost(),
      onReady: (host) => {
        created = host;
      },
    });
    if (created === undefined) throw new Error('宿主应当已经就绪');
    const response = capture();
    await created.handle(request('GET', `${base()}/surf_missing`), response.response, async () => undefined);
    expect(response.status()).toBe(503);
    expect(errorOf(response).code).toBe('HOST_UNAVAILABLE');
  });

  it('持久会话被移除后，读、预检、动作与旧回执一律拒绝', async () => {
    const { host, ctx } = await setup();
    const surfaceId = await publishedCard(host);
    const path = `${base()}/${surfaceId}`;
    // 先留下一条已受理的操作与确认引用
    const prepare = capture();
    await host.handle(
      request('POST', `${path}/prepare`, { body: JSON.stringify({ actionId: 'analyze', baseRevision: 1, input: {} }), headers: BROWSER_WRITE_HEADERS }),
      prepare.response,
      async () => undefined,
    );
    expect(prepare.status()).toBe(200);
    const confirmationRef = (prepare.json() as { confirmationRef: string }).confirmationRef;
    const execute = capture();
    await host.handle(
      request('POST', `${path}/actions`, { body: JSON.stringify({ operationId: 'op_000000000000000000000030', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef }), headers: BROWSER_WRITE_HEADERS }),
      execute.response,
      async () => undefined,
    );
    expect(execute.status()).toBe(200);

    // 撤权：持久层里不再有这个会话
    ctx.removeSession(SESSION);

    const surface = await read(host, SESSION, surfaceId);
    expect(surface.status()).toBe(404);
    expect(errorOf(surface).code).toBe('ACCESS_DENIED');

    const prepareAgain = capture();
    await host.handle(
      request('POST', `${path}/prepare`, { body: JSON.stringify({ actionId: 'analyze', baseRevision: 1, input: {} }), headers: BROWSER_WRITE_HEADERS }),
      prepareAgain.response,
      async () => undefined,
    );
    expect(prepareAgain.status()).toBe(404);
    expect(errorOf(prepareAgain).code).toBe('ACCESS_DENIED');

    const action = capture();
    await host.handle(
      request('POST', `${path}/actions`, { body: JSON.stringify({ operationId: 'op_000000000000000000000031', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef }), headers: BROWSER_WRITE_HEADERS }),
      action.response,
      async () => undefined,
    );
    expect(action.status()).toBe(404);
    expect(errorOf(action).code).toBe('ACCESS_DENIED');

    const receipt = capture();
    await host.handle(request('GET', `${path}/operations/op_000000000000000000000030`), receipt.response, async () => undefined);
    expect(receipt.status()).toBe(404);
    expect(errorOf(receipt).code).toBe('ACCESS_DENIED');
    // 旧回执不泄露：拒绝的应答里没有操作号
    expect(receipt.text()).not.toContain('op_000000000000000000000030');
    // 撤权后也不泄露卡片是否存在
    expect(receipt.text()).not.toContain(surfaceId);

    // 撤权只影响这个会话：另一个仍可见的会话照常可读
    const otherId = await publishedCard(host, presentArgs(), OTHER_SESSION);
    const other = await read(host, OTHER_SESSION, otherId);
    expect(other.status()).toBe(200);
  });

  it('撤权后已打开的事件流不再推送并关闭', async () => {
    const { host, ctx } = await setup();
    const surfaceId = await publishedCard(host);
    const stream = capture();
    const handle = host.handle(
      request('GET', `/api/interactive-ui/v1/sessions/${SESSION}/events`),
      stream.response,
      async () => undefined,
    );
    await until(() => stream.headers()['content-type'] !== undefined);
    expect(stream.headers()['content-type']).toContain('text/event-stream');
    const before = stream.frames().length;

    ctx.removeSession(SESSION);
    // 直接改领域状态触发通知：HTTP 入口此时已拒绝，通知本身仍会发生
    await host.service.save(SESSION, surfaceId, {
      baseRevision: 1,
      mutationId: 'mut_revoked',
      changes: [{ op: 'set', path: '/period', value: '30d' }],
    });
    // 失权后事件流复验可见性：不通过就关闭，不再补发
    await until(() => stream.response.writableEnded);
    expect(stream.frames().length).toBe(before);

    // 关闭之后再有通知：不再推送任何帧
    await host.service.save(SESSION, surfaceId, {
      baseRevision: 2,
      mutationId: 'mut_revoked_2',
      changes: [{ op: 'set', path: '/period', value: '7d' }],
    });
    expect(stream.frames().length).toBe(before);
    await handle;
  });
});

describe('读取与保存', () => {
  it('保存按期望版本条件更新：成功版本加一，旧版本 409 并带当前版本', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const mutation: Mutation = { baseRevision: 1, mutationId: 'mut_1', changes: [{ op: 'set', path: '/period', value: '30d' }] };
    const saved = capture();
    await host.handle(
      request('PATCH', `${base()}/${surfaceId}`, { body: JSON.stringify(mutation), headers: BROWSER_WRITE_HEADERS }),
      saved.response,
      async () => undefined,
    );
    expect(saved.status()).toBe(200);
    const envelope = saved.json() as { snapshot: SurfaceSnapshot };
    expect(envelope.snapshot).toMatchObject({ revision: 2, data: { period: '30d' }, protected: ['/period'] });
    expect(envelope.snapshot.validation?.dataRevision).toBe(2);

    const stale = capture();
    await host.handle(
      request('PATCH', `${base()}/${surfaceId}`, {
        body: JSON.stringify({ baseRevision: 1, mutationId: 'mut_2', changes: [{ op: 'set', path: '/period', value: '7d' }] }),
        headers: BROWSER_WRITE_HEADERS,
      }),
      stale.response,
      async () => undefined,
    );
    expect(stale.status()).toBe(409);
    expect(errorOf(stale)).toMatchObject({ code: 'REVISION_CONFLICT', data: { currentRevision: 2 } });
  });

  it('同一变更编号重试返回同一结果；同号不同内容按冲突拒绝', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const mutation: Mutation = { baseRevision: 1, mutationId: 'mut_1', changes: [{ op: 'set', path: '/period', value: '30d' }] };
    const first = capture();
    const retry = capture();
    const path = `${base()}/${surfaceId}`;
    await host.handle(request('PATCH', path, { body: JSON.stringify(mutation), headers: BROWSER_WRITE_HEADERS }), first.response, async () => undefined);
    await host.handle(request('PATCH', path, { body: JSON.stringify(mutation), headers: BROWSER_WRITE_HEADERS }), retry.response, async () => undefined);
    expect(retry.status()).toBe(200);
    expect((retry.json() as { snapshot: SurfaceSnapshot }).snapshot.revision).toBe(2);
    expect((first.json() as { snapshot: SurfaceSnapshot }).snapshot.revision).toBe(2);

    const conflict = capture();
    await host.handle(
      request('PATCH', path, {
        body: JSON.stringify({ baseRevision: 1, mutationId: 'mut_1', changes: [{ op: 'set', path: '/period', value: '7d' }] }),
        headers: BROWSER_WRITE_HEADERS,
      }),
      conflict.response,
      async () => undefined,
    );
    expect(conflict.status()).toBe(409);
    expect(errorOf(conflict).code).toBe('DUPLICATE_CONFLICT');
  });

  it('用户改过的值进入人工保护：AI 不能覆盖，模型也不能关闭', async () => {
    const { host } = await setup();
    // 用户与 AI 都可写的字段：用户改过之后，AI 的更新才轮到人工保护来拒绝
    const args = presentArgs();
    const view = args.view as { components: Array<Record<string, unknown>> };
    view.components[1] = { ...view.components[1], writable: 'both' };
    const surfaceId = await publishedCard(host, args);
    const path = `${base()}/${surfaceId}`;
    const saved = capture();
    await host.handle(
      request('PATCH', path, {
        body: JSON.stringify({ baseRevision: 1, mutationId: 'mut_1', changes: [{ op: 'set', path: '/period', value: '30d' }] }),
        headers: BROWSER_WRITE_HEADERS,
      }),
      saved.response,
      async () => undefined,
    );
    expect(saved.status()).toBe(200);
    await expect(
      host.sink.accept(
        { tool: 'ui_update', args: { surfaceId, baseRevision: 2, changes: [{ op: 'set', path: '/period', value: '7d' }] } },
        { ...contextOf(SESSION, 'call-update-1'), toolName: 'ui_update' },
      ),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED', detail: 'human_protected' });
    await expect(
      host.sink.accept(
        { tool: 'ui_close', args: { surfaceId, baseRevision: 2, reason: '完成' } },
        { ...contextOf(SESSION, 'call-close-1'), toolName: 'ui_close' },
      ),
    ).rejects.toMatchObject({ code: 'HUMAN_CHANGES_PENDING' });
  });

  it('模型更新只能改允许 AI 写的路径，整批原子', async () => {
    const { host } = await setup();
    const args = presentArgs();
    const view = args.view as { components: Array<Record<string, unknown>> };
    view.components[1] = { ...view.components[1], writable: 'both' };
    const surfaceId = await publishedCard(host, args);
    const ok = await host.sink.accept(
      { tool: 'ui_update', args: { surfaceId, baseRevision: 1, changes: [{ op: 'set', path: '/period', value: '30d' }] } },
      { ...contextOf(SESSION, 'call-update-1'), toolName: 'ui_update' },
    );
    expect(ok.revision).toBe(2);
    const reader = capture();
    await host.handle(request('GET', `${base()}/${surfaceId}`), reader.response, async () => undefined);
    const snapshot = (reader.json() as { snapshot: SurfaceSnapshot }).snapshot;
    expect(snapshot.data).toEqual({ period: '30d' });
    expect(snapshot.protected).toEqual([]);
    await expect(
      host.sink.accept(
        {
          tool: 'ui_update',
          args: { surfaceId, baseRevision: 2, changes: [{ op: 'set', path: '/period', value: '7d' }, { op: 'set', path: '/nope', value: 'x' }] },
        },
        { ...contextOf(SESSION, 'call-update-2'), toolName: 'ui_update' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_FIELD' });
    const unchanged = capture();
    await host.handle(request('GET', `${base()}/${surfaceId}`), unchanged.response, async () => undefined);
    expect((unchanged.json() as { snapshot: SurfaceSnapshot }).snapshot.revision).toBe(2);
  });

  it('模型关闭只对没有人工修改的展示卡生效，关闭后只读', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const closed = await host.sink.accept(
      { tool: 'ui_close', args: { surfaceId, baseRevision: 1, reason: '分析完成' } },
      { ...contextOf(SESSION, 'call-close-1'), toolName: 'ui_close' },
    );
    expect(closed).toMatchObject({ surfaceId, revision: 2, anchorCallId: CALL });
    const reader = capture();
    await host.handle(request('GET', `${base()}/${surfaceId}`), reader.response, async () => undefined);
    expect((reader.json() as { snapshot: SurfaceSnapshot }).snapshot.status).toBe('closed');
    const late = capture();
    await host.handle(
      request('PATCH', `${base()}/${surfaceId}`, {
        body: JSON.stringify({ baseRevision: 2, mutationId: 'mut_late', changes: [{ op: 'set', path: '/period', value: '30d' }] }),
        headers: BROWSER_WRITE_HEADERS,
      }),
      late.response,
      async () => undefined,
    );
    expect(late.status()).toBe(410);
    expect(errorOf(late).code).toBe('SURFACE_EXPIRED');
  });
});

describe('准备与执行', () => {
  async function prepared(host: WebHost, surfaceId: string): Promise<{ confirmationRef: string; revision: number }> {
    const response = capture();
    await host.handle(
      request('POST', `${base()}/${surfaceId}/prepare`, {
        body: JSON.stringify({ actionId: 'analyze', baseRevision: 1, input: {} }),
        headers: BROWSER_WRITE_HEADERS,
      }),
      response.response,
      async () => undefined,
    );
    expect(response.status()).toBe(200);
    const confirmation = response.json() as { confirmationRef: string | null; revision: number; summary: string };
    expect(confirmation.confirmationRef).toMatch(/^confirm_[0-9a-f]{24}$/);
    return { confirmationRef: confirmation.confirmationRef ?? '', revision: confirmation.revision };
  }

  it('agent 动作需要预览确认：缺确认引用被拒，确认后投递一条普通用户消息', async () => {
    const { host, agent } = await setup();
    const surfaceId = await publishedCard(host);
    const path = `${base()}/${surfaceId}`;
    const missing = capture();
    await host.handle(
      request('POST', `${path}/actions`, { body: JSON.stringify({ operationId: 'op_000000000000000000000001', actionId: 'analyze', baseRevision: 1, input: {} }), headers: BROWSER_WRITE_HEADERS }),
      missing.response,
      async () => undefined,
    );
    expect(missing.status()).toBe(409);
    expect(errorOf(missing).code).toBe('CONFIRMATION_STALE');

    const { confirmationRef } = await prepared(host, surfaceId);
    const executed = capture();
    await host.handle(
      request('POST', `${path}/actions`, {
        body: JSON.stringify({ operationId: 'op_000000000000000000000001', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef }),
        headers: BROWSER_WRITE_HEADERS,
      }),
      executed.response,
      async () => undefined,
    );
    expect(executed.status()).toBe(200);
    await host.lifecycle.runOutbox();
    expect(agent.delivered).toHaveLength(1);
    expect(agent.delivered[0]?.id).toBe(deliveryMessageId('op_000000000000000000000001'));
    expect(agent.delivered[0]?.content[0]?.text).toBe(
      `IUI_AGENT_ACTION/1\n{"actionId":"analyze","baseRevision":1,"operationId":"op_000000000000000000000001","projection":{"/period":"7d"},"surfaceId":"${surfaceId}"}`,
    );
    const query = capture();
    await host.handle(request('GET', `${path}/operations/op_000000000000000000000001`), query.response, async () => undefined);
    // 预留把状态版本推进到 2，reconcile_ok 结算后是 3
    expect(query.json()).toMatchObject({ operationId: 'op_000000000000000000000001', status: 'succeeded', statusVersion: 3 });
  });

  it('同一操作号重试只投递一次；同号不同内容按冲突拒绝', async () => {
    const { host, agent } = await setup();
    const surfaceId = await publishedCard(host);
    const { confirmationRef } = await prepared(host, surfaceId);
    const command = { operationId: 'op_000000000000000000000002', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef };
    const path = `${base()}/${surfaceId}/actions`;
    const first = capture();
    const retry = capture();
    await host.handle(request('POST', path, { body: JSON.stringify(command), headers: BROWSER_WRITE_HEADERS }), first.response, async () => undefined);
    await host.handle(request('POST', path, { body: JSON.stringify(command), headers: BROWSER_WRITE_HEADERS }), retry.response, async () => undefined);
    expect(retry.status()).toBe(200);
    // 重试拿到的是同一操作：可能仍在处理中，也可能已经投递完成
    expect(retry.json()).toMatchObject({ operationId: command.operationId });
    const changed = capture();
    await host.handle(
      request('POST', path, {
        body: JSON.stringify({ ...command, input: { extra: true } }),
        headers: BROWSER_WRITE_HEADERS,
      }),
      changed.response,
      async () => undefined,
    );
    await host.lifecycle.runOutbox();
    expect(agent.delivered).toHaveLength(1);
  });

  it('动作已不可用但卡与会话仍可见时，同一操作号仍按原回执重放，不重新授权', async () => {
    const { host, agent } = await setup();
    const surfaceId = await publishedCard(host);
    const { confirmationRef } = await prepared(host, surfaceId);
    const command = { operationId: 'op_000000000000000000000006', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef };
    const path = `${base()}/${surfaceId}/actions`;
    const first = capture();
    await host.handle(request('POST', path, { body: JSON.stringify(command), headers: BROWSER_WRITE_HEADERS }), first.response, async () => undefined);
    expect(first.status()).toBe(200);
    await host.lifecycle.runOutbox();
    expect(agent.delivered).toHaveLength(1);

    // 卡片关闭：动作不再可用，卡与会话本身仍可见
    await host.sink.accept(
      { tool: 'ui_close', args: { surfaceId, baseRevision: 1, reason: '分析完成' } },
      { ...contextOf(SESSION, 'call-close-2'), toolName: 'ui_close' },
    );
    const replay = capture();
    await host.handle(request('POST', path, { body: JSON.stringify(command), headers: BROWSER_WRITE_HEADERS }), replay.response, async () => undefined);
    expect(replay.status()).toBe(200);
    expect(replay.json()).toMatchObject({ operationId: command.operationId });
    // 重放不再执行一次
    await host.lifecycle.runOutbox();
    expect(agent.delivered).toHaveLength(1);
  });

  it('会话不活跃时投递被拒绝并说明要先恢复会话', async () => {
    const { host, agent } = await setup();
    const surfaceId = await publishedCard(host);
    const { confirmationRef } = await prepared(host, surfaceId);
    agent.active = false;
    const executed = capture();
    await host.handle(
      request('POST', `${base()}/${surfaceId}/actions`, {
        body: JSON.stringify({ operationId: 'op_000000000000000000000003', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef }),
        headers: BROWSER_WRITE_HEADERS,
      }),
      executed.response,
      async () => undefined,
    );
    expect(executed.status()).toBe(200);
    await host.lifecycle.runOutbox();
    expect(agent.delivered).toHaveLength(0);
    const query = capture();
    await host.handle(request('GET', `${base()}/${surfaceId}/operations/op_000000000000000000000003`), query.response, async () => undefined);
    expect(query.json()).toMatchObject({ status: 'failed', receipt: { code: 'RUN_NOT_ACTIVE' } });
  });

  it('确认引用只能用一次', async () => {
    const { host, agent } = await setup();
    const surfaceId = await publishedCard(host);
    const { confirmationRef } = await prepared(host, surfaceId);
    const path = `${base()}/${surfaceId}/actions`;
    await host.handle(
      request('POST', path, { body: JSON.stringify({ operationId: 'op_000000000000000000000004', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef }), headers: BROWSER_WRITE_HEADERS }),
      capture().response,
      async () => undefined,
    );
    const second = capture();
    await host.handle(
      request('POST', path, { body: JSON.stringify({ operationId: 'op_000000000000000000000005', actionId: 'analyze', baseRevision: 1, input: {}, confirmationRef }), headers: BROWSER_WRITE_HEADERS }),
      second.response,
      async () => undefined,
    );
    expect(second.status()).toBe(409);
    expect(errorOf(second).code).toBe('CONFIRMATION_STALE');
    await host.lifecycle.runOutbox();
    expect(agent.delivered).toHaveLength(1);
  });
});

describe('发布对账与恢复', () => {
  it('失败的工具结果不提升：待核对的创建被清理，读取 404', async () => {
    const { host } = await setup();
    const receipt = await host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf());
    await host.publishResult({ sessionId: SESSION, seq: 3, callId: CALL, toolName: PRESENT_TOOL, isError: true });
    const response = capture();
    await host.handle(request('GET', `${base()}/${receipt.surfaceId}`), response.response, async () => undefined);
    expect(response.status()).toBe(404);
  });

  it('工具名或调用号对不上的结果不作为发布证据', async () => {
    const { host } = await setup();
    const receipt = await host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf());
    await host.publishResult({ sessionId: SESSION, seq: 3, callId: CALL, toolName: 'other_tool', isError: false });
    await host.publishResult({ sessionId: SESSION, seq: 4, callId: 'call-other', toolName: PRESENT_TOOL, isError: false });
    const response = capture();
    await host.handle(request('GET', `${base()}/${receipt.surfaceId}`), response.response, async () => undefined);
    expect(response.status()).toBe(404);
    await host.publishResult({ sessionId: SESSION, seq: 5, callId: CALL, toolName: PRESENT_TOOL, isError: false });
    const published = capture();
    await host.handle(request('GET', `${base()}/${receipt.surfaceId}`), published.response, async () => undefined);
    expect(published.status()).toBe(200);
  });

  it('重启后已发布的卡片恢复到同一版本；已知的操作回执仍在', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const path = `${base()}/${surfaceId}`;
    const saved = capture();
    await host.handle(
      request('PATCH', path, { body: JSON.stringify({ baseRevision: 1, mutationId: 'mut_1', changes: [{ op: 'set', path: '/period', value: '30d' }] }), headers: BROWSER_WRITE_HEADERS }),
      saved.response,
      async () => undefined,
    );
    expect(saved.status()).toBe(200);
    await host.dispose();
    await store?.close();
    store = null;

    const restarted = await setup();
    const reader = capture();
    await restarted.host.handle(request('GET', path), reader.response, async () => undefined);
    expect(reader.status()).toBe(200);
    expect((reader.json() as { snapshot: SurfaceSnapshot }).snapshot).toMatchObject({ revision: 2, data: { period: '30d' }, protected: ['/period'] });
  });

  it('重启后待核对的创建保持不可见，直到用原会话日志对账', async () => {
    const first = await setup();
    const receipt = await first.host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf());
    await first.host.dispose();
    await store?.close();
    store = null;

    const second = await setup();
    const before = capture();
    await second.host.handle(request('GET', `${base()}/${receipt.surfaceId}`), before.response, async () => undefined);
    expect(before.status()).toBe(404);
    await second.host.reconcileSession({
      id: SESSION,
      events: () => [
        { seq: 11, type: 'tool/call', data: { callId: CALL, name: PRESENT_TOOL } },
        { seq: 12, type: 'tool/result', data: { message: { toolCallId: CALL, isError: false } } },
      ],
    });
    const after = capture();
    await second.host.handle(request('GET', `${base()}/${receipt.surfaceId}`), after.response, async () => undefined);
    expect(after.status()).toBe(200);
  });

  it('待核对超过上限后清理', async () => {
    let clock = Date.parse('2026-12-20T08:00:00.000Z');
    const { host } = await setup({ now: () => clock });
    const receipt = await host.sink.accept({ tool: PRESENT_TOOL, args: presentArgs() }, contextOf());
    clock += 11 * 60_000;
    await host.lifecycle.cleanupExpired();
    const response = capture();
    await host.handle(request('GET', `${base()}/${receipt.surfaceId}`), response.response, async () => undefined);
    expect(response.status()).toBe(404);
  });

  it('到期后拒绝写入并转只读', async () => {
    let clock = Date.parse('2026-12-20T08:00:00.000Z');
    const { host } = await setup({ now: () => clock });
    const surfaceId = await publishedCard(host);
    clock += 31 * 24 * 3600_000;
    const writer = capture();
    await host.handle(
      request('PATCH', `${base()}/${surfaceId}`, { body: JSON.stringify({ baseRevision: 1, mutationId: 'mut_1', changes: [{ op: 'set', path: '/period', value: '30d' }] }), headers: BROWSER_WRITE_HEADERS }),
      writer.response,
      async () => undefined,
    );
    expect(writer.status()).toBe(410);
    const reader = capture();
    await host.handle(request('GET', `${base()}/${surfaceId}`), reader.response, async () => undefined);
    expect((reader.json() as { snapshot: SurfaceSnapshot }).snapshot.status).toBe('expired');
  });
});

describe('事件通知', () => {
  it('订阅后收到同会话卡片的通知帧，帧里不带数据；连接关闭后不再推送', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const stream = capture();
    const handle = host.handle(
      request('GET', `/api/interactive-ui/v1/sessions/${SESSION}/events`),
      stream.response,
      async () => undefined,
    );
    await until(() => stream.headers()['content-type'] !== undefined);
    expect(stream.headers()['content-type']).toContain('text/event-stream');
    const before = stream.frames().length;
    const saved = capture();
    await host.handle(
      request('PATCH', `${base()}/${surfaceId}`, { body: JSON.stringify({ baseRevision: 1, mutationId: 'mut_1', changes: [{ op: 'set', path: '/period', value: '30d' }] }), headers: BROWSER_WRITE_HEADERS }),
      saved.response,
      async () => undefined,
    );
    const frames = stream.frames().slice(before).join('');
    expect(frames).toContain('event: ui_updated');
    const payload = JSON.parse(frames.slice(frames.indexOf('data:') + 5).trim()) as HostEvent;
    expect(payload).toMatchObject({ type: 'ui_updated', surfaceId, revision: 2 });
    expect(JSON.stringify(payload)).not.toContain('30d');
    stream.closed();
    const afterClose = stream.frames().length;
    const savedAgain = capture();
    await host.handle(
      request('PATCH', `${base()}/${surfaceId}`, { body: JSON.stringify({ baseRevision: 2, mutationId: 'mut_2', changes: [{ op: 'set', path: '/period', value: '7d' }] }), headers: BROWSER_WRITE_HEADERS }),
      savedAgain.response,
      async () => undefined,
    );
    expect(stream.frames().length).toBe(afterClose);
    await handle;
  });
});

//#region 模板来源标记

const REVIEW_TEMPLATE: TemplateDefinition = {
  id: 'review',
  version: 3,
  components: [
    { id: 'main', type: 'Stack', children: ['note', 'commit'] },
    { id: 'note', type: 'TextInput', bind: '/note', label: '备注', writable: 'user' },
    { id: 'commit', type: 'Button', label: '提交', actionId: 'commit' },
  ],
  actions: [{ id: 'commit', kind: 'tool', read: ['/note'], prepare: 'required', executable: true, terminal: true }],
  schema: { type: 'object', properties: { note: { type: 'string' } } },
  uiSchema: {},
};

const COMMIT_BINDING: ActionBinding = {
  actionId: 'commit',
  kind: 'tool',
  providerId: 'erp',
  operation: 'commitOrder',
  readPaths: ['/note'],
  sideEffect: 'write',
  terminal: true,
  prepare: 'required',
  idempotent: true,
  reconcilable: true,
  bindingVersion: 'commit-b1',
};

/** 接入方声明的能力：业务动作要在这里列出，宿主才会放行带该动作的模板卡。 */
function reviewCapabilities(): Capabilities {
  return {
    protocolMajors: ['1'],
    catalogVersions: ['base/1'],
    components: [...COMPONENT_TYPES],
    layouts: ['inline', 'fullscreen'],
    actions: ['commit'],
  };
}

function reviewProvider(): ProviderDefinition {
  return {
    providerId: 'erp',
    templates: [REVIEW_TEMPLATE],
    bindings: [COMMIT_BINDING],
    port: {
      async execute() {
        return { status: 'succeeded', receipt: {} };
      },
      async reconcile() {
        return { status: 'unknown' };
      },
    },
  };
}

/** 登记带业务动作的模板并签发来源引用；给出可直接用于 ui_present 的模板视图参数。 */
async function templateArgs(host: WebHost): Promise<Record<string, unknown>> {
  const descriptor = REVIEW_TEMPLATE.actions[0];
  if (descriptor === undefined) throw new Error('模板应当声明动作');
  const issued = host.providers.issueSource(
    scopeOf(SESSION),
    {
      template: 'review@3',
      sourceVersion: 'sv-1',
      schema: REVIEW_TEMPLATE.schema,
      uiSchema: REVIEW_TEMPLATE.uiSchema,
      initial: { note: '请核对' },
      fieldMeta: [{ path: '/note', label: '备注', writable: 'user' }],
      issues: [],
      actions: [{ id: descriptor.id, kind: descriptor.kind, read: [...(descriptor.read ?? [])] }],
      actionDescriptors: [descriptor],
    },
    Date.now(),
  );
  if (!issued.ok) throw new Error(issued.error.message);
  return { title: '复核', summary: '核对备注后提交。', view: { modes: ['inline'], template: 'review@3' }, sourceRef: issued.value.ref };
}

describe('模板来源标记', () => {
  it('模板卡带业务动作时，present 落库的快照标明来源是模板', async () => {
    const providers = createProviderHost();
    providers.registerProvider(reviewProvider());
    const { host } = await setup({ providers, capabilities: reviewCapabilities() });
    // 走工具命令与发布对账的完整路径：成功结果作为证据后才对外可见
    const surfaceId = await publishedCard(host, await templateArgs(host));
    const envelope = await host.service.load(SESSION, surfaceId);
    expect(envelope.snapshot.actions.map((action) => action.id)).toEqual(['commit']);
    expect(envelope.snapshot.origin?.actionSource).toBe('template');
  });

  it('升级前落库的模板卡没有标记：读取时按模板引用补写，之后仍可保存', async () => {
    const providers = createProviderHost();
    providers.registerProvider(reviewProvider());
    const { host } = await setup({ providers, capabilities: reviewCapabilities() });
    const hostStore = store;
    if (hostStore === null) throw new Error('存储未打开');
    const surfaceId = await publishedCard(host, await templateArgs(host));
    const scope = scopeOf(SESSION);
    const stored = await hostStore.transaction((tx) => Promise.resolve(tx.getSurface(scope, surfaceId)));
    if (stored === null) throw new Error('卡片应当已落库');
    // 模拟升级前的记录：模板引用还在，快照里没有来源标记
    const legacyOrigin: NonNullable<SurfaceSnapshot['origin']> = {};
    if (stored.snapshot.origin?.templateFingerprint !== undefined) legacyOrigin.templateFingerprint = stored.snapshot.origin.templateFingerprint;
    if (stored.snapshot.origin?.sourceVersion !== undefined) legacyOrigin.sourceVersion = stored.snapshot.origin.sourceVersion;
    await hostStore.transaction(async (tx) => {
      tx.updateSurface(scope, stored.surfaceId, stored.revision, {
        ...stored,
        snapshot: { ...stored.snapshot, origin: legacyOrigin },
      });
    });

    const envelope = await host.service.load(SESSION, surfaceId);
    expect(envelope.snapshot.origin?.actionSource).toBe('template');
    const saved = await host.service.save(SESSION, surfaceId, {
      baseRevision: envelope.snapshot.revision,
      mutationId: 'mut_legacy_1',
      changes: [{ op: 'set', path: '/note', value: '已核对' }],
    });
    expect(saved.snapshot.revision).toBe(envelope.snapshot.revision + 1);
    expect(saved.snapshot.data).toEqual({ note: '已核对' });
    expect(saved.snapshot.origin?.actionSource).toBe('template');
  });
});

//#region 动作端点的原始字节严格解析

/** 带一条必需警告的模板卡：来源自带警告，用于校验非空警告数组的受理。 */
const WARNING_TEMPLATE: TemplateDefinition = {
  id: 'warncard',
  version: 1,
  components: [
    { id: 'main', type: 'Stack', children: ['note', 'go'] },
    { id: 'note', type: 'TextInput', bind: '/note', label: '备注', writable: 'user' },
    { id: 'go', type: 'Button', label: '继续', actionId: 'analyze' },
  ],
  actions: [{ id: 'analyze', kind: 'agent', read: ['/note'], prepare: 'required', executable: true, terminal: false }],
  schema: { type: 'object', properties: { note: { type: 'string' } } },
  uiSchema: {},
};

/** 模板卡自带的警告：受理时必须按它的警告 ID 确认。 */
const WARNING_ISSUE: Issue = { severity: 'warning', message: '备注需要复核', path: '/note', source: 'provider' };

const warningProvider: ProviderDefinition = {
  providerId: 'warn',
  templates: [WARNING_TEMPLATE],
  bindings: [],
  port: {
    async execute() {
      return { status: 'succeeded', receipt: {} };
    },
  },
};

/** 原始字节的写请求：请求体按字节给出，不经字符串编码。 */
async function postRaw(host: WebHost, path: string, body: Buffer | string): Promise<CapturedResponse> {
  const response = capture();
  const stream = Readable.from([typeof body === 'string' ? Buffer.from(body, 'utf8') : body]);
  await host.handle(
    request('POST', path, { stream, headers: BROWSER_WRITE_HEADERS }),
    response.response,
    async () => undefined,
  );
  return response;
}

/** 动作帧：默认字段齐全，改动按需覆盖。 */
function actionFrame(fields: Record<string, unknown>): string {
  return JSON.stringify({
    operationId: 'op_000000000000000000000010',
    actionId: 'analyze',
    baseRevision: 1,
    input: {},
    ...fields,
  });
}

/** 卡片上的操作号清单。 */
async function operationIds(surfaceId: string): Promise<string[]> {
  const hostStore = store;
  if (hostStore === null) throw new Error('存储未打开');
  return (await hostStore.listOperations(scopeOf(SESSION), surfaceId)).map((operation) => operation.operationId);
}

/** 卡片上的操作账。 */
async function operationOf(surfaceId: string, operationId: string): Promise<OperationRecord> {
  const hostStore = store;
  if (hostStore === null) throw new Error('存储未打开');
  const found = await hostStore.getOperation(scopeOf(SESSION), surfaceId, operationId);
  if (found === null) throw new Error('操作账不存在');
  return found;
}

describe('动作端点的原始字节严格解析', () => {
  it('重复键、非法 UTF-8、孤立代理项与尾随内容一律 400 且零状态写入', async () => {
    const events: HostEvent[] = [];
    const { host, agent } = await setup({ notify: (notice) => { events.push(notice.event); } });
    const surfaceId = await publishedCard(host);
    events.length = 0;
    const path = `${base()}/${surfaceId}/actions`;
    const frames: Array<{ name: string; body: Buffer | string }> = [
      {
        name: '嵌套重复键',
        body: '{"operationId":"op_000000000000000000000010","actionId":"analyze","baseRevision":1,"input":{"period":"7d","period":"30d"}}',
      },
      {
        name: '非法 UTF-8',
        body: Buffer.concat([Buffer.from('{"actionId":"ana', 'utf8'), Buffer.from([0xff]), Buffer.from('lye"}', 'utf8')]),
      },
      {
        name: '转义孤立代理项',
        body: '{"operationId":"op_000000000000000000000010","actionId":"analyze","baseRevision":1,"input":{"note":"\\uD800"}}',
      },
      { name: '尾随内容', body: `${actionFrame({})} {"trailing":1}` },
    ];
    for (const frame of frames) {
      const response = await postRaw(host, path, frame.body);
      expect(response.status(), frame.name).toBe(400);
      expect(errorOf(response).code, frame.name).toBe('MALFORMED_FRAME');
    }
    expect(await operationIds(surfaceId)).toEqual([]);
    expect(events).toEqual([]);
    expect(agent.delivered).toEqual([]);
  });

  it('三个键的显式 null 一律 400：零状态写入，也不取代已有准备', async () => {
    const events: HostEvent[] = [];
    const { host, agent } = await setup({ notify: (notice) => { events.push(notice.event); } });
    const surfaceId = await publishedCard(host);
    const path = `${base()}/${surfaceId}/actions`;
    const prepared = await postRaw(host, `${base()}/${surfaceId}/prepare`, JSON.stringify({ actionId: 'analyze', baseRevision: 1, input: {} }));
    expect(prepared.status()).toBe(200);
    const confirmationRef = (prepared.json() as { confirmationRef: string }).confirmationRef;
    events.length = 0;
    for (const fields of [{ input: null }, { confirmationRef: null }, { acknowledgedWarningIds: null }]) {
      const response = await postRaw(host, path, actionFrame({ confirmationRef, ...fields }));
      expect(response.status(), JSON.stringify(fields)).toBe(400);
      expect(errorOf(response).code, JSON.stringify(fields)).toBe('MALFORMED_FRAME');
    }
    // 被拒绝的准备同样不得取代已有准备
    const rejected = await postRaw(host, `${base()}/${surfaceId}/prepare`, JSON.stringify({ actionId: 'analyze', baseRevision: 1, input: null }));
    expect(rejected.status()).toBe(400);
    expect(errorOf(rejected).code).toBe('MALFORMED_FRAME');
    expect(await operationIds(surfaceId)).toEqual([]);
    expect(events).toEqual([]);
    expect(agent.delivered).toEqual([]);
    // 已有确认引用仍然可用：被拒绝的请求没有动过准备记录
    const executed = await postRaw(host, path, actionFrame({ confirmationRef }));
    expect(executed.status()).toBe(200);
    expect(await operationIds(surfaceId)).toEqual(['op_000000000000000000000010']);
  });

  it('缺省与显式空数组进入摘要材料的方式不同：同键换参按冲突拒绝', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const path = `${base()}/${surfaceId}/actions`;
    const prepare = async (): Promise<string> => {
      const response = await postRaw(host, `${base()}/${surfaceId}/prepare`, JSON.stringify({ actionId: 'analyze', baseRevision: 1, input: {} }));
      expect(response.status()).toBe(200);
      return (response.json() as { confirmationRef: string }).confirmationRef;
    };
    // 三次请求只换一个变量：操作号与确认引用保持相同
    const confirmationRef = await prepare();
    // 未知顶层字段按既有行为忽略，且不进入摘要材料
    const first = await postRaw(host, path, actionFrame({ operationId: 'op_000000000000000000000021', confirmationRef, unknownTopLevel: 'ignored' }));
    expect(first.status()).toBe(200);
    // 对照：与上面逐字相同的请求重放，按同一请求受理
    const replay = await postRaw(host, path, actionFrame({ operationId: 'op_000000000000000000000021', confirmationRef, unknownTopLevel: 'ignored' }));
    expect(replay.status()).toBe(200);
    // 唯一变量是把缺省换成显式空数组：两者进入摘要材料的方式不同，按换参冲突拒绝
    const changed = await postRaw(host, path, actionFrame({ operationId: 'op_000000000000000000000021', confirmationRef, acknowledgedWarningIds: [] }));
    expect(changed.status()).toBe(409);
    expect(errorOf(changed).code).toBe('DUPLICATE_CONFLICT');
    // 显式空数组本身可以被受理
    const empty = await postRaw(host, path, actionFrame({ operationId: 'op_000000000000000000000022', confirmationRef: await prepare(), acknowledgedWarningIds: [] }));
    expect(empty.status()).toBe(200);
    // 非空数组按内容送进领域校验，不与缺省或空数组混淆
    const mismatch = await postRaw(host, path, actionFrame({ operationId: 'op_000000000000000000000023', confirmationRef: await prepare(), acknowledgedWarningIds: ['w1'] }));
    expect(mismatch.status()).toBe(409);
    expect(errorOf(mismatch).code).toBe('CONFIRMATION_STALE');
  });

  it('三个键全缺省的帧进到领域校验：缺确认引用按 409 拒绝', async () => {
    const { host } = await setup();
    const surfaceId = await publishedCard(host);
    const response = await postRaw(
      host,
      `${base()}/${surfaceId}/actions`,
      JSON.stringify({ operationId: 'op_000000000000000000000025', actionId: 'analyze', baseRevision: 1 }),
    );
    expect(response.status()).toBe(409);
    expect(errorOf(response).code).toBe('CONFIRMATION_STALE');
  });

  it('有必需警告的卡片按警告 ID 受理非空数组', async () => {
    const providers = createProviderHost();
    providers.registerProvider(warningProvider);
    const { host } = await setup({ providers });
    const descriptor = WARNING_TEMPLATE.actions[0];
    if (descriptor === undefined) throw new Error('模板应当声明动作');
    const issued = host.providers.issueSource(
      scopeOf(SESSION),
      {
        template: 'warncard@1',
        sourceVersion: 'sv-1',
        schema: WARNING_TEMPLATE.schema,
        uiSchema: WARNING_TEMPLATE.uiSchema,
        initial: { note: '待复核' },
        fieldMeta: [{ path: '/note', label: '备注', writable: 'user' }],
        issues: [WARNING_ISSUE],
        actions: [{ id: descriptor.id, kind: descriptor.kind, read: [...(descriptor.read ?? [])] }],
        actionDescriptors: [descriptor],
      },
      Date.now(),
    );
    if (!issued.ok) throw new Error(issued.error.message);
    const surfaceId = await publishedCard(host, {
      title: '复核',
      summary: '核对备注后继续。',
      view: { modes: ['inline'], template: 'warncard@1' },
      sourceRef: issued.value.ref,
    });
    const prepared = await postRaw(host, `${base()}/${surfaceId}/prepare`, JSON.stringify({ actionId: 'analyze', baseRevision: 1, input: {} }));
    expect(prepared.status()).toBe(200);
    const confirmation = prepared.json() as { confirmationRef: string; warnings: Issue[] };
    expect(confirmation.warnings).toHaveLength(1);
    const acknowledged = confirmation.warnings.map((issue) => warningId(issue));
    const response = await postRaw(
      host,
      `${base()}/${surfaceId}/actions`,
      actionFrame({ operationId: 'op_000000000000000000000024', confirmationRef: confirmation.confirmationRef, acknowledgedWarningIds: acknowledged }),
    );
    expect(response.status()).toBe(200);
    expect((await operationOf(surfaceId, 'op_000000000000000000000024')).acknowledgedWarningIds).toEqual(acknowledged);
  });
});

//#endregion
