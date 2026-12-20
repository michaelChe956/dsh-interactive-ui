/**
 * IUI 逻辑错误码表与 Studio 错误映射。
 *
 * 逻辑码大写，不规定 HTTP 状态；两端先转回同一逻辑码再决定恢复方式。
 */

/** 协议与宿主通用逻辑码。 */
export type IUIErrorCode =
  | 'UNSUPPORTED_VERSION'
  | 'LIMIT_EXCEEDED'
  | 'SOURCE_UNAVAILABLE'
  | 'INVALID_FIELD'
  | 'VALIDATION_BLOCKED'
  | 'ACCESS_DENIED'
  | 'SURFACE_EXPIRED'
  | 'SURFACE_READONLY'
  | 'OPERATION_PENDING'
  | 'REVISION_CONFLICT'
  | 'CONFIRMATION_STALE'
  | 'OUTCOME_UNKNOWN'
  | 'HOST_UNAVAILABLE'
  | 'MALFORMED_FRAME'
  | 'GENERATION_STALE'
  | 'SESSION_NOT_ROOT'
  | 'CALL_EVIDENCE_MISSING'
  | 'CALL_EVIDENCE_MISMATCH'
  | 'DUPLICATE_CONFLICT'
  | 'LEASE_LOST'
  | 'RUN_NOT_ACTIVE'
  | 'RECEIPT_UNKNOWN'
  | 'ROOT_CALL_REQUIRED'
  | 'CHANNEL_UNAVAILABLE'
  | 'CHANNEL_CLOSED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'HUMAN_CHANGES_PENDING'
  | 'ACTION_UNAVAILABLE';

/** 错误对象；只带安全信息，不得包含敏感业务数据。 */
export interface IUIError {
  code: IUIErrorCode;
  message: string;
  path?: string;
  detail?: string;
  safeSummary?: { title?: string; summary?: string };
  data?: Record<string, unknown>;
}

/** 校验与调用的统一返回形状。 */
export type Result<T> = { ok: true; value: T } | { ok: false; error: IUIError };

/** 每个逻辑码的重试属性、终态属性与含义。 */
export const IUI_ERRORS: Record<IUIErrorCode, { retryable: boolean; terminal: boolean; description: string }> = {
  UNSUPPORTED_VERSION: {
    retryable: false,
    terminal: false,
    description: '协议主版本或目录版本不受支持',
  },
  LIMIT_EXCEEDED: {
    retryable: false,
    terminal: false,
    description: '组件、字段、深度、动作或字节数超过上限',
  },
  SOURCE_UNAVAILABLE: {
    retryable: true,
    terminal: false,
    description: '模板来源引用不存在、已过期或范围不匹配',
  },
  INVALID_FIELD: {
    retryable: false,
    terminal: false,
    description: '字段结构、路径、类型或引用不合法',
  },
  VALIDATION_BLOCKED: {
    retryable: false,
    terminal: false,
    description: '业务校验存在阻断项',
  },
  ACCESS_DENIED: {
    retryable: false,
    terminal: true,
    description: '当前主体无权访问该卡片或操作',
  },
  SURFACE_EXPIRED: {
    retryable: false,
    terminal: true,
    description: '卡片已关闭或到期',
  },
  SURFACE_READONLY: {
    retryable: false,
    terminal: true,
    description: '卡片当前停写，只可查看',
  },
  OPERATION_PENDING: {
    retryable: false,
    terminal: false,
    description: '同一卡片已有待办操作，未收敛前不再受理第二个动作',
  },
  REVISION_CONFLICT: {
    retryable: true,
    terminal: false,
    description: '卡片版本落后，需刷新后重试',
  },
  CONFIRMATION_STALE: {
    retryable: true,
    terminal: false,
    description: '确认引用缺失、过期或已被取代',
  },
  OUTCOME_UNKNOWN: {
    retryable: true,
    terminal: false,
    description: '操作结果未知，需按原操作编号核对',
  },
  HOST_UNAVAILABLE: {
    retryable: true,
    terminal: false,
    description: '宿主不可用或返回无法判断的失败',
  },
  MALFORMED_FRAME: {
    retryable: false,
    terminal: false,
    description: '帧不是合法 JSON、含重复键或缺字段',
  },
  GENERATION_STALE: {
    retryable: false,
    terminal: true,
    description: '通道代次不符或已被撤销',
  },
  SESSION_NOT_ROOT: {
    retryable: false,
    terminal: true,
    description: '通道未绑定根会话或会话不一致',
  },
  CALL_EVIDENCE_MISSING: {
    retryable: false,
    terminal: true,
    description: '会合窗口内没有匹配的调用证据',
  },
  CALL_EVIDENCE_MISMATCH: {
    retryable: false,
    terminal: true,
    description: '同一调用号的规范参数不一致',
  },
  DUPLICATE_CONFLICT: {
    retryable: false,
    terminal: true,
    description: '同一幂等键对应不同内容',
  },
  LEASE_LOST: {
    retryable: false,
    terminal: true,
    description: '租约或围栏令牌已失效',
  },
  RUN_NOT_ACTIVE: {
    retryable: false,
    terminal: true,
    description: '运行不在活动状态',
  },
  RECEIPT_UNKNOWN: {
    retryable: true,
    terminal: false,
    description: '查不到对应的操作回执',
  },
  ROOT_CALL_REQUIRED: {
    retryable: false,
    terminal: true,
    description: '必须在根会话且没有父调用时发起',
  },
  CHANNEL_UNAVAILABLE: {
    retryable: true,
    terminal: false,
    description: '宿主通道不可用',
  },
  CHANNEL_CLOSED: {
    retryable: true,
    terminal: false,
    description: '宿主通道已断开',
  },
  TIMEOUT: {
    retryable: true,
    terminal: false,
    description: '等待超时',
  },
  ABORTED: {
    retryable: true,
    terminal: false,
    description: '执行被中止',
  },
  HUMAN_CHANGES_PENDING: {
    retryable: false,
    terminal: false,
    description: '存在人工修改，模型不可关闭卡片',
  },
  ACTION_UNAVAILABLE: {
    retryable: false,
    terminal: false,
    description: '宿主未声明该动作能力',
  },
};

/** Studio 业务失败码到逻辑码的映射表。 */
const STUDIO_CODE_MAP: Record<string, IUIErrorCode> = {
  missing_idempotency_key: 'INVALID_FIELD',
  idempotency_mismatch: 'INVALID_FIELD',
  conversation_not_found: 'ACCESS_DENIED',
  surface_not_found: 'ACCESS_DENIED',
  conversation_archived: 'SURFACE_EXPIRED',
  surface_closed: 'SURFACE_EXPIRED',
  surface_expired: 'SURFACE_EXPIRED',
  ui_readonly: 'SURFACE_READONLY',
  operation_pending: 'OPERATION_PENDING',
  revision_conflict: 'REVISION_CONFLICT',
  idempotency_conflict: 'DUPLICATE_CONFLICT',
  confirmation_stale: 'CONFIRMATION_STALE',
  validation_blocked: 'VALIDATION_BLOCKED',
  invalid_field: 'INVALID_FIELD',
  limit_exceeded: 'LIMIT_EXCEEDED',
  unsupported_version: 'UNSUPPORTED_VERSION',
  action_unavailable: 'ACTION_UNAVAILABLE',
  outcome_unknown: 'OUTCOME_UNKNOWN',
  ui_unavailable: 'HOST_UNAVAILABLE',
};

/** 逻辑码到 Studio 错误码与失败细分的逆向映射。 */
const LOGIC_TO_STUDIO: Record<IUIErrorCode, { status: number; code: string; failureKind: string }> = {
  UNSUPPORTED_VERSION: { status: 500, code: 'unsupported_version', failureKind: 'validation' },
  LIMIT_EXCEEDED: { status: 500, code: 'limit_exceeded', failureKind: 'validation' },
  SOURCE_UNAVAILABLE: { status: 500, code: 'source_unavailable', failureKind: 'not_found' },
  INVALID_FIELD: { status: 500, code: 'invalid_field', failureKind: 'validation' },
  VALIDATION_BLOCKED: { status: 500, code: 'validation_blocked', failureKind: 'validation' },
  ACCESS_DENIED: { status: 403, code: 'access_denied', failureKind: 'permission' },
  SURFACE_EXPIRED: { status: 500, code: 'surface_expired', failureKind: 'conflict' },
  SURFACE_READONLY: { status: 500, code: 'ui_readonly', failureKind: 'conflict' },
  OPERATION_PENDING: { status: 500, code: 'operation_pending', failureKind: 'conflict' },
  REVISION_CONFLICT: { status: 500, code: 'revision_conflict', failureKind: 'conflict' },
  CONFIRMATION_STALE: { status: 500, code: 'confirmation_stale', failureKind: 'conflict' },
  OUTCOME_UNKNOWN: { status: 500, code: 'outcome_unknown', failureKind: 'conflict' },
  HOST_UNAVAILABLE: { status: 500, code: 'ui_unavailable', failureKind: 'internal' },
  MALFORMED_FRAME: { status: 500, code: 'malformed_frame', failureKind: 'validation' },
  GENERATION_STALE: { status: 500, code: 'generation_stale', failureKind: 'conflict' },
  SESSION_NOT_ROOT: { status: 500, code: 'session_not_root', failureKind: 'permission' },
  CALL_EVIDENCE_MISSING: { status: 500, code: 'call_evidence_missing', failureKind: 'not_found' },
  CALL_EVIDENCE_MISMATCH: { status: 500, code: 'call_evidence_mismatch', failureKind: 'conflict' },
  DUPLICATE_CONFLICT: { status: 500, code: 'idempotency_conflict', failureKind: 'conflict' },
  LEASE_LOST: { status: 500, code: 'lease_lost', failureKind: 'conflict' },
  RUN_NOT_ACTIVE: { status: 500, code: 'run_not_active', failureKind: 'conflict' },
  RECEIPT_UNKNOWN: { status: 500, code: 'receipt_unknown', failureKind: 'not_found' },
  ROOT_CALL_REQUIRED: { status: 500, code: 'root_call_required', failureKind: 'permission' },
  CHANNEL_UNAVAILABLE: { status: 500, code: 'channel_unavailable', failureKind: 'internal' },
  CHANNEL_CLOSED: { status: 500, code: 'channel_closed', failureKind: 'internal' },
  TIMEOUT: { status: 500, code: 'timeout', failureKind: 'internal' },
  ABORTED: { status: 500, code: 'aborted', failureKind: 'internal' },
  HUMAN_CHANGES_PENDING: { status: 500, code: 'human_changes_pending', failureKind: 'conflict' },
  ACTION_UNAVAILABLE: { status: 500, code: 'action_unavailable', failureKind: 'validation' },
};

/**
 * 把 Studio 的 HTTP 状态与业务失败码转成 IUI 逻辑码。
 *
 * 403 一律是权限问题；表内业务码按表映射；其余无法判断的失败都是宿主不可用。
 * `failureKind` 是 Studio 包络里的失败细分，只用于日志归类，不改变逻辑码判定。
 */
export function fromStudioError(
  httpStatus: number,
  code: string,
  failureKind?: string,
  retryable?: boolean,
): IUIErrorCode {
  if (httpStatus === 403) {
    return 'ACCESS_DENIED';
  }
  if (httpStatus === 500 && Object.hasOwn(STUDIO_CODE_MAP, code)) {
    const mapped = STUDIO_CODE_MAP[code];
    if (mapped) {
      return mapped;
    }
  }
  return 'HOST_UNAVAILABLE';
}

/** 把 IUI 逻辑码转成 Studio 的状态码、错误码与失败细分。 */
export function toStudioError(code: IUIErrorCode): { status: number; code: string; failureKind: string } {
  const mapped = LOGIC_TO_STUDIO[code];
  return { status: mapped.status, code: mapped.code, failureKind: mapped.failureKind };
}
