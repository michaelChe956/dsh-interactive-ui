/**
 * 客户端纯逻辑的行为级验收：正文节点的发布与刷新、经 HTTP 的宿主端口、事件流帧的解析。
 */
import { describe, expect, it } from 'vitest';
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client';
import {
  createHttpHostPort,
  NODE_KIND,
  parseEventFrames,
  PortError,
  createSurfaceDefinition,
  surfaceMetaOf,
  type SurfaceNodeData,
} from '../src/client/model.js';

type Event = SessionEventLike;

function callEvent(seq: number, callId: string, name: string): Event {
  return { type: 'tool/call', seq, time: 0, data: { turn: 1, step: 1, callId, name, arguments: '{}' } } as unknown as Event;
}

function resultEvent(seq: number, callId: string, meta: Record<string, unknown> | undefined, isError = false): Event {
  return {
    type: 'tool/result',
    seq,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: { toolCallId: callId, content: [], ...(isError ? { isError: true } : {}) },
      ...(meta === undefined ? {} : { meta }),
    },
  } as unknown as Event;
}

const PRESENT = { iui: 'iui/1.0', kind: 'present', surfaceId: 'sf_1', revision: 1, anchorCallId: 'c1' };
const UPDATE = { iui: 'iui/1.0', kind: 'update', surfaceId: 'sf_1', revision: 4, anchorCallId: 'c1' };

interface TestContext {
  readonly key: string;
  readonly kind: string;
  readonly id: string;
  readonly matches: readonly { readonly event: Event; readonly role: 'start' | 'update'; readonly location: { readonly kind: 'turn'; readonly turn: number } }[];
  readonly start: { readonly event: Event; readonly role: 'start' | 'update'; readonly location: { readonly kind: 'turn'; readonly turn: number } } | undefined;
  readonly state: unknown;
}

type Definition = ReturnType<typeof createSurfaceDefinition>;

/** 模拟会话引擎：按序把事件交给定义，Context 里带着到目前为止的全部匹配。 */
function* run(
  events: readonly Event[],
  definition: Definition = createSurfaceDefinition(),
): Generator<{ context: TestContext; node: ReturnType<Definition['buildViewNode']> }> {
  const matches: TestContext['matches'][number][] = [];
  let state: unknown;
  for (const event of events) {
    const matched = definition.match(event);
    if (matched === null || matched.id !== 'c1') continue;
    const item = { event, role: matched.role, location: { kind: 'turn' as const, turn: 1 } };
    matches.push(item);
    const context: TestContext = { key: `${NODE_KIND}:c1`, kind: NODE_KIND, id: 'c1', matches, start: matches[0], state };
    const reducer = state === undefined && matched.role === 'start' ? definition.start : definition.update;
    state = reducer(context as never, item as never);
    yield { context: { ...context, state }, node: definition.buildViewNode({ ...context, state } as never) };
  }
}

function lastNode(events: readonly Event[]): SurfaceNodeData | null {
  let node: ReturnType<Definition['buildViewNode']> = null;
  for (const step of run(events)) node = step.node;
  return node === null ? null : (node.data as SurfaceNodeData);
}

describe('卡片 meta 的识别', () => {
  it('只认宿主写入的标记与完整字段', () => {
    expect(surfaceMetaOf(resultEvent(2, 'c1', PRESENT))).toEqual({ kind: 'present', surfaceId: 'sf_1', revision: 1, anchorCallId: 'c1' });
    expect(surfaceMetaOf(resultEvent(2, 'c1', { ...PRESENT, iui: 'iui/2.0' }))).toBeNull();
    expect(surfaceMetaOf(resultEvent(2, 'c1', { ...PRESENT, revision: '1' }))).toBeNull();
    expect(surfaceMetaOf(resultEvent(2, 'c1', { ...PRESENT, kind: 'patch' }))).toBeNull();
    expect(surfaceMetaOf(resultEvent(2, 'c1', undefined))).toBeNull();
    expect(surfaceMetaOf(callEvent(1, 'c1', 'ui_present'))).toBeNull();
  });
});

describe('会话正文节点', () => {
  it('成功的 ui_present 结果发布卡片，载荷只含定位与版本', () => {
    const node = lastNode([callEvent(1, 'c1', 'ui_present'), resultEvent(2, 'c1', PRESENT)]);
    expect(node).toEqual({ surfaceId: 'sf_1', anchorCallId: 'c1', revision: 1, callSeq: 2, refresh: 0 });
  });

  it('工具调用本身不产生节点；名称不在已见窗口里时只凭宿主 meta 发布', () => {
    expect([...run([callEvent(1, 'c1', 'ui_present'), callEvent(2, 'c2', 'ui_update')])]).toEqual([]);
    expect(lastNode([resultEvent(2, 'c1', PRESENT)])?.surfaceId).toBe('sf_1');
  });

  it('名称证据与 meta 对不上时不发布', () => {
    expect(lastNode([callEvent(1, 'c1', 'read_file'), resultEvent(2, 'c1', PRESENT)])).toBeNull();
  });

  it('失败的创建结果不发布，失败的更新不刷新', () => {
    expect(lastNode([callEvent(1, 'c1', 'ui_present'), resultEvent(2, 'c1', PRESENT, true)])).toBeNull();
    const node = lastNode([
      callEvent(1, 'c1', 'ui_present'),
      resultEvent(2, 'c1', PRESENT),
      callEvent(3, 'c2', 'ui_update'),
      resultEvent(4, 'c2', { ...UPDATE, anchorCallId: 'c1' }, true),
    ]);
    expect(node?.refresh).toBe(0);
  });

  it('更新与关闭的成功结果只推进版本与刷新计数', () => {
    const node = lastNode([
      callEvent(1, 'c1', 'ui_present'),
      resultEvent(2, 'c1', PRESENT),
      callEvent(3, 'c2', 'ui_update'),
      resultEvent(4, 'c2', UPDATE),
    ]);
    expect(node).toEqual({ surfaceId: 'sf_1', anchorCallId: 'c1', revision: 4, callSeq: 2, refresh: 1 });
  });

  it('同一创建结果重放不改变已发布的状态', () => {
    const node = lastNode([callEvent(1, 'c1', 'ui_present'), resultEvent(2, 'c1', PRESENT), resultEvent(2, 'c1', PRESENT)]);
    expect(node?.refresh).toBe(0);
  });

  it('没有 meta 的结果、其他工具的调用与用户消息不进入本节点', () => {
    const definition = createSurfaceDefinition();
    expect(definition.match(callEvent(1, 'c9', 'read_file'))).toBeNull();
    expect(definition.match(callEvent(1, 'c1', 'ui_present'))).toBeNull();
    expect(definition.match(resultEvent(2, 'c1', undefined))).toBeNull();
    expect(definition.match({ type: 'user/message', seq: 3, time: 0, data: {} } as unknown as Event)).toBeNull();
  });
});

//#region 经 HTTP 的宿主端口

interface Captured {
  readonly url: string;
  readonly init: RequestInit;
}

function fakeFetch(respond: (captured: Captured) => Response | never): { fetch: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetcher = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const captured: Captured = { url: String(input), init: init ?? {} };
    calls.push(captured);
    return respond(captured);
  }) as unknown as typeof fetch;
  return { fetch: fetcher, calls };
}

const SNAPSHOT = { protocol: 'iui/1.0', catalog: 'base/1', surfaceId: 'sf_1', revision: 3 };
const ENVELOPE = { snapshot: SNAPSHOT, initialData: { note: 'a' }, capabilities: {}, ruleVersion: 'inline-1' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('经 HTTP 的宿主端口', () => {
  it('默认浏览器 fetch 按全局 receiver 调用，未显式注入 fetch 时仍能取回信封', async () => {
    const original = globalThis.fetch;
    let receiver: unknown;
    globalThis.fetch = function (this: unknown, _input: Parameters<typeof fetch>[0], _init?: RequestInit): Promise<Response> {
      receiver = this;
      return Promise.resolve(json(ENVELOPE));
    } as typeof fetch;
    try {
      const port = createHttpHostPort({ sessionId: 's1' });
      await port.envelope('sf_1');
      expect(receiver).toBe(globalThis);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('读取卡片信封：路径带当前会话，写请求带防伪头与同源凭据', async () => {
    const http = fakeFetch(() => json(ENVELOPE));
    const port = createHttpHostPort({ sessionId: 's/1', fetch: http.fetch });
    expect(await port.envelope('sf_1', 'c1')).toEqual(ENVELOPE);
    expect(await port.load('sf_1')).toEqual(SNAPSHOT);
    expect(http.calls.map((call) => `${call.init.method} ${call.url}`)).toEqual([
      'GET /api/interactive-ui/v1/sessions/s%2F1/surfaces/sf_1?call=c1',
      'GET /api/interactive-ui/v1/sessions/s%2F1/surfaces/sf_1',
    ]);
    expect(http.calls[0]?.init.credentials).toBe('same-origin');
  });

  it('保存、准备与执行分别打到对应路由，执行带上操作号与确认引用', async () => {
    const http = fakeFetch(() => json(ENVELOPE));
    const port = createHttpHostPort({ sessionId: 's1', fetch: http.fetch });
    const mutation = { baseRevision: 3, mutationId: 'm1', changes: [{ path: '/note', value: 'b' }] };
    await port.save('sf_1', mutation as never);
    await port.dispatch('sf_1', { phase: 'prepare', actionId: 'analyze', baseRevision: 3 });
    await port.dispatch('sf_1', { phase: 'execute', actionId: 'analyze', baseRevision: 3, operationId: 'op_1', confirmationRef: 'cf_1' });
    expect(http.calls.map((call) => `${call.init.method} ${call.url}`)).toEqual([
      'PATCH /api/interactive-ui/v1/sessions/s1/surfaces/sf_1',
      'POST /api/interactive-ui/v1/sessions/s1/surfaces/sf_1/prepare',
      'POST /api/interactive-ui/v1/sessions/s1/surfaces/sf_1/actions',
    ]);
    for (const call of http.calls) {
      expect((call.init.headers as Record<string, string>)['x-iui']).toBe('1');
      expect((call.init.headers as Record<string, string>)['content-type']).toBe('application/json');
    }
    expect(JSON.parse(String(http.calls[2]?.init.body))).toEqual({
      actionId: 'analyze',
      baseRevision: 3,
      input: {},
      operationId: 'op_1',
      confirmationRef: 'cf_1',
    });
  });

  it('宿主的逻辑错误原样带码抛出；宿主不可达与应答不合形状按宿主不可用处理', async () => {
    const denied = createHttpHostPort({
      sessionId: 's1',
      fetch: fakeFetch(() => json({ error: { code: 'ACCESS_DENIED', message: '卡片不存在', detail: 'not_found' } }, 404)).fetch,
    });
    await expect(denied.load('sf_x')).rejects.toMatchObject({ name: 'PortError', code: 'ACCESS_DENIED', message: '卡片不存在' });

    const offline = createHttpHostPort({
      sessionId: 's1',
      fetch: fakeFetch(() => {
        throw new TypeError('fetch failed');
      }).fetch,
    });
    await expect(offline.load('sf_1')).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' });

    const malformed = createHttpHostPort({ sessionId: 's1', fetch: fakeFetch(() => json({ hello: 1 })).fetch });
    await expect(malformed.envelope('sf_1')).rejects.toBeInstanceOf(PortError);
  });

  it('事件流按空行分帧，坏帧丢弃，半帧留到下一次', () => {
    const closed = `data: ${JSON.stringify({ type: 'ui_closed', surfaceId: 'sf_1', revision: 6 })}\n\n`;
    const stream = `: connected\n\nevent: ui_updated\ndata: ${JSON.stringify({ type: 'ui_updated', surfaceId: 'sf_1', revision: 5 })}\n\ndata: {broken\n\ndata: {"type":"ui_updated","revision":5}\n\n${closed}`;
    // 在最后一帧中间截断：前半段只有一帧完整且合形状的事件
    const first = parseEventFrames(stream.slice(0, -8));
    expect(first.events).toEqual([{ type: 'ui_updated', surfaceId: 'sf_1', revision: 5 }]);
    const second = parseEventFrames(first.rest + stream.slice(-8));
    expect(second.events).toEqual([{ type: 'ui_closed', surfaceId: 'sf_1', revision: 6 }]);
  });
});
