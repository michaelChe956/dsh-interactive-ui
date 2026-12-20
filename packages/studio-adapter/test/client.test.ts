/**
 * P08-A2 REST 客户端的行为用例。
 *
 * 覆盖幂等头与请求体的一致性、路径编码、六字段包络解析与写请求不自动重发。
 */
import { describe, expect, it } from 'vitest';
import {
  createStudioSurfaceClient,
  StudioRequestError,
  type StudioTransport,
  type StudioTransportRequest,
  type StudioTransportResponse,
} from '../src/client.js';

/** 记录所有请求的假传输。 */
function recordingTransport(
  responder: (request: StudioTransportRequest) => { status?: number; body: unknown },
): { transport: StudioTransport; requests: StudioTransportRequest[] } {
  const requests: StudioTransportRequest[] = [];
  const transport: StudioTransport = async (request) => {
    requests.push(request);
    const result = responder(request);
    const body = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    const response: StudioTransportResponse = {
      status: result.status ?? 200,
      headers: { get: () => null },
      text: async () => body,
    };
    return response;
  };
  return { transport, requests };
}

/** 合规的成功包络。 */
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

/** 合规的失败包络。 */
function failedEnvelope(code: string, data: Record<string, unknown> = {}): unknown {
  return {
    status: 'failed',
    code,
    message: '业务失败',
    data: { failure_kind: 'conflict', ...data },
    trace_id: 'trace-err',
    timestamp: '2026-12-20T00:00:00.000Z',
  };
}

/** 一张最小可用的公开快照；字段名与服务端协议快照一致（camelCase）。 */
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
      components: [{ id: 'main', type: 'Stack', children: ['period'] }],
      actions: [{ id: 'analyze', kind: 'agent', read: ['/period'] }],
    },
    data: { period: '7d' },
    actions: [
      {
        id: 'analyze',
        kind: 'agent',
        prepare: 'none',
        executable: true,
        terminal: false,
        read: ['/period'],
      },
    ],
    protected: ['/period'],
  };
}

/** 操作记录；字段名与服务端操作记录一致（snake_case）。 */
function operationBody(overrides: Record<string, unknown> = {}): unknown {
  return {
    operation_id: 'op_2r9',
    surface_id: 'sf_1',
    action_id: 'analyze',
    kind: 'agent',
    status: 'succeeded',
    status_version: 1,
    revision: 1,
    input: {},
    receipt: { summary: '已完成' },
    ...overrides,
  };
}

const BASE = {
  baseUrl: 'https://studio.example.com',
  conversationId: 'conv 1',
};

describe('P08-A2 Studio 卡片 REST 客户端', () => {
  it('patchSurface 把 mutationId 同时写入 Idempotency-Key 与请求体', async () => {
    const { transport, requests } = recordingTransport((request) =>
      request.method === 'PATCH'
        ? {
            // 宿主按契约只返回获准字段与新版本。
            body: okEnvelope({
              surface_id: 'sf_1',
              revision: 2,
              changed: ['/period'],
              data: { period: '30d' },
            }),
          }
        : { body: okEnvelope(snapshotBody(2)) },
    );
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const snapshot = await client.patchSurface('sf_1', {
      baseRevision: 1,
      mutationId: 'mut_a84',
      changes: [{ op: 'set', path: '/period', value: '30d' }],
    });

    expect(requests[0]!.method).toBe('PATCH');
    const request = requests[0]!;
    expect(request.headers['Idempotency-Key']).toBe('mut_a84');
    const body = JSON.parse(request.body ?? '{}') as Record<string, unknown>;
    expect(body['mutationId']).toBe('mut_a84');
    expect(body['baseRevision']).toBe(1);
    expect(body['changes']).toEqual([{ op: 'set', path: '/period', value: '30d' }]);
    // 宿主只给获准字段时按契约取完整快照再返回
    expect(requests).toHaveLength(2);
    expect(requests[1]!.method).toBe('GET');
    expect(snapshot.revision).toBe(2);
    expect(snapshot.view.modes).toEqual(['inline']);
  });

  it('submitAction 把 operationId 同时写入 Idempotency-Key 与请求体', async () => {
    const { transport, requests } = recordingTransport(() => ({
      status: 202,
      body: okEnvelope({
        operation_id: 'op_2r9',
        action_id: 'analyze',
        status: 'pending',
        status_version: 1,
        revision: 1,
      }),
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const receipt = await client.submitAction('sf_1', {
      phase: 'execute',
      actionId: 'analyze',
      baseRevision: 1,
      operationId: 'op_2r9',
      input: { period: '30d' },
      confirmationRef: 'confirm_5zt',
      acknowledgedWarningIds: ['w1'],
    });

    expect(receipt.operationId).toBe('op_2r9');
    expect(receipt.status).toBe('pending');
    expect(requests[0]!.headers['Idempotency-Key']).toBe('op_2r9');
    const body = JSON.parse(requests[0]!.body ?? '{}') as Record<string, unknown>;
    expect(body['operationId']).toBe('op_2r9');
    expect(body['confirmationRef']).toBe('confirm_5zt');
    expect(body['acknowledgedWarningIds']).toEqual(['w1']);
  });

  it('prepare 与 getSurface 不带 Idempotency-Key', async () => {
    const { transport, requests } = recordingTransport((request) => ({
      body: request.url.endsWith('/prepare')
        ? okEnvelope({
            action_id: 'analyze',
            prepare_id: 'pre_1',
            revision: 3,
            summary: '可以提交',
            issues: [],
            warnings: [],
            confirmation_ref: 'confirm_5zt',
            confirmation_expires_at: '2026-12-20T00:05:00.000Z',
          })
        : okEnvelope(snapshotBody(3)),
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const confirmation = await client.prepare('sf_1', {
      phase: 'prepare',
      actionId: 'analyze',
      baseRevision: 3,
      input: {},
    });
    const snapshot = await client.getSurface('sf_1');

    expect(confirmation.confirmationRef).toBe('confirm_5zt');
    expect(confirmation.confirmationExpiresAt).toBe('2026-12-20T00:05:00.000Z');
    expect(snapshot.revision).toBe(3);
    for (const request of requests) {
      expect(request.headers['Idempotency-Key']).toBeUndefined();
    }
  });

  it('会话 ID 与卡片 ID 均做 URL 编码', async () => {
    const { transport, requests } = recordingTransport((request) => ({
      body: request.url.includes('/operations/')
        ? okEnvelope({
            operation_id: 'op 2',
            action_id: 'analyze',
            status: 'succeeded',
            status_version: 1,
            revision: 1,
          })
        : okEnvelope(snapshotBody(1)),
    }));
    const client = createStudioSurfaceClient({
      transport,
      baseUrl: 'https://studio.example.com/',
      conversationId: 'conv/1',
    });

    await client.getSurface('sf/1');
    await client.getOperation('sf/1', 'op 2');

    expect(requests[0]!.url).toBe('https://studio.example.com/api/v1/conversations/conv%2F1/ui/surfaces/sf%2F1');
    expect(requests[1]!.url).toBe(
      'https://studio.example.com/api/v1/conversations/conv%2F1/ui/surfaces/sf%2F1/operations/op%202',
    );
  });

  it('HTTP 500 包络解析为 IUIError 而不抛出原始 Response', async () => {
    const { transport, requests } = recordingTransport(() => ({
      status: 500,
      body: failedEnvelope('revision_conflict', { current_revision: 9 }),
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const failure = await client
      .patchSurface('sf_1', {
        baseRevision: 3,
        mutationId: 'mut_a84',
        changes: [{ op: 'set', path: '/period', value: '30d' }],
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StudioRequestError);
    const issue = failure as StudioRequestError;
    expect(issue.code).toBe('REVISION_CONFLICT');
    expect(issue.data?.['currentRevision']).toBe(9);
    expect(issue.data?.['traceId']).toBe('trace-err');
    // 写请求失败后不自动重发
    expect(requests).toHaveLength(1);
  });

  it('getOperation 按操作编号查询并解析回执', async () => {
    const { transport, requests } = recordingTransport(() => ({
      body: okEnvelope(
        operationBody({ status: 'succeeded', status_version: 3, revision: 4 }),
      ),
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const receipt = await client.getOperation('sf_1', 'op_2r9');

    expect(requests[0]!.method).toBe('GET');
    expect(receipt.status).toBe('succeeded');
    expect(receipt.statusVersion).toBe(3);
    expect(receipt.receipt).toEqual({ summary: '已完成' });
  });

  it('快照按协议快照读取校验、回执与保护路径', async () => {
    const { transport } = recordingTransport(() => ({
      body: okEnvelope({
        ...(snapshotBody(4) as Record<string, unknown>),
        validation: {
          dataRevision: 4,
          templateFingerprint: 'fp_1',
          sourceVersion: 'v1',
          ruleVersion: 'r1',
          expiresAt: '2026-12-20T00:05:00.000Z',
          issues: [{ path: '/period', severity: 'warning', message: '注意' }],
        },
        receipts: [operationBody({ status: 'succeeded', status_version: 2, revision: 4 })],
      }),
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const snapshot = await client.getSurface('sf_1');

    expect(snapshot.validation?.dataRevision).toBe(4);
    expect(snapshot.validation?.templateFingerprint).toBe('fp_1');
    expect(snapshot.validation?.issues?.[0]?.severity).toBe('warning');
    expect(snapshot.receipts?.[0]?.operationId).toBe('op_2r9');
    expect(snapshot.receipts?.[0]?.statusVersion).toBe(2);
    expect(snapshot.protected).toEqual(['/period']);
    expect(snapshot.actions[0]?.prepare).toBe('none');
    expect(snapshot.actions[0]?.executable).toBe(true);
  });

  it('快照透传 origin.actionSource，只接受 model 与 template', async () => {
    const { transport } = recordingTransport(() => ({
      body: okEnvelope({
        ...(snapshotBody(4) as Record<string, unknown>),
        origin: { templateFingerprint: 'fp_1', sourceVersion: 'v1', actionSource: 'template' },
      }),
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const snapshot = await client.getSurface('sf_1');

    expect(snapshot.origin?.actionSource).toBe('template');
    expect(snapshot.origin?.templateFingerprint).toBe('fp_1');
  });

  it('origin.actionSource 取值非法时按快照不可解析处理', async () => {
    const { transport } = recordingTransport(() => ({
      body: okEnvelope({
        ...(snapshotBody(4) as Record<string, unknown>),
        origin: { templateFingerprint: 'fp_1', actionSource: 'host' },
      }),
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const failure = await client.getSurface('sf_1').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StudioRequestError);
    expect((failure as StudioRequestError).code).toBe('HOST_UNAVAILABLE');
  });

  it('快照只认协议快照字段名：snake_case 的 surface_id 不被当作 surfaceId', async () => {
    const body = snapshotBody(1) as Record<string, unknown>;
    delete body['surfaceId'];
    body['surface_id'] = 'sf_1';
    const { transport } = recordingTransport(() => ({ body: okEnvelope(body) }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const failure = await client.getSurface('sf_1').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StudioRequestError);
    expect((failure as StudioRequestError).code).toBe('HOST_UNAVAILABLE');
  });

  it('操作记录只认 snake_case 字段名：camelCase 的 operationId 不被当作 operation_id', async () => {
    const body = operationBody() as Record<string, unknown>;
    delete body['operation_id'];
    body['operationId'] = 'op_2r9';
    const { transport } = recordingTransport(() => ({ body: okEnvelope(body) }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const failure = await client.getOperation('sf_1', 'op_2r9').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StudioRequestError);
    expect((failure as StudioRequestError).code).toBe('HOST_UNAVAILABLE');
  });

  it('包络非法时按宿主不可用处理并保留追踪号', async () => {
    const { transport } = recordingTransport(() => ({
      status: 500,
      body: { status: 'failed', code: 'revision_conflict', message: '缺字段' },
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const failure = await client.getSurface('sf_1').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StudioRequestError);
    expect((failure as StudioRequestError).code).toBe('HOST_UNAVAILABLE');
  });

  it('快照缺少必填字段时不猜测，按宿主不可用处理', async () => {
    const { transport } = recordingTransport(() => ({
      body: okEnvelope({ surface_id: 'sf_1' }),
    }));
    const client = createStudioSurfaceClient({ ...BASE, transport });

    const failure = await client.getSurface('sf_1').catch((error: unknown) => error);

    expect((failure as StudioRequestError).code).toBe('HOST_UNAVAILABLE');
  });
});
