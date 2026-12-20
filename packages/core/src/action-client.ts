/**
 * 动作客户端：视图发起动作的唯一入口。
 *
 * 把「用户点了一个动作」变成「控制器先落库草稿，再经宿主分派，再把回执并回卡片」。
 * 只调用 controller.flush、port.dispatch、controller.handleHostError 与 controller.applyReceipt；
 * 不直接调用 port.save，也不是第二个 AI 写入端。纯逻辑加端口调用，无 DOM、无模块级可变状态。
 *
 * 每次都从 controller.snapshot 读取当前卡片，不缓存宿主数据；意图的 baseRevision 永远取 flush 之后的版本。
 * 同一 operationId 的重试由宿主去重，本客户端不自行换号。
 */
import {
  IUI_ERRORS,
  validateConfirmation,
  type ActionDescriptor,
  type Confirmation,
  type HostPort,
  type IUIError,
  type IUIErrorCode,
  type OperationStatus,
  type Receipt,
  type Result,
  type SurfaceSnapshot,
} from '@iui/protocol';

import { buildDispatchIntent, isLocalActionAllowed } from './actions.js';
import { isPlainObject, randomHex } from './catalog.js';
import type { SurfaceController } from './controller.js';
import { logicalError } from './ports.js';

export interface ActionClientOptions {
  port: HostPort;
  controller: SurfaceController;
}

export type UnavailableReason =
  | 'read-only'
  | 'conflict'
  | 'composing'
  | 'not-executable'
  | 'local-not-allowed';

export type ActionAvailability =
  | { available: true; descriptor: ActionDescriptor; requiresConfirmation: boolean }
  | { available: false; descriptor: ActionDescriptor; reason: UnavailableReason };

export interface ExecuteOptions {
  /** newOperationId 生成的编号；重试时复用原编号。 */
  operationId: string;
  confirmationRef?: string;
  acknowledgedWarningIds?: string[];
}

/** 操作号：op_ 加 24 位小写十六进制。 */
const OPERATION_ID_PATTERN = /^op_[0-9a-f]{24}$/;

const OPERATION_STATUS_TABLE: Readonly<Record<OperationStatus, true>> = {
  pending: true,
  succeeded: true,
  partial: true,
  failed: true,
  unknown: true,
};

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/** 操作回执的判据：编号、动作、状态与两个版本号齐全且类型正确。 */
function isReceipt(value: unknown): value is Receipt {
  if (!isPlainObject(value)) return false;
  const { operationId, actionId, status, statusVersion, revision } = value;
  return (
    typeof operationId === 'string' &&
    operationId.length > 0 &&
    typeof actionId === 'string' &&
    actionId.length > 0 &&
    typeof status === 'string' &&
    Object.hasOwn(OPERATION_STATUS_TABLE, status) &&
    isSafeInteger(statusVersion) &&
    statusVersion >= 1 &&
    isSafeInteger(revision) &&
    revision >= 0
  );
}

/**
 * 把宿主抛出的原因识别成协议错误：带已知逻辑码的对象按码返回，且只保留安全的诊断字段；
 * 其余一律是 HOST_UNAVAILABLE（结果不明）。
 */
export function identifyHostError(cause: unknown): IUIError {
  if (
    typeof cause !== 'object' ||
    cause === null ||
    !('code' in cause) ||
    typeof cause.code !== 'string' ||
    !('message' in cause) ||
    typeof cause.message !== 'string'
  ) {
    return logicalError('HOST_UNAVAILABLE', cause instanceof Error ? cause.message : '宿主调用失败，结果不明');
  }
  const { code, message } = cause;
  if (!Object.hasOwn(IUI_ERRORS, code)) {
    return logicalError('HOST_UNAVAILABLE', message);
  }
  // 码已对照协议错误码表核对
  const error: IUIError = { code: code as IUIErrorCode, message };
  if ('path' in cause && typeof cause.path === 'string') error.path = cause.path;
  if ('detail' in cause && typeof cause.detail === 'string') error.detail = cause.detail;
  return error;
}

export class ActionClient {
  private readonly port: HostPort;
  private readonly controller: SurfaceController;

  constructor(options: ActionClientOptions) {
    this.port = options.port;
    this.controller = options.controller;
  }

  /** 按 snapshot.actions 的原顺序给出每个动作的可用性。 */
  list(): ActionAvailability[] {
    const snapshot = this.controller.snapshot;
    return snapshot.actions.map((descriptor) => this.availability(descriptor, snapshot));
  }

  /** 单个动作的可用性；未声明的动作报 unknown（撤权后动作清单已清空，同样报 unknown）。 */
  canRun(actionId: string): ActionAvailability | { available: false; reason: 'unknown' } {
    const snapshot = this.controller.snapshot;
    const descriptor = snapshot.actions.find((action) => action.id === actionId);
    return descriptor === undefined ? { available: false, reason: 'unknown' } : this.availability(descriptor, snapshot);
  }

  private availability(descriptor: ActionDescriptor, snapshot: SurfaceSnapshot): ActionAvailability {
    let reason: UnavailableReason | null = null;
    if (!descriptor.executable) {
      reason = 'not-executable';
    } else if (descriptor.kind === 'local' && !isLocalActionAllowed(descriptor.id)) {
      reason = 'local-not-allowed';
    } else if (this.controller.revoked || snapshot.status !== 'open') {
      reason = 'read-only';
    } else if (this.controller.conflict !== null) {
      reason = 'conflict';
    } else if (this.controller.composing !== null) {
      reason = 'composing';
    }
    return reason === null
      ? { available: true, descriptor, requiresConfirmation: descriptor.prepare === 'required' }
      : { available: false, descriptor, reason };
  }

  /** 发起前的门禁；通过时返回 null。本地动作不经过本客户端的 prepare 与 execute。 */
  private gate(actionId: string): IUIError | null {
    if (this.controller.revoked) {
      return logicalError('ACCESS_DENIED', '卡片已撤权，不再受理操作', { detail: '已撤权' });
    }
    const snapshot = this.controller.snapshot;
    const descriptor = snapshot.actions.find((action) => action.id === actionId);
    const path = `/actions/${actionId}`;
    if (descriptor === undefined) {
      return logicalError('ACTION_UNAVAILABLE', `卡片未声明该动作：${actionId}`, { path });
    }
    if (descriptor.kind === 'local') {
      // 本地动作由视图本地处理，不经宿主分派
      return logicalError('ACTION_UNAVAILABLE', `本地动作不经过宿主：${descriptor.id}`, { path });
    }
    const availability = this.availability(descriptor, snapshot);
    if (availability.available) return null;
    switch (availability.reason) {
      case 'read-only':
        return snapshot.status === 'closed' || snapshot.status === 'expired'
          ? logicalError('SURFACE_EXPIRED', '卡片已关闭或到期', { detail: `当前状态 ${snapshot.status}` })
          : logicalError('ACTION_UNAVAILABLE', '卡片当前不受理操作', { detail: `当前状态 ${snapshot.status}` });
      case 'conflict':
        return logicalError('REVISION_CONFLICT', '存在未解决的冲突，不能发起动作');
      case 'composing':
        return logicalError('ACTION_UNAVAILABLE', '输入法组合尚未结束', { detail: 'composing' });
      case 'not-executable':
        return logicalError('ACTION_UNAVAILABLE', `动作当前不可执行：${descriptor.id}`, { path });
      case 'local-not-allowed':
        return logicalError('ACTION_UNAVAILABLE', `本地动作不在白名单内：${descriptor.id}`, { path });
    }
  }

  /** 先落库草稿；flush 失败或仍有未保存差量时返回错误，不调用端口。 */
  private async settle(): Promise<Result<SurfaceSnapshot>> {
    const flushed = await this.controller.flush();
    if (!flushed.ok) {
      return { ok: false, error: flushed.error ?? logicalError('HOST_UNAVAILABLE', '保存未完成') };
    }
    if (this.controller.unsaved) {
      return { ok: false, error: logicalError('HOST_UNAVAILABLE', '仍有未获宿主确认的修改') };
    }
    return { ok: true, value: this.controller.snapshot };
  }

  /** 宿主抛错：交给控制器生命周期，再把识别出的协议错误返回。 */
  private land(cause: unknown): Result<never> {
    this.controller.handleHostError(cause);
    return { ok: false, error: identifyHostError(cause) };
  }

  /** 准备一次操作：门禁、落库草稿、构造意图、经宿主分派并复核确认凭据。 */
  async prepare(actionId: string, input: Record<string, unknown> = {}): Promise<Result<Confirmation>> {
    const blocked = this.gate(actionId);
    if (blocked !== null) return { ok: false, error: blocked };
    const settled = await this.settle();
    if (!settled.ok) return settled;
    const intent = buildDispatchIntent('prepare', settled.value, actionId, input);
    if (!intent.ok) return intent;
    let reply: unknown;
    try {
      reply = await this.port.dispatch(settled.value.surfaceId, intent.value);
    } catch (cause) {
      return this.land(cause);
    }
    if (isReceipt(reply)) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '宿主在准备阶段返回了操作回执', { path: '/operationId' }),
      };
    }
    const checked = validateConfirmation(reply);
    return checked.ok ? checked : { ok: false, error: { ...checked.error, code: 'INVALID_FIELD' as IUIErrorCode } };
  }

  /**
   * 执行一次操作：门禁、确认要求、落库草稿、构造意图、经宿主分派并把回执并入卡片。
   * pending 与 unknown 的回执只并入卡片，后续状态由控制器的 ui_operation 事件更新，这里不轮询。
   */
  async execute(actionId: string, input: Record<string, unknown>, options: ExecuteOptions): Promise<Result<Receipt>> {
    const blocked = this.gate(actionId);
    if (blocked !== null) return { ok: false, error: blocked };
    const { operationId } = options;
    if (typeof operationId !== 'string' || !OPERATION_ID_PATTERN.test(operationId)) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '操作号必须是 op_ 加 24 位小写十六进制', { path: '/operationId' }),
      };
    }
    const descriptor = this.controller.snapshot.actions.find((action) => action.id === actionId);
    const requiresConfirmation = descriptor?.prepare === 'required';
    const acknowledged = options.acknowledgedWarningIds;
    if (!requiresConfirmation && options.confirmationRef !== undefined) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '无需确认的动作不能带确认引用', { path: '/confirmationRef' }),
      };
    }
    if (!requiresConfirmation && Array.isArray(acknowledged) && acknowledged.length > 0) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '无需确认的动作不能带警告确认', { path: '/acknowledgedWarningIds' }),
      };
    }
    const confirmationRef = options.confirmationRef;
    if (requiresConfirmation && (typeof confirmationRef !== 'string' || confirmationRef.trim().length === 0)) {
      return { ok: false, error: logicalError('CONFIRMATION_STALE', '确认引用缺失，需要重新准备') };
    }
    const settled = await this.settle();
    if (!settled.ok) return settled;
    const intent = buildDispatchIntent('execute', settled.value, actionId, input, {
      operationId,
      ...(options.confirmationRef === undefined ? {} : { confirmationRef: options.confirmationRef }),
      ...(acknowledged === undefined ? {} : { acknowledgedWarningIds: [...acknowledged] }),
    });
    if (!intent.ok) return intent;
    let reply: unknown;
    try {
      reply = await this.port.dispatch(settled.value.surfaceId, intent.value);
    } catch (cause) {
      return this.land(cause);
    }
    if (!isReceipt(reply) || reply.operationId !== operationId || reply.actionId !== actionId) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '宿主没有返回本次操作的回执', { path: '/operationId' }),
      };
    }
    this.controller.applyReceipt(reply);
    return { ok: true, value: reply };
  }

  /** 通过同一操作号回源查询回执；只并入状态，不重新派发 execute。 */
  async getOperation(operationId: string): Promise<Result<Receipt>> {
    if (typeof operationId !== 'string' || !OPERATION_ID_PATTERN.test(operationId)) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '操作号必须是 op_ 加 24 位小写十六进制', { path: '/operationId' }),
      };
    }
    let reply: unknown;
    try {
      reply = await this.port.getOperation(this.controller.snapshot.surfaceId, operationId);
    } catch (cause) {
      return this.land(cause);
    }
    if (!isReceipt(reply) || reply.operationId !== operationId) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '宿主没有返回指定操作的回执', { path: '/operationId' }),
      };
    }
    this.controller.applyReceipt(reply);
    return { ok: true, value: reply };
  }

  /** 新的操作编号：op_ 加 24 位小写十六进制随机。 */
  newOperationId(): string {
    return `op_${randomHex(12)}`;
  }

  /** 透传控制器的状态通知。 */
  subscribe(listener: () => void): () => void {
    return this.controller.subscribe(listener);
  }
}
