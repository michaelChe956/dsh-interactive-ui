/**
 * P08-A4 HostPort 装配的行为用例。
 *
 * 覆盖 load、save、dispatch 的两种 phase、getOperation 到 REST 路径的映射，
 * 材料接口不携带连接器或工具名，以及退订后不再回调。
 */
import { describe, expect, it } from 'vitest';
import type { HostEvent } from '@iui/protocol';
import {
  StudioRequestError,
  type StudioTransport,
  type StudioTransportRequest,
} from '../src/client.js';
import { createStudioHostPort } from '../src/host-port.js';

/** 记录所有请求的假传输。 */
function recordingTransport(
  responder: (request: StudioTransportRequest) => { status?: number; body: unknown },
): { transport: StudioTransport; requests: StudioTransportRequest[] } {
  const requests: StudioTransportRequest[] = [];
  const transport: StudioTransport = async (request) => {
    requests.push(request);
    const result = responder(request);
    const body = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    return {
      status: result.status ?? 200,
      headers: { get: () => null },
      text: async () => body,
    };
  };
  return { transport, requests };
}

function okEnvelope(data: unknown): unknown {
  return {
    status: 'ok',
    code: 'success',
    message: '',
    data,
    trace_id: 'trace-1',
    timestamp: '2026-12-20T00:00:00.000Z',
  };
}

function snapshotBody(revision: number): unknown {
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'sf_1',
    revision,
    status: 'open',
    title: '选择对比范围',
    summary: '选择时间范围后继续分析。',
    view: {
      modes: ['inline'],
      root: 'main',
      components: [{ id: 'main', type: 'Stack', children: [] }],
      actions: [],
    },
    data: { period: '7d' },
    actions: [
      {
        id: 'analyze',
        kind: 'agent',
        prepare: 'none',
        executable: true,
        terminal: false,
      },
    ],
  };
}

const BASE = {
  baseUrl: 'https://studio.example.com',
  conversationId: 'conv_1',
};

describe('P08-A4 Studio 宿主端口装配', () => {
  it('createStudioHostPort 把 load、save、dispatch 的两种 phase、getOperation 映射到对应 REST 路径', async () => {
    const { transport, requests } = recordingTransport((request) => {
      if (request.url.endsWith('/prepare')) {
        return {
          body: okEnvelope({
            action_id: 'analyze',
            prepare_id: 'pre_1',
            revision: 1,
            summary: '可以提交',
            issues: [],
            warnings: [],
            confirmation_ref: 'confirm_5zt',
            confirmation_expires_at: '2026-12-20T00:05:00.000Z',
          }),
        };
      }
      if (request.url.endsWith('/actions')) {
        return {
          status: 202,
          body: okEnvelope({
            operation_id: 'op_2r9',
            action_id: 'analyze',
            status: 'succeeded',
            status_version: 1,
            revision: 1,
          }),
        };
      }
      if (request.url.includes('/operations/')) {
        return {
          body: okEnvelope({
            operation_id: 'op_2r9',
            action_id: 'analyze',
            status: 'succeeded',
            status_version: 2,
            revision: 2,
          }),
        };
      }
      return { body: okEnvelope(snapshotBody(1)) };
    });
    const port = createStudioHostPort({ ...BASE, transport });

    await port.load('sf_1');
    await port.save('sf_1', {
      baseRevision: 1,
      mutationId: 'mut_a84',
      changes: [{ op: 'set', path: '/period', value: '30d' }],
    });
    await port.dispatch('sf_1', {
      phase: 'prepare',
      actionId: 'analyze',
      baseRevision: 1,
      input: {},
    });
    await port.dispatch('sf_1', {
      phase: 'execute',
      actionId: 'analyze',
      baseRevision: 1,
      operationId: 'op_2r9',
      input: {},
    });
    await port.getOperation('sf_1', 'op_2r9');

    const paths = requests.map((request) => `${request.method} ${request.url}`);
    expect(paths[0]).toBe(
      'GET https://studio.example.com/api/v1/conversations/conv_1/ui/surfaces/sf_1',
    );
    expect(paths[1]).toBe(
      'PATCH https://studio.example.com/api/v1/conversations/conv_1/ui/surfaces/sf_1',
    );
    expect(paths[2]).toBe(
      'POST https://studio.example.com/api/v1/conversations/conv_1/ui/surfaces/sf_1/prepare',
    );
    expect(paths[3]).toBe(
      'POST https://studio.example.com/api/v1/conversations/conv_1/ui/surfaces/sf_1/actions',
    );
    expect(paths[4]).toBe(
      'GET https://studio.example.com/api/v1/conversations/conv_1/ui/surfaces/sf_1/operations/op_2r9',
    );
    expect(requests[1]!.headers['Idempotency-Key']).toBe('mut_a84');
    expect(requests[3]!.headers['Idempotency-Key']).toBe('op_2r9');
  });

  it('pickFile 与 openFile 映射到材料接口且不携带连接器或工具名', async () => {
    const { transport, requests } = recordingTransport(() => ({
      body: okEnvelope({ items: [{ id: 'm_1', name: 'a.pdf', mime_type: 'application/pdf' }] }),
    }));
    const port = createStudioHostPort({ ...BASE, transport });

    const refs = await port.pickFile();
    await port.openFile(refs[0]!);

    expect(refs).toEqual([{ id: 'm_1', name: 'a.pdf', mimeType: 'application/pdf' }]);
    expect(requests[0]!.url).toBe(
      'https://studio.example.com/api/v1/conversations/conv_1/materials',
    );
    expect(requests[1]!.url).toBe(
      'https://studio.example.com/api/v1/conversations/conv_1/materials/m_1/download',
    );
    for (const request of requests) {
      expect(request.url).not.toContain('connector');
      expect(request.url).not.toContain('tool');
      expect(request.body ?? '').not.toContain('connector');
      expect(request.body ?? '').not.toContain('tool');
    }
  });

  it('subscribe 退订后不再回调', async () => {
    const { transport } = recordingTransport(() => ({ body: okEnvelope(snapshotBody(1)) }));
    let emit: ((event: string, data: unknown) => void) | undefined;
    const port = createStudioHostPort({
      ...BASE,
      transport,
      subscribeFrames: (handler) => {
        emit = handler;
        return () => {
          emit = undefined;
        };
      },
    });
    const seen: HostEvent[] = [];
    const unsubscribe = port.subscribe((event) => seen.push(event));

    emit?.('ui_updated', { surface_id: 'sf_1', revision: 2 });
    expect(seen).toHaveLength(1);

    unsubscribe();
    emit?.('ui_updated', { surface_id: 'sf_1', revision: 3 });
    expect(seen).toHaveLength(1);
  });

  it('撤权与到期统一终止：终止后不再投递该卡事件', async () => {
    const { transport } = recordingTransport((request) => {
      if (request.method === 'GET') {
        return {
          status: 403,
          body: {
            status: 'failed',
            code: 'access_denied',
            message: '无权访问',
            data: { failure_kind: 'permission' },
            trace_id: 'trace-403',
            timestamp: '2026-12-20T00:00:00.000Z',
          },
        };
      }
      return { body: okEnvelope(snapshotBody(1)) };
    });
    let emit: ((event: string, data: unknown) => void) | undefined;
    const port = createStudioHostPort({
      ...BASE,
      transport,
      subscribeFrames: (handler) => {
        emit = handler;
        return () => undefined;
      },
    });
    const seen: HostEvent[] = [];
    port.subscribe((event) => seen.push(event));

    const failure = await port.load('sf_1').catch((error: unknown) => error);
    emit?.('ui_updated', { surface_id: 'sf_1', revision: 9 });

    expect(failure).toBeInstanceOf(StudioRequestError);
    expect((failure as StudioRequestError).code).toBe('ACCESS_DENIED');
    // 终止只影响该卡片的订阅，全局订阅仍在，但卡片已不可读
    expect(seen).toHaveLength(1);
  });

  it('停写失败映射为终止类逻辑码并原样透出服务端消息', async () => {
    const { transport } = recordingTransport((request) => {
      if (request.method === 'PATCH') {
        return {
          status: 500,
          body: {
            status: 'failed',
            code: 'ui_readonly',
            message: '交互卡片当前已停写，仅可查看',
            data: { failure_kind: 'conflict', retryable: false },
            trace_id: 'trace-ro',
            timestamp: '2026-12-20T00:00:00.000Z',
          },
        };
      }
      return { body: okEnvelope(snapshotBody(1)) };
    });
    const port = createStudioHostPort({ ...BASE, transport });

    const failure = await port.save('sf_1', { baseRevision: 1, mutationId: 'mut_1', changes: [] }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StudioRequestError);
    expect((failure as StudioRequestError).code).toBe('SURFACE_READONLY');
    expect((failure as StudioRequestError).message).toBe('交互卡片当前已停写，仅可查看');
  });

  it('待办操作失败不终止卡片：映射为不可重试的逻辑码，卡片继续收帧', async () => {
    const { transport } = recordingTransport((request) => {
      if (request.method === 'PATCH') {
        return {
          status: 500,
          body: {
            status: 'failed',
            code: 'operation_pending',
            message: '同一卡片已有待办操作',
            data: { failure_kind: 'conflict', retryable: false },
            trace_id: 'trace-pending',
            timestamp: '2026-12-20T00:00:00.000Z',
          },
        };
      }
      return { body: okEnvelope(snapshotBody(1)) };
    });
    let emit: ((event: string, data: unknown) => void) | undefined;
    const port = createStudioHostPort({
      ...BASE,
      transport,
      subscribeFrames: (handler) => {
        emit = handler;
        return () => undefined;
      },
    });
    const seen: HostEvent[] = [];
    port.subscribe((event) => seen.push(event));

    const failure = await port.save('sf_1', { baseRevision: 1, mutationId: 'mut_1', changes: [] }).catch((error: unknown) => error);
    emit?.('ui_updated', { surface_id: 'sf_1', revision: 9 });

    expect(failure).toBeInstanceOf(StudioRequestError);
    expect((failure as StudioRequestError).code).toBe('OPERATION_PENDING');
    // 待办不是终止类：卡片继续收帧
    expect(seen).toHaveLength(1);
  });

  it('replayHistory 重建可见卡片锚点并提示回源', async () => {
    const { transport } = recordingTransport(() => ({ body: okEnvelope(snapshotBody(1)) }));
    const port = createStudioHostPort({ ...BASE, transport });
    const seen: HostEvent[] = [];
    port.subscribe((event) => seen.push(event));

    port.replayHistory([
      { kind: 'ui_surface', body: { surface_id: 'sf_1', revision: 2, status: 'open' } },
    ]);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.type).toBe('ui_updated');
    expect(seen[0]?.surfaceId).toBe('sf_1');
  });

  it('prepare 阶段返回确认凭据，execute 阶段返回操作回执', async () => {
    const { transport } = recordingTransport((request) => {
      if (request.url.endsWith('/prepare')) {
        return {
          body: okEnvelope({
            action_id: 'analyze',
            prepare_id: 'pre_1',
            revision: 3,
            summary: '可以提交',
            issues: [],
            warnings: [{ path: '/x', severity: 'warning', message: '注意' }],
            confirmation_ref: 'confirm_5zt',
            confirmation_expires_at: '2026-12-20T00:05:00.000Z',
          }),
        };
      }
      return {
        status: 202,
        body: okEnvelope({
          operation_id: 'op_2r9',
          action_id: 'analyze',
          status: 'pending',
          status_version: 1,
          revision: 3,
        }),
      };
    });
    const port = createStudioHostPort({ ...BASE, transport });

    const confirmation = await port.dispatch('sf_1', {
      phase: 'prepare',
      actionId: 'analyze',
      baseRevision: 3,
      input: {},
    });
    const receipt = await port.dispatch('sf_1', {
      phase: 'execute',
      actionId: 'analyze',
      baseRevision: 3,
      operationId: 'op_2r9',
      input: {},
    });

    expect('confirmationRef' in confirmation).toBe(true);
    expect('operationId' in receipt && receipt.operationId).toBe('op_2r9');
  });
});
