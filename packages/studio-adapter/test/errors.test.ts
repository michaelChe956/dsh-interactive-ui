/**
 * P08-A1 错误映射的行为用例。
 *
 * 覆盖 §2.3 的错误表与逻辑码转换：业务失败恒为 HTTP 500 的六字段包络，
 * 认证与授权沿用宿主规则；未知码与非法包络回退 HOST_UNAVAILABLE，并保留追踪号。
 */
import { describe, expect, it } from 'vitest';
import {
  isAuthFailure,
  isTerminalFailure,
  parseStudioEnvelope,
  toIUIError,
  type StudioApiError,
} from '../src/errors.js';

/** 构造一个合规的六字段失败包络。 */
function failureBody(code: string, data: Record<string, unknown> = {}): unknown {
  return {
    status: 'failed',
    code,
    message: '业务失败',
    data,
    trace_id: 'trace-1',
    timestamp: '2026-12-20T00:00:00.000Z',
  };
}

/** 解析失败包络并直接取出错误对象。 */
function parseFailure(body: unknown, httpStatus = 500): StudioApiError {
  const parsed = parseStudioEnvelope(body, httpStatus);
  if (parsed.ok) {
    throw new Error('预期是失败包络');
  }
  return parsed.error;
}

describe('P08-A1 Studio 失败包络到 IUI 逻辑码', () => {
  it('revision_conflict 业务失败映射为 REVISION_CONFLICT 并携带 currentRevision', () => {
    const error = parseFailure(failureBody('revision_conflict', { current_revision: 7 }));

    const issue = toIUIError(error);

    expect(issue.code).toBe('REVISION_CONFLICT');
    expect(issue.data?.['currentRevision']).toBe(7);
    expect(issue.data?.['traceId']).toBe('trace-1');
  });

  it('403 映射为 ACCESS_DENIED，401 交由宿主登出处理', () => {
    const denied = parseFailure(failureBody('access_denied'), 403);
    const unauthorized = parseFailure(failureBody('session_expired'), 401);

    expect(toIUIError(denied).code).toBe('ACCESS_DENIED');
    expect(isAuthFailure(denied)).toBe(true);
    expect(isAuthFailure(unauthorized)).toBe(true);
    // 401 不是业务失败：逻辑码回退 HOST_UNAVAILABLE，由宿主决定登出
    expect(toIUIError(unauthorized).code).toBe('HOST_UNAVAILABLE');
  });

  it('HTTP 500 且 retryable=true 映射为 HOST_UNAVAILABLE', () => {
    const error = parseFailure(failureBody('ui_unavailable', { retryable: true }));

    const issue = toIUIError(error);

    expect(issue.code).toBe('HOST_UNAVAILABLE');
    expect(issue.data?.['retryable']).toBe(true);
  });

  it('六字段包络缺字段或 code 非法时映射为 HOST_UNAVAILABLE 并保留 trace_id', () => {
    const missing = parseFailure({
      status: 'failed',
      code: 'revision_conflict',
      message: '业务失败',
      trace_id: 'trace-missing',
      timestamp: '2026-12-20T00:00:00.000Z',
    });
    const illegal = parseFailure({
      status: 'failed',
      code: 'Revision Conflict',
      message: '业务失败',
      data: {},
      trace_id: 'trace-illegal',
      timestamp: '2026-12-20T00:00:00.000Z',
    });

    expect(toIUIError(missing).code).toBe('HOST_UNAVAILABLE');
    expect(toIUIError(missing).data?.['traceId']).toBe('trace-missing');
    expect(toIUIError(illegal).code).toBe('HOST_UNAVAILABLE');
    expect(toIUIError(illegal).data?.['traceId']).toBe('trace-illegal');
  });

  it('关闭与到期统一归入 SURFACE_EXPIRED', () => {
    const closed = parseFailure(failureBody('surface_closed', { failure_kind: 'conflict' }));
    const expired = parseFailure(failureBody('surface_expired', { failure_kind: 'conflict' }));

    expect(toIUIError(closed).code).toBe('SURFACE_EXPIRED');
    expect(toIUIError(expired).code).toBe('SURFACE_EXPIRED');
    expect(isTerminalFailure(closed)).toBe(true);
    expect(isTerminalFailure(expired)).toBe(true);
  });

  it('停写映射为终止类逻辑码：不可重试，卡片转只读', () => {
    const readonly = parseFailure(failureBody('ui_readonly', { failure_kind: 'conflict' }));

    expect(toIUIError(readonly).code).toBe('SURFACE_READONLY');
    expect(isTerminalFailure(readonly)).toBe(true);
    // 服务端消息原样透出，显示文案由宿主决定
    expect(toIUIError(readonly).message).toBe('业务失败');
  });

  it('待办操作是临时冲突：映射为不可重试的逻辑码，但卡片不终止', () => {
    const pending = parseFailure(failureBody('operation_pending', { failure_kind: 'conflict' }));

    expect(toIUIError(pending).code).toBe('OPERATION_PENDING');
    // 待办收敛后卡片还要继续收帧，所以不是终止类
    expect(isTerminalFailure(pending)).toBe(false);
  });

  it('校验阻断与非法字段保留问题列表与路径', () => {
    const blocked = parseFailure(
      failureBody('validation_blocked', {
        failure_kind: 'validation',
        issues: [{ path: '/name', severity: 'error', message: '必填' }],
      }),
    );
    const invalid = parseFailure(
      failureBody('invalid_field', { failure_kind: 'validation', path: '/count' }),
    );

    const blockedIssue = toIUIError(blocked);
    const invalidIssue = toIUIError(invalid);

    expect(blockedIssue.code).toBe('VALIDATION_BLOCKED');
    expect(blockedIssue.data?.['issues']).toHaveLength(1);
    expect(invalidIssue.code).toBe('INVALID_FIELD');
    expect(invalidIssue.path).toBe('/count');
  });

  it('成功包络解析出 data 与追踪号', () => {
    const parsed = parseStudioEnvelope(
      {
        status: 'ok',
        code: 'success',
        message: '',
        data: { revision: 3 },
        trace_id: 'trace-ok',
        timestamp: '2026-12-20T00:00:00.000Z',
      },
      200,
    );

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data).toEqual({ revision: 3 });
      expect(parsed.traceId).toBe('trace-ok');
    }
  });
});
