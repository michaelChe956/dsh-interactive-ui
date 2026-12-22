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
  type IUIError,
  type OperationStatus,
  type Result,
  type Scope,
  type SurfaceSnapshot,
  type SurfaceStatus,
  type ValidationState,
} from '@iui/protocol';

import { projectFields } from './actions.js';
import { isPlainObject, randomHex } from './catalog.js';
import {
  type ActionBinding,
  copyJsonObject,
  copyJsonValue,
  deepFreeze,
  describeToken,
  descriptorProblem,
  effectivePrepare,
  escapeSegment,
  inputError,
  isNonEmptyString,
  logicalError,
  scalarBoundaryProblem,
  scopeComplete,
  statusProblem,
} from './ports.js';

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
  /** 生效的确认要求为 none 时为 null。 */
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
  /** 宿主自备的确认引用；不给则模块签发。 */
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

function blocked(detail: string, issues: readonly Issue[]): Result<never> {
  return {
    ok: false,
    error: logicalError('VALIDATION_BLOCKED', '预检缺失、已失效或存在阻断项', {
      detail,
      data: { issues: [...issues] },
    }),
  };
}

/**
 * 操作的预检门禁（预检存在），比草稿的新鲜度更严：三版本必须与卡片对得上，
 * 必须有可解析的期限且 now < expiresAt（没有期限的预检不能反复用来签发和执行确认），且没有 error。
 * 预检里的字符串先过 JSON 边界（警告 ID 的摘要材料取自这里，含孤立代理项就不能规范化）→ INVALID_FIELD。
 * 失效时阻断且不带问题；含 error 时阻断并带上问题列表。通过时返回 null。
 */
function validationProblem(
  snapshot: SurfaceSnapshot,
  validation: ValidationState,
  now: number,
): Result<never> | null {
  // 只核对会被消费的材料：版本、期限与问题列表的已知字段逐项过边界，不复制整份预检，也不读取附加字段。
  for (const [value, path] of [
    [validation.templateFingerprint, '/validation/templateFingerprint'],
    [validation.sourceVersion, '/validation/sourceVersion'],
    [validation.ruleVersion, '/validation/ruleVersion'],
    [validation.dataRevision, '/validation/dataRevision'],
    [validation.expiresAt, '/validation/expiresAt'],
  ] as Array<[unknown, string]>) {
    // 缺省的字段由后面的判定报告（例如没有期限），不在这里当成非法值
    if (value === undefined) continue;
    const problem = scalarBoundaryProblem(value, path);
    if (problem !== null) {
      return { ok: false, error: problem };
    }
  }
  const issueProblem = validationIssuesProblem(validation.issues);
  if (issueProblem !== null) {
    return { ok: false, error: issueProblem };
  }
  const origin = snapshot.origin;
  const versionsMatch =
    validation.dataRevision === snapshot.revision &&
    isNonEmptyString(validation.templateFingerprint) &&
    validation.templateFingerprint === origin?.templateFingerprint &&
    isNonEmptyString(validation.sourceVersion) &&
    validation.sourceVersion === origin?.sourceVersion;
  if (!versionsMatch) {
    return blocked('预检已失效：数据版本、模板指纹或来源版本与卡片不匹配', []);
  }
  if (validation.expiresAt === undefined) {
    return blocked('预检没有期限', []);
  }
  const expiresAtMs = Date.parse(validation.expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    return blocked('预检期限不可解析', []);
  }
  if (!(now < expiresAtMs)) {
    return blocked('预检已到期', []);
  }
  if (validation.issues.some((item) => item.severity === 'error')) {
    return blocked('预检存在阻断项', validation.issues);
  }
  return null;
}

const ISSUE_SEVERITIES: Readonly<Record<Issue['severity'], true>> = { error: true, warning: true, info: true };
const ISSUE_SOURCES: Readonly<Record<NonNullable<Issue['source']>, true>> = { schema: true, provider: true };

/**
 * 问题列表里会被消费的字段：级别决定阻断与警告，文案、路径、规则版本与来源进入警告摘要。
 * 逐项过边界并核对取值，不复制条目，也不读取条目上的附加字段。
 */
function validationIssuesProblem(issues: readonly Issue[]): IUIError | null {
  if (!Array.isArray(issues)) {
    return logicalError('INVALID_FIELD', '值不是 JSON 可表示的类型：/validation/issues', { path: '/validation/issues' });
  }
  for (const [index, issue] of issues.entries()) {
    const base = `/validation/issues/${index}`;
    if (!isPlainObject(issue)) {
      return logicalError('INVALID_FIELD', `值不是普通对象：${base}`, { path: base });
    }
    if (typeof issue.severity !== 'string' || !Object.hasOwn(ISSUE_SEVERITIES, issue.severity)) {
      return logicalError('INVALID_FIELD', `值不是 JSON 可表示的类型：${base}/severity`, { path: `${base}/severity` });
    }
    if (issue.source !== undefined && !Object.hasOwn(ISSUE_SOURCES, String(issue.source))) {
      return logicalError('INVALID_FIELD', `值不是 JSON 可表示的类型：${base}/source`, { path: `${base}/source` });
    }
    const consumed: Array<[unknown, string]> = [
      [issue.message, `${base}/message`],
      [issue.path, `${base}/path`],
      [issue.ruleVersion, `${base}/ruleVersion`],
    ];
    for (const [value, path] of consumed) {
      if (value === undefined) continue;
      const problem = scalarBoundaryProblem(value, path);
      if (problem !== null) return problem;
    }
  }
  return null;
}

/**
 * 当前快照与输入下的规范化参数。字段值、输入与版本字符串都经过 JSON 边界（copyJsonValue）：
 * 可接受的值无损复制，不可规范化的值返回带路径的 INVALID_FIELD；没有来源版本时无法构成参数。
 * 字段值在参数里的键是读路径本身，诊断路径里它是 /params/fields 之下一个转义过的段。
 */
function buildParams(
  snapshot: SurfaceSnapshot,
  binding: ActionBinding,
  input: Record<string, unknown>,
): Result<OperationParams> {
  const sourceVersion = snapshot.origin?.sourceVersion;
  if (!isNonEmptyString(sourceVersion)) {
    return blocked('缺少来源版本', []);
  }
  const fields = projectFields(
    snapshot.data,
    binding,
    (pointer) => `/params/fields/${escapeSegment(pointer)}`,
  );
  if (!fields.ok) {
    return fields;
  }
  const copiedInput = copyJsonObject(input, '/input', new Set());
  if (!copiedInput.ok) {
    return copiedInput;
  }
  // 字段与输入已在拼装时逐项复制并校验；这里只让新增的两个版本字符串过边界，不复制整份参数。
  for (const [version, path] of [
    [binding.bindingVersion, '/params/bindingVersion'],
    [sourceVersion, '/params/sourceVersion'],
  ] as Array<[unknown, string]>) {
    const problem = scalarBoundaryProblem(version, path);
    if (problem !== null) {
      return { ok: false, error: problem };
    }
  }
  return { ok: true, value: { fields: fields.value, input: copiedInput.value, bindingVersion: binding.bindingVersion, sourceVersion } };
}

/**
 * 准备一次操作：状态与描述符门禁、预检门禁、规范化参数与摘要、必需警告、确认引用与到期。
 * 生效的确认要求取绑定与卡片当前描述符较严的一侧。返回的记录整体深冻结；
 * 宿主写入操作账时另行加上 consumed。
 */
export function prepareOperation(args: PrepareOperationArgs): Result<PreparedOperation> {
  const { scope, snapshot, binding, descriptor, input, validation, now } = args;
  const status = statusProblem(snapshot);
  if (status !== null) {
    return { ok: false, error: status };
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
  if (!params.ok) {
    return params;
  }
  const warnings = warningSet(validation);
  const prepared: PreparedOperation = {
    scope: deepFreeze({ tenantId: scope.tenantId, actorId: scope.actorId, sessionId: scope.sessionId }),
    surfaceId: snapshot.surfaceId,
    actionId: binding.actionId,
    revision: snapshot.revision,
    params: deepFreeze(params.value),
    paramsDigest: sha256Hex(canonicalize(params.value)),
    requiredWarningIds: deepFreeze(warnings.ids),
    warningsDigest: warnings.digest,
    ruleVersion: validation.ruleVersion,
    confirmationRef: null,
    confirmationExpiresAt: null,
    bindingVersion: binding.bindingVersion,
    sourceVersion: params.value.sourceVersion,
  };
  if (effectivePrepare(binding, snapshot) === 'required') {
    const injectedRef = args.confirmationRef;
    if (injectedRef !== undefined && !(isNonEmptyString(injectedRef) && injectedRef.trim().length > 0)) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '确认引用必须是非空字符串', { path: '/confirmationRef' }),
      };
    }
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
    prepared.confirmationRef = injectedRef ?? `confirm_${randomHex(12)}`;
    prepared.confirmationExpiresAt = new Date(expiresAtMs).toISOString();
  }
  // 记录里的其余标量（范围、卡片、动作、规则版本、确认引用）逐项过同一条边界，保证整份记录可以规范化；
  // 参数已在拼装时校验，这里不再为校验而复制整份记录。
  const scalars: Array<[unknown, string]> = [
    [prepared.scope.tenantId, '/scope/tenantId'],
    [prepared.scope.actorId, '/scope/actorId'],
    [prepared.scope.sessionId, '/scope/sessionId'],
    [prepared.surfaceId, '/surfaceId'],
    [prepared.actionId, '/actionId'],
    [prepared.revision, '/revision'],
    [prepared.paramsDigest, '/paramsDigest'],
    [prepared.warningsDigest, '/warningsDigest'],
    [prepared.ruleVersion, '/ruleVersion'],
    [prepared.confirmationRef, '/confirmationRef'],
    [prepared.confirmationExpiresAt, '/confirmationExpiresAt'],
    [prepared.bindingVersion, '/bindingVersion'],
    [prepared.sourceVersion, '/sourceVersion'],
  ];
  for (const [value, path] of scalars) {
    const problem = scalarBoundaryProblem(value, path);
    if (problem !== null) {
      return { ok: false, error: problem };
    }
  }
  for (const [index, id] of prepared.requiredWarningIds.entries()) {
    const problem = scalarBoundaryProblem(id, `/requiredWarningIds/${index}`);
    if (problem !== null) {
      return { ok: false, error: problem };
    }
  }
  return { ok: true, value: deepFreeze(prepared) };
}

/**
 * 受理前的全部本地判定；任一失败都不产生可执行结果，也不消费确认。
 * 通过时返回存量参数快照的深冻结副本（先核对它与摘要对应，不从最新草稿重建）与必需警告，
 * 供宿主写入操作账。生效的确认要求取绑定与卡片当前描述符较严的一侧。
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
        detail: `请求 ${describeToken(request.actionId, '动作 ID')}@${String(request.baseRevision)}，卡片 ${snapshot.revision}，准备记录 ${describeToken(prepared.actionId, '动作 ID')}@${prepared.revision}`,
      }),
    };
  }
  const status = statusProblem(snapshot);
  if (status !== null) {
    return { ok: false, error: status };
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
  if (!current.ok) {
    return current;
  }
  if (sha256Hex(canonicalize(current.value)) !== prepared.paramsDigest) {
    return {
      ok: false,
      error: logicalError('CONFIRMATION_STALE', '参数与确认时不一致，需要重新准备'),
    };
  }
  // 受理边界：存量参数快照必须是可规范化的 JSON，并且与它自己记录的摘要对应；改动过就不给执行许可。
  const stored = copyJsonValue(prepared.params, '/params');
  if (!stored.ok) {
    return stored;
  }
  if (!isPlainObject(stored.value)) {
    return {
      ok: false,
      error: logicalError('INVALID_FIELD', '存量参数快照不是对象', { path: '/params' }),
    };
  }
  if (sha256Hex(canonicalize(stored.value)) !== prepared.paramsDigest) {
    return {
      ok: false,
      error: logicalError('INVALID_FIELD', '存量参数快照与摘要不一致', { path: '/params' }),
    };
  }
  const requiredWarningIds = prepared.requiredWarningIds;
  if (!Array.isArray(requiredWarningIds) || requiredWarningIds.some((id) => !isNonEmptyString(id) || !id.isWellFormed())) {
    return {
      ok: false,
      error: logicalError('INVALID_FIELD', '存量记录的必需警告不是字符串数组', { path: '/requiredWarningIds' }),
    };
  }
  const approved: ExecutionApproval = {
    params: deepFreeze(stored.value),
    requiredWarningIds: deepFreeze([...requiredWarningIds]),
  };

  if (effectivePrepare(binding, snapshot) === 'none') {
    if (request.confirmationRef !== undefined) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '无需确认的动作不能带确认引用', { path: '/confirmationRef' }),
      };
    }
    if (request.acknowledgedWarningIds !== undefined) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', '无需确认的动作不能带警告确认', {
          path: '/acknowledgedWarningIds',
        }),
      };
    }
    return { ok: true, value: approved };
  }

  if (
    typeof prepared.confirmationRef === 'string' &&
    prepared.confirmationRef.trim().length === 0
  ) {
    return {
      ok: false,
      error: logicalError('INVALID_FIELD', '存量记录的确认引用不能为空', { path: '/confirmationRef' }),
    };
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
  const gate = validationProblem(snapshot, validation, now);
  if (gate !== null) {
    return gate;
  }
  if (validation.ruleVersion !== prepared.ruleVersion) {
    return blocked('规则版本已变化，需要重新预检', []);
  }
  if (warningSet(validation).digest !== prepared.warningsDigest) {
    return { ok: false, error: logicalError('CONFIRMATION_STALE', '需要确认的警告集合已变化') };
  }
  const acknowledged = sortedUnique(request.acknowledgedWarningIds ?? []);
  if (
    acknowledged.length !== requiredWarningIds.length ||
    !acknowledged.every((id, index) => id === requiredWarningIds[index])
  ) {
    return {
      ok: false,
      error: logicalError('CONFIRMATION_STALE', '警告确认与所需集合不一致（缺项或增项），需要重新确认'),
    };
  }
  return { ok: true, value: approved };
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

/**
 * 请求摘要：规范化的 sha256，用于判定同一操作号是否带了不同内容；顶层 undefined 视同缺省。
 * 请求不可规范化时原样抛出 `CanonicalizationError`（@iui/protocol）：不吞掉、不改写成别的错误，
 * 调用方在写入任何状态之前按该类型拒绝。
 */
export function requestDigest(request: DispatchIntent): string {
  const material: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request)) {
    if (value !== undefined) {
      Object.defineProperty(material, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return sha256Hex(canonicalize(material));
}
