/**
 * Studio 失败包络解析与 IUI 逻辑码映射。
 *
 * Studio 业务失败一律 HTTP 500、六字段包络、小写 snake_case 的 `code`，细分原因放 `failure_kind`；
 * 认证与授权沿用宿主规则（401/403）。逻辑码判定复用 `@iui/protocol` 的 `fromStudioError`，
 * 适配层只补充 `trace_id`、当前版本等定位信息，不另立一套映射表。
 */
import { fromStudioError, type IUIError, type IUIErrorCode } from '@iui/protocol';

/** 失败包络 `data` 段的附加信息；字段与 §2.3 的错误表一一对应。 */
export interface StudioFailureData {
  /** 失败细分：validation、conflict、not_found、permission、internal 等。 */
  failure_kind?: string;
  /** 宿主是否允许重试；业务 500 默认不可盲目重发。 */
  retryable?: boolean;
  /** 版本冲突时的当前卡片版本。 */
  current_revision?: number;
  /** 校验阻断的问题列表。 */
  issues?: unknown[];
  /** 非法字段的路径。 */
  path?: string;
  /** 触发超限的限额。 */
  limit?: number;
  /** 结果未知时需要核对的操作编号。 */
  operation_id?: string;
  [key: string]: unknown;
}

/** Studio 业务失败的统一表示；HTTP 500 与认证拒绝都在这里表达。 */
export interface StudioApiError {
  /** HTTP 状态码；业务失败恒为 500，认证拒绝为 401/403。 */
  httpStatus: number;
  /** 业务失败码；包络非法时为空串，表示无法判定。 */
  code: string;
  /** 宿主给出的可读消息。 */
  message: string;
  /** 失败细分。 */
  failureKind?: string;
  /** 宿主是否允许重试。 */
  retryable?: boolean;
  /** 追踪号；包络非法时若仍能读出则保留。 */
  traceId?: string;
  /** `data` 段的附加信息。 */
  data?: StudioFailureData;
}

/** 六字段包络的成功解析结果。 */
export interface StudioSuccessEnvelope {
  ok: true;
  /** `data` 段；宿主可能给 null，调用方按空对象处理。 */
  data: unknown;
  /** 追踪号。 */
  traceId: string;
}

/** 六字段包络的失败解析结果。 */
export interface StudioFailureEnvelope {
  ok: false;
  error: StudioApiError;
}

/** 包络解析结果。 */
export type StudioEnvelope = StudioSuccessEnvelope | StudioFailureEnvelope;

/** 合法业务码：小写 snake_case。 */
const CODE_PATTERN = /^[a-z][a-z0-9_]*$/;

/** 六字段包络的字段名；缺一即视为包络非法。 */
const ENVELOPE_KEYS = ['status', 'code', 'message', 'data', 'trace_id', 'timestamp'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

/** 组装失败对象；可选字段缺省时不写入，避免出现 undefined 成员。 */
function makeStudioError(
  httpStatus: number,
  code: string,
  message: string,
  extra: {
    failureKind?: string | undefined;
    retryable?: boolean | undefined;
    traceId?: string | undefined;
    data?: StudioFailureData | undefined;
  } = {},
): StudioApiError {
  const error: StudioApiError = { httpStatus, code, message };
  if (extra.failureKind !== undefined) {
    error.failureKind = extra.failureKind;
  }
  if (extra.retryable !== undefined) {
    error.retryable = extra.retryable;
  }
  if (extra.traceId !== undefined) {
    error.traceId = extra.traceId;
  }
  if (extra.data !== undefined) {
    error.data = extra.data;
  }
  return error;
}

/**
 * 解析六字段包络。
 *
 * 成功要求 `status` 为 `ok`；失败要求 `status` 为 `failed` 或其它非 `ok` 值。
 * 字段缺失、`code` 非法或状态未知时按包络非法处理：得到空业务码的失败对象，
 * 逻辑码因此回退为 HOST_UNAVAILABLE，但仍保留能读出的 `trace_id`。
 */
export function parseStudioEnvelope(body: unknown, httpStatus: number): StudioEnvelope {
  const traceId = isPlainObject(body) ? readString(body, 'trace_id') : undefined;
  if (!isPlainObject(body)) {
    return {
      ok: false,
      error: makeStudioError(httpStatus, '', '宿主返回的响应包络不可解析', { traceId }),
    };
  }
  for (const key of ENVELOPE_KEYS) {
    if (!(key in body)) {
      return {
        ok: false,
        error: makeStudioError(httpStatus, '', '宿主返回的响应包络缺少必填字段', { traceId }),
      };
    }
  }

  const status = readString(body, 'status');
  const message = readString(body, 'message') ?? '';
  const rawData = body['data'];
  const data: StudioFailureData = isPlainObject(rawData) ? rawData : {};
  const failureKind = readString(data, 'failure_kind');
  const retryable = data['retryable'] === true;

  if (status === 'ok') {
    const success: StudioSuccessEnvelope = {
      ok: true,
      data: rawData,
      traceId: readString(body, 'trace_id') ?? '',
    };
    return success;
  }

  const rawCode = readString(body, 'code');
  const code = rawCode !== undefined && CODE_PATTERN.test(rawCode) ? rawCode : '';
  const extra: {
    failureKind?: string | undefined;
    retryable?: boolean | undefined;
    traceId?: string | undefined;
    data?: StudioFailureData | undefined;
  } = {};
  if (failureKind !== undefined) {
    extra.failureKind = failureKind;
  }
  extra.retryable = retryable;
  if (traceId !== undefined) {
    extra.traceId = traceId;
  }
  extra.data = data;
  return {
    ok: false,
    error: makeStudioError(httpStatus, code, message === '' ? '宿主返回业务失败' : message, extra),
  };
}

/**
 * 认证拒绝判定：401 由宿主登出处理，403 保留登录态但拒绝当前对象。
 * 适配层不替宿主决定登出，只把状态透出。
 */
export function isAuthFailure(error: StudioApiError): boolean {
  return error.httpStatus === 401 || error.httpStatus === 403;
}

/**
 * 撤权、到期、停写与待办统一终止：四类都不可恢复，卡片应转为只读。
 */
export function isTerminalFailure(error: StudioApiError): boolean {
  if (error.httpStatus === 403) {
    return true;
  }
  const code = fromStudioError(error.httpStatus, error.code, error.failureKind, error.retryable);
  return (
    code === 'ACCESS_DENIED' ||
    code === 'SURFACE_EXPIRED' ||
    code === 'SURFACE_READONLY' ||
    code === 'OPERATION_PENDING'
  );
}

/**
 * 把 Studio 业务失败转成 IUI 逻辑错误。
 *
 * 逻辑码判定完全交给 `@iui/protocol` 的映射表：`revision_conflict` 归 REVISION_CONFLICT，
 * `surface_closed` 与 `surface_expired` 归 SURFACE_EXPIRED，403 归 ACCESS_DENIED，
 * 未知码与非法包络归 HOST_UNAVAILABLE。`trace_id` 与当前版本写进 `data`，供日志与冲突处理定位。
 */
export function toIUIError(error: StudioApiError): IUIError {
  const code: IUIErrorCode = fromStudioError(
    error.httpStatus,
    error.code,
    error.failureKind,
    error.retryable,
  );
  const data: Record<string, unknown> = { httpStatus: error.httpStatus };
  if (error.traceId !== undefined) {
    data['traceId'] = error.traceId;
  }
  if (error.failureKind !== undefined) {
    data['failureKind'] = error.failureKind;
  }
  data['retryable'] = error.retryable === true;
  const currentRevision = error.data?.['current_revision'];
  if (typeof currentRevision === 'number') {
    data['currentRevision'] = currentRevision;
  }
  const path = error.data?.['path'];
  if (typeof path === 'string') {
    data['path'] = path;
  }
  const issues = error.data?.['issues'];
  if (Array.isArray(issues)) {
    data['issues'] = issues;
  }
  const operationId = error.data?.['operation_id'];
  if (typeof operationId === 'string') {
    data['operationId'] = operationId;
  }
  const limit = error.data?.['limit'];
  if (typeof limit === 'number') {
    data['limit'] = limit;
  }

  const result: IUIError = { code, message: error.message, data };
  if (typeof path === 'string') {
    result.path = path;
  }
  return result;
}
