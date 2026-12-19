/**
 * 保存批次与物理请求票据：只提供值与判据，不持有另一份在途状态，也不调用端口。
 *
 * 这里没有模块级可变状态：每个函数只依赖入参，控制器是唯一的状态所有者。
 */
import { IUI_ERRORS, type Change, type IUIError, type Mutation } from '@iui/protocol';

import { deepClone, deepFreeze, generateMutationId } from './catalog.js';

/** 批次种类：普通差量批与整卡还原批。 */
export type BatchKind = 'batch' | 'resetAll';

/**
 * 逻辑批次：一批差量在得到明确结论前一直占据写入位置。
 *
 * `changes` 与 `pendingBefore` 是冻结副本：调用方、公开 getter 与端口都改不到它们。
 */
export interface BatchOwner {
  readonly id: number;
  readonly kind: BatchKind;
  readonly baseRevision: number;
  readonly mutationId: string;
  readonly changes: readonly Change[];
  readonly pendingBefore: readonly Change[];
  outcome: 'pending' | 'unknown';
}

/** 未结清的等待凭据：由真正的那次物理写结清。 */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

/** 宿主错误的性质：终止、冲突、结果不明或明确拒绝。 */
export type SaveOutcome = 'terminal' | 'conflict' | 'unknown' | 'rejected';

/** 造一个可由外部结清的等待凭据。 */
export function createDeferred<T>(): Deferred<T> {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
}

/** 冻结差量：内部副本不可被调用方或端口改写。 */
export function freezeChanges(changes: readonly Change[]): readonly Change[] {
  return deepFreeze(deepClone([...changes]));
}

/** 逻辑批次：不可变的请求内容，加上可变的结论。 */
export function createBatchOwner(
  id: number,
  kind: BatchKind,
  baseRevision: number,
  changes: readonly Change[],
  pendingBefore: readonly Change[],
): BatchOwner {
  return {
    id,
    kind,
    baseRevision,
    mutationId: generateMutationId(),
    changes: freezeChanges(changes),
    pendingBefore: freezeChanges(pendingBefore),
    outcome: 'pending',
  };
}

/** 物理请求：由冻结副本构造，端口拿到的是断开引用的副本。 */
export function buildMutation(owner: BatchOwner): Mutation {
  return {
    baseRevision: owner.baseRevision,
    mutationId: owner.mutationId,
    changes: deepClone([...owner.changes]),
  };
}

/**
 * 错误性质：终止码撤权，冲突码进冲突，结果不明冻结，明确拒绝恢复差量。
 *
 * 未登记的码按结果不明处理；继承来的属性名不是协议码，不能当明确拒绝。
 */
export function classifySaveError(error: IUIError): SaveOutcome {
  switch (error.code) {
    case 'ACCESS_DENIED':
    case 'SURFACE_EXPIRED':
      return 'terminal';
    case 'REVISION_CONFLICT':
      return 'conflict';
    case 'HOST_UNAVAILABLE':
    case 'TIMEOUT':
    case 'OUTCOME_UNKNOWN':
      return 'unknown';
    default:
      return Object.hasOwn(IUI_ERRORS, error.code) ? 'rejected' : 'unknown';
  }
}
