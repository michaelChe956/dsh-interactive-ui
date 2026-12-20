/**
 * 宿主侧的逻辑错误：协议错误码加安全的诊断字段。
 *
 * 领域服务、Web 准入与工具层都用它传递失败原因；它只带安全信息，不含业务数据。
 * 存储层的 HostStoreError 在这里统一转成 HostError，调用方只需认识一种错误。
 */
import type { IUIError, IUIErrorCode } from '@iui/protocol';
import { HostStoreError } from './operations.js';

export class HostError extends Error {
  readonly code: IUIErrorCode;
  readonly path: string | undefined;
  readonly detail: string | undefined;
  readonly data: Record<string, unknown> | undefined;

  constructor(error: IUIError) {
    super(error.message);
    this.name = 'HostError';
    this.code = error.code;
    this.path = error.path;
    this.detail = error.detail;
    this.data = error.data;
  }

  /** 只带出现过的字段，保证结果可以规范化。 */
  toIUIError(): IUIError {
    const error: IUIError = { code: this.code, message: this.message };
    if (this.path !== undefined) error.path = this.path;
    if (this.detail !== undefined) error.detail = this.detail;
    if (this.data !== undefined) error.data = this.data;
    return error;
  }
}

type ErrorExtra = { path?: string; detail?: string; data?: Record<string, unknown> };

/** 组装一个宿主逻辑错误。 */
export function hostError(code: IUIErrorCode, message: string, extra: ErrorExtra = {}): HostError {
  const error: IUIError = { code, message };
  if (extra.path !== undefined) error.path = extra.path;
  if (extra.detail !== undefined) error.detail = extra.detail;
  if (extra.data !== undefined) error.data = extra.data;
  return new HostError(error);
}

/** 把任意失败原因归一成 HostError；无法识别的原因一律是宿主不可用。 */
export function toHostError(cause: unknown): HostError {
  if (cause instanceof HostError) return cause;
  if (cause instanceof HostStoreError) return new HostError(cause.toIUIError());
  const message = cause instanceof Error ? cause.message : String(cause);
  return hostError('HOST_UNAVAILABLE', `宿主内部失败：${message}`, { detail: 'internal' });
}
