/**
 * P08-A5 浏览器往返用例。
 *
 * 用按契约实现的假 Studio 服务跑通：卡片经会话事件流创建、保存、预检、提交回执，
 * 刷新后仍恢复最新版本且业务调用只发生一次；断开事件流后按游标续订，回执不重复投递。
 *
 * 网络往返全部经真实浏览器发起：REST 走页面内的 fetch，事件流走页面内的 EventSource。
 */
import { expect, test, type Page } from '@playwright/test';
import type { HostEvent } from '@iui/protocol';
import {
  createStudioHostPort,
  type StudioHostPort,
  type StudioTransport,
} from '../src/index.js';

const CONVERSATION_ID = 'conv_e2e_1';
const SURFACE_ID = 'sf_e2e1';
const EVENTS = ['ui_created', 'ui_updated', 'ui_closed', 'ui_operation'] as const;

/** 假服务地址：与配置里的 baseURL 一致（默认 5183，可用环境变量换端口）。 */
const SERVICE_BASE_URL = `http://127.0.0.1:${process.env['IUI_STUDIO_E2E_PORT'] ?? 5183}`;

/** 页面内发起 fetch 的传输：请求与响应都经浏览器网络栈。 */
function browserTransport(page: Page): StudioTransport {
  return async (request) => {
    const result = await page.evaluate(async (payload) => {
      const response = await fetch(payload.url, {
        method: payload.method,
        headers: payload.headers,
        ...(payload.body === undefined ? {} : { body: payload.body }),
      });
      return { status: response.status, text: await response.text() };
    }, {
      method: request.method,
      url: request.url,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
    });
    return {
      status: result.status,
      headers: { get: () => null },
      text: async () => result.text,
    };
  };
}

/** 在页面里订阅会话事件流，并把每一帧转交给 Node 侧。 */
async function subscribeFramesInPage(page: Page, conversationId: string): Promise<void> {
  await page.evaluate(
    ({ url, names }) => {
      const source = new EventSource(url);
      const windowRef = window as unknown as {
        __iuiSource?: EventSource;
        __iuiFrames?: number;
      };
      windowRef.__iuiSource = source;
      windowRef.__iuiFrames = 0;
      for (const name of names) {
        source.addEventListener(name, (event) => {
          const message = event as MessageEvent<string>;
          windowRef.__iuiFrames = (windowRef.__iuiFrames ?? 0) + 1;
          const bridge = (window as unknown as {
            __iuiFrame?: (type: string, data: string) => void;
          }).__iuiFrame;
          bridge?.(name, message.data);
        });
      }
    },
    {
      url: `/api/v1/conversations/${encodeURIComponent(conversationId)}/events/stream`,
      names: [...EVENTS],
    },
  );
}

/** 等待条件成立；返回 false 表示超时。 */
async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return true;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 50);
    await promise;
  }
  return false;
}

/** 假服务端的可观察状态。 */
interface FakeState {
  businessCalls: number;
  revision: number;
  receipts: Array<{ operation_id: string; status: string }>;
  frames: Array<{ id: string; event: string }>;
  lastEventIds: string[];
}

async function readFakeState(page: Page): Promise<FakeState> {
  return page.evaluate(async () => {
    const response = await fetch('/__state');
    const envelope = (await response.json()) as { data: FakeState };
    return envelope.data;
  });
}

/** 主路径：创建、保存、预检、提交、刷新恢复。 */
async function roundtripCase({ page }: { page: Page }): Promise<void> {
  test.setTimeout(60_000);
  const events: HostEvent[] = [];
  let deliver: ((event: string, data: unknown) => void) | undefined;
  await page.exposeFunction('__iuiFrame', (type: string, data: string) => {
    deliver?.(type, JSON.parse(data) as unknown);
  });

  const port: StudioHostPort = createStudioHostPort({
    transport: browserTransport(page),
    baseUrl: SERVICE_BASE_URL,
    conversationId: CONVERSATION_ID,
    subscribeFrames: (handler) => {
      deliver = handler;
      return () => {
        deliver = undefined;
      };
    },
  });
  port.subscribe((event) => events.push(event));

  await page.goto('/');
  await subscribeFramesInPage(page, CONVERSATION_ID);

  // 创建：事件流给出卡片锚点。
  await expect
    .poll(() => events.filter((event) => event.type === 'ui_created').length, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);

  const created = events.find((event) => event.type === 'ui_created');
  expect(created?.surfaceId).toBe(SURFACE_ID);

  // 读取快照。
  const snapshot = await port.load(SURFACE_ID);
  expect(snapshot.revision).toBe(1);
  expect(snapshot.status).toBe('open');

  // 保存：版本递增，宿主只返回获准字段时适配层取回完整快照。
  const saved = await port.save(SURFACE_ID, {
    baseRevision: snapshot.revision,
    mutationId: 'mut_e2e_1',
    changes: [{ op: 'set', path: '/period', value: '30d' }],
  });
  expect(saved.revision).toBe(2);
  expect(saved.data['period']).toBe('30d');

  // 预检：拿到短期确认引用。
  const confirmation = await port.dispatch(SURFACE_ID, {
    phase: 'prepare',
    actionId: 'analyze',
    baseRevision: saved.revision,
    input: {},
  });
  expect('confirmationRef' in confirmation ? confirmation.confirmationRef : null).toBe(
    'confirm_fake_1',
  );

  // 提交：业务调用只发生一次。
  const callsBefore = (await readFakeState(page)).businessCalls;
  const receipt = await port.dispatch(SURFACE_ID, {
    phase: 'execute',
    actionId: 'analyze',
    baseRevision: saved.revision,
    operationId: 'op_e2e_1',
    input: {},
    confirmationRef: 'confirm_fake_1',
  });
  expect('operationId' in receipt ? receipt.operationId : null).toBe('op_e2e_1');
  expect('status' in receipt ? receipt.status : null).toBe('succeeded');

  await expect.poll(async () => (await readFakeState(page)).businessCalls).toBe(callsBefore + 1);

  // 回执事件到达订阅者。
  await expect
    .poll(() => events.filter((event) => event.type === 'ui_operation').length, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);

  // 刷新：重新建端口后仍能恢复最新版本，回执在账上，业务调用不再增加。
  await page.reload();
  const reloadedPort = createStudioHostPort({
    transport: browserTransport(page),
    baseUrl: SERVICE_BASE_URL,
    conversationId: CONVERSATION_ID,
  });
  const restored = await reloadedPort.load(SURFACE_ID);
  expect(restored.revision).toBe(2);
  expect(restored.receipts?.some((item) => item.operationId === 'op_e2e_1')).toBe(true);
  expect((await readFakeState(page)).businessCalls).toBe(callsBefore + 1);

  const operation = await reloadedPort.getOperation(SURFACE_ID, 'op_e2e_1');
  expect(operation.status).toBe('succeeded');
  expect((await readFakeState(page)).businessCalls).toBe(callsBefore + 1);
}

/** 断流续订：重连按游标续订，回执不重复投递。 */
async function reconnectCase({ page }: { page: Page }): Promise<void> {
  test.setTimeout(60_000);
  const events: HostEvent[] = [];
  let deliver: ((event: string, data: unknown) => void) | undefined;
  await page.exposeFunction('__iuiFrame', (type: string, data: string) => {
    deliver?.(type, JSON.parse(data) as unknown);
  });

  const port: StudioHostPort = createStudioHostPort({
    transport: browserTransport(page),
    baseUrl: SERVICE_BASE_URL,
    conversationId: CONVERSATION_ID,
    subscribeFrames: (handler) => {
      deliver = handler;
      return () => {
        deliver = undefined;
      };
    },
  });
  port.subscribe((event) => events.push(event));

  await page.goto('/');
  await subscribeFramesInPage(page, CONVERSATION_ID);
  await expect
    .poll(() => events.filter((event) => event.type === 'ui_created').length, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);

  // 先产生一条操作回执，重连时服务端会重放最后一帧。
  const snapshot = await port.load(SURFACE_ID);
  const countReceipts = (operationId: string): number =>
    events.filter((event) => event.type === 'ui_operation' && event.operationId === operationId)
      .length;
  await port.dispatch(SURFACE_ID, {
    phase: 'execute',
    actionId: 'analyze',
    baseRevision: snapshot.revision,
    operationId: 'op_e2e_reconnect',
    input: {},
  });
  await expect.poll(() => countReceipts('op_e2e_reconnect'), { timeout: 15_000 }).toBe(1);

  // 断开事件流：EventSource 自动重连并带上 Last-Event-ID。
  const baseline = (await readFakeState(page)).lastEventIds.length;
  await page.evaluate(async () => {
    await fetch('/__disconnect');
  });
  await waitFor(
    async () =>
      (await readFakeState(page)).lastEventIds.slice(baseline).some((id) => id !== ''),
    20_000,
  );

  const state = await readFakeState(page);
  const resumed = state.lastEventIds.slice(baseline);
  expect(resumed.length).toBeGreaterThanOrEqual(1);
  expect(resumed.some((id) => id !== '')).toBe(true);

  // 重连后服务端重放了最后一帧，回执不得重复投递。
  await page.waitForTimeout(1_000);
  expect(countReceipts('op_e2e_reconnect')).toBe(1);
}

// 该文件由 Playwright 执行。仓库根的 Vitest 会按路径过滤收集到 e2e 目录，
// 此时不注册 Playwright 用例，只留一条收集检查，避免两个运行器互相报错。
if (process.env['VITEST'] !== undefined) {
  // 动态导入：静态引入 vitest 会在 Playwright 运行器里加载另一个运行器的 API。
  const { it, expect: expectVitest } = await import('vitest');
  it('浏览器往返用例由 Playwright 执行；Vitest 只做收集检查', () => {
    expectVitest(true).toBe(true);
  });
} else {
  test('卡片经事件流创建、保存、预检、提交回执后刷新仍恢复最新版本且业务调用仅一次', roundtripCase);
  test('断开事件流后重连按游标续订且不重复回执', reconnectCase);
}
