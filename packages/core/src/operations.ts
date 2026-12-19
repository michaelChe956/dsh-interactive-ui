/**
 * 操作的准备、执行门禁与状态机。
 *
 * 全部是由入参到结果的本地判定：不发请求、不落库、不消费确认、没有模块级可变状态。
 * 最终授权、保护裁决、确认消费与原子落库由宿主在受理事务里完成。
 */
import {
  DEFAULT_LIMITS,
  canonicalize,
  sha256Hex,
  type ActionDescriptor,
  type DispatchIntent,
  type Issue,
  type OperationStatus,
  type Result,
  type Scope,
  type SurfaceSnapshot,
  type SurfaceStatus,
  type ValidationState,
} from '@iui/protocol';

import { projectFields } from './actions.js';
import { deepClone, randomHex } from './catalog.js';
import {
  type ActionBinding,
  deepFreeze,
  descriptorProblem,
  inputError,
  logicalError,
  scopeComplete,
} from './ports.js';
import { isValidationFresh } from './validation.js';

export type SurfaceEvent =
  | 'save'
  | 'submit'
  | 'confirmed'
  | 'rejected'
  | 'uncertain'
  | 'reconcile_ok'
  | 'reconcile_partial'
  | 'reconcile_none'
  | 'close'
  | 'expire';

export type OperationEvent =
  | 'accept'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'unknown'
  | 'reconcile_ok'
  | 'reconcile_partial'
  | 'reconcile_none';

export interface PreparedOperation {
  scope: Scope;
  surfaceId: string;
  actionId: string;
  revision: number;
  /** 深冻结的规范化参数。 */
  params: Readonly<Record<string, unknown>>;
  /** sha256(canonicalize(params))。 */
  paramsDigest: string;
  /** 排序去重。 */
  requiredWarningIds: readonly string[];
  warningsDigest: string;
  ruleVersion: string;
  /** prepare: 'none' 时为 null。 */
  confirmationRef: string | null;
  /** ISO；与 confirmationRef 同空或同非空。 */
  confirmationExpiresAt: string | null;
  bindingVersion: string;
  sourceVersion: string;
}

export interface ConfirmationRecord extends PreparedOperation {
  consumed: boolean;
}

export interface PrepareOperationArgs {
  scope: Scope;
  snapshot: SurfaceSnapshot;
  binding: ActionBinding;
  descriptor: ActionDescriptor;
  input: Record<string, unknown>;
  validation: ValidationState | undefined;
  now: number;
  confirmationTtlMs?: number;
  confirmationRef?: string;
}

/** 执行门禁通过后交给宿主写入操作账的内容。 */
export interface ExecutionApproval {
  params: Readonly<Record<string, unknown>>;
  requiredWarningIds: readonly string[];
}

export interface ValidateExecuteArgs {
  scope: Scope;
  snapshot: SurfaceSnapshot;
  binding: ActionBinding;
  descriptor: ActionDescriptor;
  prepared: ConfirmationRecord;
  request: DispatchIntent;
  validation: ValidationState | undefined;
  now: number;
}

/** 规范化参数：读白名单里存在的字段值、白名单输入、绑定版本与来源版本。 */
type OperationParams = {
  fields: Record<string, unknown>;
  input: Record<string, unknown>;
  bindingVersion: string;
  sourceVersion: string;
};

interface WarningSet {
  ids: string[];
  digest: string;
}

const SURFACE_TRANSITIONS: Readonly<
  Record<SurfaceStatus, Readonly<Partial<Record<SurfaceEvent, SurfaceStatus>>>>
> = {
  open: { save: 'open', submit: 'submitting', close: 'closed', expire: 'expired' },
  submitting: {
    confirmed: 'submitted',
    rejected: 'open',
    uncertain: 'uncertain',
    reconcile_ok: 'submitted',
    reconcile_partial: 'partial',
    reconcile_none: 'open',
  },
  uncertain: { reconcile_ok: 'submitted', reconcile_partial: 'partial', reconcile_none: 'open' },
  submitted: {},
  partial: {},
  closed: {},
  expired: {},
};

const OPERATION_TRANSITIONS: Readonly<
  Record<OperationStatus | 'none', Readonly<Partial<Record<OperationEvent, OperationStatus>>>>
> = {
  none: { accept: 'pending' },
  pending: { succeeded: 'succeeded', partial: 'partial', failed: 'failed', unknown: 'unknown' },
  unknown: { reconcile_ok: 'succeeded', reconcile_partial: 'partial', reconcile_none: 'failed' },
  succeeded: {},
  partial: {},
  failed: {},
};

/** 警告 ID：路径、级别、文案、规则版本与来源的规范摘要前 12 位；缺省字段不参与。 */
export function warningId(issue: Issue): string {
  const material: Record<string, unknown> = { severity: issue.severity, message: issue.message };
  if (issue.path !== undefined) {
    material.path = issue.path;
  }
  if (issue.ruleVersion !== undefined) {
    material.ruleVersion = issue.ruleVersion;
  }
  if (issue.source !== undefined) {
    material.source = issue.source;
  }
  return `warn_${sha256Hex(canonicalize(material)).slice(0, 12)}`;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** 预检里必须确认的警告：排序去重后的 ID 与它们的摘要。 */
function warningSet(validation: ValidationState): WarningSet {
  const ids = sortedUnique(validation.issues.filter((item) => item.severity === 'warning').map(warningId));
  return { ids, digest: sha256Hex(canonicalize(ids)) };
}

/** 预检对当前快照是否新鲜：与草稿控制器同一判据（数据版本、模板指纹、来源版本、到期时间）。 */
function validationFresh(snapshot: SurfaceSnapshot, validation: ValidationState, now: number): boolean {
  return isValidationFresh({
    validation,
    saved: snapshot,
    validationGeneration: 0,
    generation: 0,
    dirty: false,
    conflict: false,
    now,
    currentRuleVersion: undefined,
  });
}

function blocked(detail: string, issues: readonly Issue[]): Result<never> {
  return {
    ok: false,
    error: logicalError('VALIDATION_BLOCKED', '预检缺失、已失效或存在阻断项', {
      detail,
      data: { issues: [...issues] },
    }),
  };
}

/** 预检门禁（预检存在）：失效时阻断且不带问题；含 error 时阻断并带上问题列表。通过时返回 null。 */
function validationProblem(
  snapshot: SurfaceSnapshot,
  validation: ValidationState,
  now: number,
): Result<never> | null {
  if (!validationFresh(snapshot, validation, now)) {
    return blocked('预检已失效：数据版本、模板指纹或来源版本不匹配，或已到期', []);
  }
  if (validation.issues.some((item) => item.severity === 'error')) {
    return blocked('预检存在阻断项', validation.issues);
  }
  return null;
}

/** 当前快照与输入下的规范化参数；没有来源版本时无法构成参数，返回 null。 */
function buildParams(
  snapshot: SurfaceSnapshot,
  binding: ActionBinding,
  input: Record<string, unknown>,
): OperationParams | null {
  const sourceVersion = snapshot.origin?.sourceVersion;
  if (sourceVersion === undefined || sourceVersion === '') {
    return null;
  }
  return {
    fields: projectFields(snapshot.data, binding),
    input: deepClone(input),
    bindingVersion: binding.bindingVersion,
    sourceVersion,
  };
}

/**
 * 准备一次操作：预检门禁、规范化参数与摘要、必需警告、确认引用与到期。
 * 返回的记录整体深冻结；宿主写入操作账时另行加上 consumed。
 */
export function prepareOperation(args: PrepareOperationArgs): Result<PreparedOperation> {
  const { scope, snapshot, binding, descriptor, input, validation, now } = args;
  if (snapshot.status !== 'open') {
    return {
      ok: false,
      error: logicalError('SURFACE_EXPIRED', '卡片不在可操作状态', { detail: `当前状态 ${snapshot.status}` }),
    };
  }
  if (!scopeComplete(scope)) {
    return { ok: false, error: logicalError('ACCESS_DENIED', '操作范围不完整', { path: '/scope' }) };
  }
  const descriptorIssue = descriptorProblem(binding, snapshot, descriptor);
  if (descriptorIssue !== null) {
    return { ok: false, error: descriptorIssue };
  }
  if (validation === undefined) {
    return blocked('预检缺失', []);
  }
  const gate = validationProblem(snapshot, validation, now);
  if (gate !== null) {
    return gate;
  }
  const inputIssue = inputError(binding, input);
  if (inputIssue !== null) {
    return { ok: false, error: inputIssue };
  }
  const params = buildParams(snapshot, binding, input);
  if (params === null) {
    return blocked('缺少来源版本', []);
  }
  const warnings = warningSet(validation);
  const prepared: PreparedOperation = {
    scope: deepFreeze({ tenantId: scope.tenantId, actorId: scope.actorId, sessionId: scope.sessionId }),
    surfaceId: snapshot.surfaceId,
    actionId: binding.actionId,
    revision: snapshot.revision,
    params: deepFreeze(params),
    paramsDigest: sha256Hex(canonicalize(params)),
    requiredWarningIds: deepFreeze(warnings.ids),
    warningsDigest: warnings.digest,
    ruleVersion: validation.ruleVersion,
    confirmationRef: null,
    confirmationExpiresAt: null,
    bindingVersion: binding.bindingVersion,
    sourceVersion: params.sourceVersion,
  };
  if (binding.prepare === 'required') {
    const ttlMs = args.confirmationTtlMs ?? DEFAULT_LIMITS.confirmationTtlMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '确认有效期必须是正的有限数（毫秒）', {
          path: '/confirmationTtlMs',
        }),
      };
    }
    if (!Number.isFinite(now)) {
      return { ok: false, error: logicalError('INVALID_FIELD', '当前时间必须是有限数', { path: '/now' }) };
    }
    // 宿主只能收紧：确认引用最多 5 分钟。
    const expiresAtMs = now + Math.min(ttlMs, DEFAULT_LIMITS.confirmationTtlMs);
    prepared.confirmationRef = args.confirmationRef ?? `confirm_${randomHex(12)}`;
    prepared.confirmationExpiresAt = new Date(expiresAtMs).toISOString();
  }
  return { ok: true, value: deepFreeze(prepared) };
}

/**
 * 受理前的全部本地判定；任一失败都不产生可执行结果，也不消费确认。
 * 通过时返回准备时的冻结参数与必需警告，供宿主写入操作账。
 */
export function validateExecute(args: ValidateExecuteArgs): Result<ExecutionApproval> {
  const { scope, snapshot, binding, descriptor, prepared, request, validation, now } = args;

  const sameAction = request.actionId === binding.actionId && prepared.actionId === binding.actionId;
  if (
    request.phase !== 'execute' ||
    !sameAction ||
    request.baseRevision !== snapshot.revision ||
    snapshot.revision !== prepared.revision
  ) {
    return {
      ok: false,
      error: logicalError('REVISION_CONFLICT', '请求与卡片的动作或版本不一致，需刷新后重试', {
        detail: `请求 ${request.actionId}@${String(request.baseRevision)}，卡片 ${snapshot.revision}，准备记录 ${prepared.actionId}@${prepared.revision}`,
      }),
    };
  }
  if (snapshot.status !== 'open') {
    return {
      ok: false,
      error: logicalError('SURFACE_EXPIRED', '卡片不在可操作状态', { detail: `当前状态 ${snapshot.status}` }),
    };
  }
  const scopeMatches =
    scopeComplete(scope) &&
    scope.tenantId === prepared.scope.tenantId &&
    scope.actorId === prepared.scope.actorId &&
    scope.sessionId === prepared.scope.sessionId;
  if (!scopeMatches || snapshot.surfaceId !== prepared.surfaceId) {
    return { ok: false, error: logicalError('ACCESS_DENIED', '操作范围或卡片与准备记录不一致') };
  }
  const descriptorIssue = descriptorProblem(binding, snapshot, descriptor);
  if (descriptorIssue !== null) {
    return { ok: false, error: descriptorIssue };
  }
  const input = request.input ?? {};
  const inputIssue = inputError(binding, input);
  if (inputIssue !== null) {
    return { ok: false, error: inputIssue };
  }
  const current = buildParams(snapshot, binding, input);
  if (current === null || sha256Hex(canonicalize(current)) !== prepared.paramsDigest) {
    return {
      ok: false,
      error: logicalError('CONFIRMATION_STALE', '参数与确认时不一致，需要重新准备'),
    };
  }

  if (binding.prepare === 'none') {
    if (request.confirmationRef !== undefined) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '无需确认的动作不能带确认引用', { path: '/confirmationRef' }),
      };
    }
    if (request.acknowledgedWarningIds !== undefined && request.acknowledgedWarningIds.length > 0) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '无需确认的动作不能带警告确认', {
          path: '/acknowledgedWarningIds',
        }),
      };
    }
    return { ok: true, value: { params: prepared.params, requiredWarningIds: prepared.requiredWarningIds } };
  }

  if (prepared.consumed) {
    return { ok: false, error: logicalError('CONFIRMATION_STALE', '确认已被使用') };
  }
  if (prepared.confirmationRef === null || request.confirmationRef !== prepared.confirmationRef) {
    return { ok: false, error: logicalError('CONFIRMATION_STALE', '确认引用缺失或不符') };
  }
  const expiresAtMs = Date.parse(prepared.confirmationExpiresAt ?? '');
  if (Number.isNaN(expiresAtMs) || !(now < expiresAtMs)) {
    return { ok: false, error: logicalError('CONFIRMATION_STALE', '确认已到期，需要重新准备') };
  }
  if (validation === undefined) {
    return blocked('预检缺失', []);
  }
  if (validation.ruleVersion !== prepared.ruleVersion) {
    return blocked('规则版本已变化，需要重新预检', []);
  }
  const gate = validationProblem(snapshot, validation, now);
  if (gate !== null) {
    return gate;
  }
  if (warningSet(validation).digest !== prepared.warningsDigest) {
    return { ok: false, error: logicalError('CONFIRMATION_STALE', '需要确认的警告集合已变化') };
  }
  const acknowledged = sortedUnique(request.acknowledgedWarningIds ?? []);
  if (
    acknowledged.length !== prepared.requiredWarningIds.length ||
    !acknowledged.every((id, index) => id === prepared.requiredWarningIds[index])
  ) {
    return {
      ok: false,
      error: logicalError('CONFIRMATION_STALE', '警告确认与所需集合不一致（缺项或增项），需要重新确认'),
    };
  }
  return { ok: true, value: { params: prepared.params, requiredWarningIds: prepared.requiredWarningIds } };
}

/** 卡片状态机：只允许设计 6.2 节的边，其余一律 INVALID_FIELD 并写明当前状态与事件。 */
export function nextSurfaceStatus(current: SurfaceStatus, event: SurfaceEvent): Result<SurfaceStatus> {
  const next = SURFACE_TRANSITIONS[current][event];
  if (next === undefined) {
    return {
      ok: false,
      error: logicalError('INVALID_FIELD', '卡片状态不允许该事件', {
        detail: `当前状态 ${current}，事件 ${event}`,
      }),
    };
  }
  return { ok: true, value: next };
}

/** 操作状态机：先标记 unknown 才能对账；succeeded / partial / failed 是终态。 */
export function nextOperationStatus(
  current: OperationStatus | 'none',
  event: OperationEvent,
): Result<OperationStatus> {
  const next = OPERATION_TRANSITIONS[current][event];
  if (next === undefined) {
    return {
      ok: false,
      error: logicalError('INVALID_FIELD', '操作状态不允许该事件', {
        detail: `当前状态 ${current}，事件 ${event}`,
      }),
    };
  }
  return { ok: true, value: next };
}

/** 逐项结果的汇总：任一未知即未知；成功与失败并存为部分；空批次按失败。 */
export function summarizeItems(
  items: ReadonlyArray<{ status: 'succeeded' | 'failed' | 'unknown' }>,
): OperationStatus {
  if (items.length === 0) {
    return 'failed';
  }
  if (items.some((item) => item.status === 'unknown')) {
    return 'unknown';
  }
  if (items.every((item) => item.status === 'succeeded')) {
    return 'succeeded';
  }
  if (items.every((item) => item.status === 'failed')) {
    return 'failed';
  }
  return 'partial';
}

/** 操作去重键：范围、卡片与操作号的规范形式，任一不同都得到不同的键。 */
export function operationKey(scope: Scope, surfaceId: string, operationId: string): string {
  return canonicalize({
    tenantId: scope.tenantId,
    actorId: scope.actorId,
    sessionId: scope.sessionId,
    surfaceId,
    operationId,
  });
}

/** 请求摘要：规范化的 sha256，用于判定同一操作号是否带了不同内容；顶层 undefined 视同缺省。 */
export function requestDigest(request: DispatchIntent): string {
  const material: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request)) {
    if (value !== undefined) {
      Object.defineProperty(material, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return sha256Hex(canonicalize(material));
}
