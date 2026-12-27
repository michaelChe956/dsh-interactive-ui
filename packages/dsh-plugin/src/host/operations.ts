/**
 * 原生宿主的操作存储端口与记录表访问（P03b）。
 *
 * 端口与 Studio 的 MySQL 存储共享语义：卡片、锚点、准备记录、操作账、变更去重、预检与来源引用
 * 都按「范围 + 标识」定位，ID 不替代授权；每次访问还要由宿主验证当前权限。
 * 本模块只做记录与表的映射和本地判定，事务调度在 sqlite.ts；不缓存任何宿主数据。
 *
 * JSON 列一律存规范 JSON 文本（@iui/protocol 的 canonicalize），读回时重新解析成全新对象，
 * 调用方拿不到内部缓冲。每一行在读出时逐列核对类型，损坏的行以 HOST_UNAVAILABLE 报告而不是静默错读。
 */
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { canonicalize, IUI_ERRORS } from '@iui/protocol';
import type {
  ActionKind,
  IUIErrorCode,
  IUIError,
  Issue,
  OperationStatus,
  Scope,
  SurfaceSnapshot,
  SurfaceStatus,
} from '@iui/protocol';
import type { ConfirmationRecord, PreparedOperation } from '@iui/core';
import { isVersionedAgentDigest } from './service.js';

/** 存储错误：带 IUI 逻辑码与可选细分，宿主用它把失败转成协议错误。 */
export class HostStoreError extends Error {
  readonly code: IUIErrorCode;
  readonly detail: string | undefined;

  constructor(code: IUIErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'HostStoreError';
    this.code = code;
    this.detail = detail;
  }

  /** 转成只带安全信息的协议错误。 */
  toIUIError(): IUIError {
    return { code: this.code, message: this.message, ...(this.detail === undefined ? {} : { detail: this.detail }) };
  }
}

/**
 * 卡片的发布状态：创建命令已落库但还没有匹配的成功 tool/result 时是 pending（待核对），
 * 匹配到的成功结果提交后才是 published；确认失败或未发布超时后转 failed 并清理。
 */
export type Publication = 'pending' | 'published' | 'failed';

/** 卡片记录：范围 + surfaceId 定位，创建调用键在范围内唯一。 */
export interface SurfaceRecord {
  scope: Scope;
  surfaceId: string;
  /** 创建这次卡片的工具调用标识；重放同一调用只返回第一次保存的回执。 */
  createCallId: string;
  createToolName: string;
  /** 模板卡的模板引用（id@version）；内联卡为 null。 */
  templateRef: string | null;
  revision: number;
  status: SurfaceStatus;
  publication: Publication;
  /** 当前公开快照；revision 与 status 与本记录的同名字段一致。不含预检与回执，它们另行组合。 */
  snapshot: SurfaceSnapshot;
  /** 同卡获准的不可变初值，重开历史时注入控制器。 */
  initialData: Record<string, unknown>;
  /** 人工修改保护路径，防 AI 覆盖。 */
  protectedPaths: string[];
  createdAt: number;
  updatedAt: number;
  /** 到期时刻（毫秒）；null 表示不按时间到期。 */
  expiresAt: number | null;
}

/** 锚点记录：范围 + 创建调用键唯一，关联卡片与发布证据。 */
export interface AnchorRecord {
  scope: Scope;
  createCallId: string;
  surfaceId: string;
  createToolName: string;
  publication: Publication;
  /** 创建命令完整参数的摘要：同一创建调用号带了不同内容即为冲突。 */
  requestDigest: string;
  /** 已提交的成功 tool/result 序号；尚未发布时为 null。 */
  resultSeq: number | null;
  createdAt: number;
  updatedAt: number;
}

/** 准备记录：不可变的参数快照、必需警告与确认引用；准备记录与确认引用分离。 */
export interface PrepareRecord {
  prepareId: string;
  scope: Scope;
  surfaceId: string;
  actionId: string;
  /** 准备时的卡片版本。 */
  revision: number;
  /** 规范化的冻结参数。 */
  params: Record<string, unknown>;
  paramsDigest: string;
  requiredWarningIds: string[];
  warningsDigest: string;
  /** 准备时提交的额外输入（白名单键）。 */
  frozenInput: Record<string, unknown>;
  /** 回给界面的确认问题与警告。 */
  issues: Issue[];
  warnings: Issue[];
  ruleVersion: string;
  bindingVersion: string;
  sourceVersion: string;
  confirmationRef: string | null;
  confirmationExpiresAt: string | null;
  consumed: boolean;
  /** 同卡片同动作的更新准备使旧记录失效。 */
  superseded: boolean;
  createdAt: number;
}

/** 逐项结果：每项有稳定 ID、来源版本、结果状态与脱敏依据。 */
export interface OperationItem {
  id: string;
  sourceVersion?: string;
  status: 'succeeded' | 'failed' | 'unknown';
  receipt?: Record<string, unknown>;
}

/** 操作账记录：范围 + 卡片 + 操作号唯一，冻结输入与参数快照或其持久引用。 */
export interface OperationRecord {
  scope: Scope;
  surfaceId: string;
  operationId: string;
  actionId: string;
  kind: ActionKind;
  baseRevision: number;
  /** 请求摘要：同一操作号带了不同内容即为冲突。 */
  requestDigest: string;
  frozenInput: Record<string, unknown>;
  params: Record<string, unknown>;
  paramsDigest: string;
  requiredWarningIds: string[];
  acknowledgedWarningIds: string[];
  /** agent 投递在受理时冻结的消息；其他动作为 null。 */
  delivery: Record<string, unknown> | null;
  prepareId: string | null;
  status: OperationStatus;
  /** 单调递增；重试与回执按它去重。 */
  statusVersion: number;
  /** 下游幂等键，默认等于 operationId。 */
  downstreamRequestId: string;
  receipt: Record<string, unknown> | null;
  items: OperationItem[];
  errorCode: IUIErrorCode | null;
  createdAt: number;
  updatedAt: number;
}

/** 变更去重记录：范围 + 卡片 + mutationId 唯一，同键不同内容为冲突。 */
export interface MutationRecord {
  scope: Scope;
  surfaceId: string;
  mutationId: string;
  baseRevision: number;
  requestDigest: string;
  resultRevision: number;
  /** 这次保存成功时的公开快照；重试同一变更时原样返回。 */
  result: SurfaceSnapshot;
  createdAt: number;
}

/** 预检记录：卡片 + 数据版本 + 模板指纹 + 业务源版本下的有效结果。 */
export interface ValidationRecord {
  scope: Scope;
  surfaceId: string;
  dataRevision: number;
  templateFingerprint: string;
  sourceVersion: string;
  ruleVersion: string;
  issues: Issue[];
  /** ISO 时刻。 */
  expiresAt: string;
}

export type OutboxKind = 'execute' | 'reconcile';

/** outbox 任务：事务内登记的执行或对账工作，按唯一键去重，领取带租约。 */
export interface OutboxTask {
  kind: OutboxKind;
  scope: Scope;
  surfaceId: string;
  operationId: string;
  payload: Record<string, unknown>;
  claimEpoch: number;
  attempt: number;
  claimUntil: number | null;
  createdAt: number;
  completedAt: number | null;
}

/** outbox 任务的定位键。 */
export type OutboxKey = Pick<OutboxTask, 'kind' | 'scope' | 'surfaceId' | 'operationId'>;

/** 可恢复操作的定位。 */
export interface RecoverableOperation {
  scope: Scope;
  surfaceId: string;
  operationId: string;
}

/** 事务内的记录读写；只能在 transaction 的回调里使用。 */
export interface OperationTx {
  getSurface(scope: Scope, surfaceId: string): SurfaceRecord | null;
  getSurfaceByCall(scope: Scope, createCallId: string): SurfaceRecord | null;
  putSurface(record: SurfaceRecord): void;
  /** 按期望版本条件更新；影响一行返回 true，版本不符返回 false。 */
  updateSurface(scope: Scope, surfaceId: string, expectedRevision: number, next: SurfaceRecord): boolean;
  deleteSurface(scope: Scope, surfaceId: string): boolean;
  /** 全部卡片，按创建时间升序；供到期清理与发布对账使用。 */
  listSurfaces(): SurfaceRecord[];
  getAnchorByCall(scope: Scope, createCallId: string): AnchorRecord | null;
  putAnchor(record: AnchorRecord): void;
  /** 按期望发布状态条件更新。 */
  updateAnchor(scope: Scope, createCallId: string, expected: Publication, next: AnchorRecord): boolean;
  /** 指定发布状态的全部锚点，按创建时间升序。 */
  listAnchors(publication: Publication): AnchorRecord[];
  getPrepare(scope: Scope, surfaceId: string, prepareId: string): PrepareRecord | null;
  /** 按确认引用找准备记录。 */
  getPrepareByConfirmation(scope: Scope, surfaceId: string, confirmationRef: string): PrepareRecord | null;
  /** 同卡片同动作里数据版本最高、最新的一条准备记录。 */
  latestPrepare(scope: Scope, surfaceId: string, actionId: string): PrepareRecord | null;
  putPrepare(record: PrepareRecord): void;
  /** 一次性消费确认；影响一行返回 true。 */
  consumePrepare(scope: Scope, surfaceId: string, prepareId: string): boolean;
  /** 使同卡片同动作的其他准备失效，返回失效条数。 */
  supersedePrepares(scope: Scope, surfaceId: string, actionId: string, keepPrepareId: string): number;
  getOperation(scope: Scope, surfaceId: string, operationId: string): OperationRecord | null;
  putOperation(record: OperationRecord): void;
  /** 按期望 status_version 条件更新。 */
  updateOperation(
    scope: Scope,
    surfaceId: string,
    operationId: string,
    expectedStatusVersion: number,
    next: OperationRecord,
  ): boolean;
  /** 同卡片的操作，按更新时间升序。 */
  listOperations(scope: Scope, surfaceId: string): OperationRecord[];
  getMutation(scope: Scope, surfaceId: string, mutationId: string): MutationRecord | null;
  putMutation(record: MutationRecord): void;
  getValidation(scope: Scope, surfaceId: string, dataRevision: number): ValidationRecord | null;
  /** 数据版本最高的一条预检。 */
  latestValidation(scope: Scope, surfaceId: string): ValidationRecord | null;
  putValidation(record: ValidationRecord): void;
  /** 同一 (kind, 范围, 卡片, 操作号) 已存在时视为幂等，不报错也不覆盖已有行。 */
  enqueueOutbox(task: OutboxTask): void;
  getOutboxTask(key: OutboxKey): OutboxTask | null;
  /** 按主键设完成时刻（首次写入生效）；不存在时静默成功。 */
  completeOutbox(key: OutboxKey, now: number): void;
}

/** 宿主操作存储：记录访问在事务里，队列与恢复操作在事务外。 */
export interface OperationStore {
  readonly file: string;
  readonly schemaVersion: number;
  /**
   * 在一个 BEGIN IMMEDIATE … COMMIT 里执行 fn；fn 抛错或存储出错时 ROLLBACK 并原样抛出。
   * 同一存储的事务串行执行；回调期间调用本存储的非事务方法或再开事务都被拒绝。
   */
  transaction<T>(fn: (tx: OperationTx) => Promise<T>): Promise<T>;
  /** 事务外的单条读取，与事务内的同名方法等价；事务进行中被拒绝。 */
  getSurface(scope: Scope, surfaceId: string): Promise<SurfaceRecord | null>;
  getSurfaceByCall(scope: Scope, createCallId: string): Promise<SurfaceRecord | null>;
  getAnchorByCall(scope: Scope, createCallId: string): Promise<AnchorRecord | null>;
  getPrepare(scope: Scope, surfaceId: string, prepareId: string): Promise<PrepareRecord | null>;
  getOperation(scope: Scope, surfaceId: string, operationId: string): Promise<OperationRecord | null>;
  listOperations(scope: Scope, surfaceId: string): Promise<OperationRecord[]>;
  getMutation(scope: Scope, surfaceId: string, mutationId: string): Promise<MutationRecord | null>;
  latestValidation(scope: Scope, surfaceId: string): Promise<ValidationRecord | null>;
  /** 领取未完成且租约空闲的任务；同一事务里抬高 attempt 与 claim_epoch 并设置新租约。 */
  claimOutbox(limit: number, now: number): Promise<OutboxTask[]>;
  completeOutbox(key: OutboxKey, now: number): Promise<void>;
  /** 需要核对或补做的操作：unknown；pending 且未领取、领取过期或没有 outbox 行。 */
  listRecoverable(now: number): RecoverableOperation[];
  close(): Promise<void>;
}

/** 由 @iui/core 的准备结果生成存储记录；确认引用与参数快照原样保留。 */
export function prepareRecordFrom(
  prepared: PreparedOperation,
  extra: {
    prepareId: string;
    frozenInput: Record<string, unknown>;
    issues: Issue[];
    warnings: Issue[];
    createdAt: number;
  },
): PrepareRecord {
  return {
    prepareId: extra.prepareId,
    scope: { tenantId: prepared.scope.tenantId, actorId: prepared.scope.actorId, sessionId: prepared.scope.sessionId },
    surfaceId: prepared.surfaceId,
    actionId: prepared.actionId,
    revision: prepared.revision,
    params: { ...prepared.params },
    paramsDigest: prepared.paramsDigest,
    requiredWarningIds: [...prepared.requiredWarningIds],
    warningsDigest: prepared.warningsDigest,
    frozenInput: extra.frozenInput,
    issues: extra.issues,
    warnings: extra.warnings,
    ruleVersion: prepared.ruleVersion,
    bindingVersion: prepared.bindingVersion,
    sourceVersion: prepared.sourceVersion,
    confirmationRef: prepared.confirmationRef,
    confirmationExpiresAt: prepared.confirmationExpiresAt,
    consumed: false,
    superseded: false,
    createdAt: extra.createdAt,
  };
}

/** 把存储记录还原成执行门禁需要的确认记录。 */
export function toConfirmationRecord(record: PrepareRecord): ConfirmationRecord {
  return {
    scope: { ...record.scope },
    surfaceId: record.surfaceId,
    actionId: record.actionId,
    revision: record.revision,
    params: record.params,
    paramsDigest: record.paramsDigest,
    requiredWarningIds: [...record.requiredWarningIds],
    warningsDigest: record.warningsDigest,
    ruleVersion: record.ruleVersion,
    confirmationRef: record.confirmationRef,
    confirmationExpiresAt: record.confirmationExpiresAt,
    bindingVersion: record.bindingVersion,
    sourceVersion: record.sourceVersion,
    consumed: record.consumed,
  };
}

/** node:sqlite 返回的一行：列名到值的映射。 */
type Row = Record<string, unknown>;

const SURFACE_STATUS_TABLE: Readonly<Record<SurfaceStatus, true>> = {
  open: true,
  submitting: true,
  uncertain: true,
  submitted: true,
  partial: true,
  closed: true,
  expired: true,
};
const OPERATION_STATUS_TABLE: Readonly<Record<OperationStatus, true>> = {
  pending: true,
  succeeded: true,
  partial: true,
  failed: true,
  unknown: true,
};
const PUBLICATION_TABLE: Readonly<Record<Publication, true>> = { pending: true, published: true, failed: true };
const ACTION_KIND_TABLE: Readonly<Record<ActionKind, true>> = { local: true, agent: true, tool: true };
const OUTBOX_KIND_TABLE: Readonly<Record<OutboxKind, true>> = { execute: true, reconcile: true };

function isMember(table: Readonly<Record<string, true>>, value: unknown): boolean {
  return typeof value === 'string' && Object.hasOwn(table, value);
}

function assertText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HostStoreError('INVALID_FIELD', `${label}必须是非空字符串`, 'bad_key');
  }
  return value;
}

function assertRevision(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HostStoreError('INVALID_FIELD', `${label}必须是非负安全整数`, 'bad_revision');
  }
  return value;
}

function assertTimestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new HostStoreError('INVALID_FIELD', `${label}必须是安全整数毫秒`, 'bad_timestamp');
  }
  return value;
}

/** 范围三个字段都必须是非空字符串，否则记录无法按主键定位。 */
function scopeArgs(scope: Scope): [string, string, string] {
  if (typeof scope !== 'object' || scope === null) {
    throw new HostStoreError('INVALID_FIELD', '范围必须是对象', 'bad_key');
  }
  return [
    assertText(scope.tenantId, '范围的 tenantId'),
    assertText(scope.actorId, '范围的 actorId'),
    assertText(scope.sessionId, '范围的 sessionId'),
  ];
}

/** 包内唯一的外部形状守卫：调用方改不动它的判定。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 规范 JSON 文本；不可规范化的值在写入前拒绝，不写半条记录。 */
function jsonText(value: unknown, label: string): string {
  try {
    return canonicalize(value);
  } catch (error) {
    throw new HostStoreError('INVALID_FIELD', `${label}不是可规范化的 JSON：${String(error)}`, 'not_jsonable');
  }
}

function corruptRow(column: string): HostStoreError {
  return new HostStoreError('HOST_UNAVAILABLE', `存储记录的列 ${column} 损坏`, 'corrupt_row');
}

function rowText(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw corruptRow(column);
  return value;
}

function rowTextOrNull(row: Row, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== 'string') throw corruptRow(column);
  return value;
}

function rowInt(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw corruptRow(column);
  return value;
}

function rowIntOrNull(row: Row, column: string): number | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw corruptRow(column);
  return value;
}

function rowObject(row: Row, column: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rowText(row, column));
  } catch {
    throw corruptRow(column);
  }
  if (!isPlainObject(parsed)) throw corruptRow(column);
  return parsed;
}

function rowArray(row: Row, column: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rowText(row, column));
  } catch {
    throw corruptRow(column);
  }
  if (!Array.isArray(parsed)) throw corruptRow(column);
  return parsed;
}

function rowStrings(row: Row, column: string): string[] {
  const values = rowArray(row, column);
  if (!values.every((item): item is string => typeof item === 'string')) throw corruptRow(column);
  return values;
}

function rowEnum<B extends string>(row: Row, column: string, table: Readonly<Record<string, true>>): B {
  const value = rowText(row, column);
  if (!isMember(table, value)) throw corruptRow(column);
  return value as B;
}

/** 快照只认协议与目录版本齐全、状态合法的对象；其余按损坏行报告。 */
function snapshotFromRow(row: Row): SurfaceSnapshot {
  const snapshot = rowObject(row, 'snapshot_json');
  const { protocol, catalog, surfaceId, revision, status } = snapshot;
  if (
    protocol !== 'iui/1.0' ||
    catalog !== 'base/1' ||
    typeof surfaceId !== 'string' ||
    typeof revision !== 'number' ||
    !isMember(SURFACE_STATUS_TABLE, status)
  ) {
    throw corruptRow('snapshot_json');
  }
  return snapshot as unknown as SurfaceSnapshot;
}

/** 错误码只认协议错误码表里的取值。 */
function errorCodeFromRow(row: Row): IUIErrorCode | null {
  const value = rowTextOrNull(row, 'error_code');
  if (value === null) return null;
  if (!Object.hasOwn(IUI_ERRORS, value)) throw corruptRow('error_code');
  return value as IUIErrorCode;
}

function scopeOfRow(row: Row): Scope {
  return { tenantId: rowText(row, 'tenant_id'), actorId: rowText(row, 'actor_id'), sessionId: rowText(row, 'session_id') };
}

function surfaceFromRow(row: Row): SurfaceRecord {
  return {
    scope: scopeOfRow(row),
    surfaceId: rowText(row, 'surface_id'),
    createCallId: rowText(row, 'create_call_id'),
    createToolName: rowText(row, 'create_tool_name'),
    templateRef: rowTextOrNull(row, 'template_ref'),
    revision: rowInt(row, 'revision'),
    status: rowEnum<SurfaceStatus>(row, 'status', SURFACE_STATUS_TABLE),
    publication: rowEnum<Publication>(row, 'publication', PUBLICATION_TABLE),
    snapshot: snapshotFromRow(row),
    initialData: rowObject(row, 'initial_json'),
    protectedPaths: rowStrings(row, 'protected_json'),
    createdAt: rowInt(row, 'created_at'),
    updatedAt: rowInt(row, 'updated_at'),
    expiresAt: rowIntOrNull(row, 'expires_at'),
  };
}

function anchorFromRow(row: Row): AnchorRecord {
  return {
    scope: scopeOfRow(row),
    createCallId: rowText(row, 'create_call_id'),
    surfaceId: rowText(row, 'surface_id'),
    createToolName: rowText(row, 'create_tool_name'),
    publication: rowEnum<Publication>(row, 'publication', PUBLICATION_TABLE),
    requestDigest: rowText(row, 'request_digest'),
    resultSeq: rowIntOrNull(row, 'result_seq'),
    createdAt: rowInt(row, 'created_at'),
    updatedAt: rowInt(row, 'updated_at'),
  };
}

function prepareFromRow(row: Row): PrepareRecord {
  // 问题与警告列表由宿主按协议生成
  const issues = rowArray(row, 'issues_json') as Issue[];
  const warnings = rowArray(row, 'warnings_json') as Issue[];
  return {
    scope: scopeOfRow(row),
    surfaceId: rowText(row, 'surface_id'),
    prepareId: rowText(row, 'prepare_id'),
    actionId: rowText(row, 'action_id'),
    revision: rowInt(row, 'data_revision'),
    params: rowObject(row, 'params_json'),
    paramsDigest: rowText(row, 'params_digest'),
    requiredWarningIds: rowStrings(row, 'warning_ids_json'),
    warningsDigest: rowText(row, 'warnings_digest'),
    frozenInput: rowObject(row, 'frozen_input'),
    issues,
    warnings,
    ruleVersion: rowText(row, 'rule_version'),
    bindingVersion: rowText(row, 'binding_version'),
    sourceVersion: rowText(row, 'source_version'),
    confirmationRef: rowTextOrNull(row, 'confirmation_ref'),
    confirmationExpiresAt: rowTextOrNull(row, 'confirmation_expires_at'),
    consumed: rowInt(row, 'consumed') === 1,
    superseded: rowInt(row, 'superseded') === 1,
    createdAt: rowInt(row, 'created_at'),
  };
}

function operationFromRow(row: Row): OperationRecord {
  // 逐项结果由宿主执行器生成
  const items = rowArray(row, 'items_json') as OperationItem[];
  return {
    scope: scopeOfRow(row),
    surfaceId: rowText(row, 'surface_id'),
    operationId: rowText(row, 'operation_id'),
    actionId: rowText(row, 'action_id'),
    kind: rowEnum<ActionKind>(row, 'kind', ACTION_KIND_TABLE),
    baseRevision: rowInt(row, 'base_revision'),
    requestDigest: rowText(row, 'request_digest'),
    frozenInput: rowObject(row, 'frozen_input'),
    params: rowObject(row, 'params_json'),
    paramsDigest: rowText(row, 'params_digest'),
    requiredWarningIds: rowStrings(row, 'required_warning_ids_json'),
    acknowledgedWarningIds: rowStrings(row, 'acknowledged_warning_ids_json'),
    delivery: row.delivery_json === null ? null : rowObject(row, 'delivery_json'),
    prepareId: rowTextOrNull(row, 'prepare_id'),
    status: rowEnum<OperationStatus>(row, 'status', OPERATION_STATUS_TABLE),
    statusVersion: rowInt(row, 'status_version'),
    downstreamRequestId: rowText(row, 'downstream_request_id'),
    receipt: row.receipt_json === null ? null : rowObject(row, 'receipt_json'),
    items,
    errorCode: errorCodeFromRow(row),
    createdAt: rowInt(row, 'created_at'),
    updatedAt: rowInt(row, 'updated_at'),
  };
}

function mutationFromRow(row: Row): MutationRecord {
  return {
    scope: scopeOfRow(row),
    surfaceId: rowText(row, 'surface_id'),
    mutationId: rowText(row, 'mutation_id'),
    baseRevision: rowInt(row, 'base_revision'),
    requestDigest: rowText(row, 'request_digest'),
    resultRevision: rowInt(row, 'result_revision'),
    result: snapshotFromRow({ ...row, snapshot_json: rowText(row, 'result_json') }),
    createdAt: rowInt(row, 'created_at'),
  };
}

function validationFromRow(row: Row): ValidationRecord {
  // 问题列表由宿主预检生成
  const issues = rowArray(row, 'issues_json') as Issue[];
  return {
    scope: scopeOfRow(row),
    surfaceId: rowText(row, 'surface_id'),
    dataRevision: rowInt(row, 'data_revision'),
    templateFingerprint: rowText(row, 'template_fingerprint'),
    sourceVersion: rowText(row, 'source_version'),
    ruleVersion: rowText(row, 'rule_version'),
    issues,
    expiresAt: rowText(row, 'expires_at'),
  };
}

function outboxFromRow(row: Row): OutboxTask {
  return {
    kind: rowEnum<OutboxKind>(row, 'kind', OUTBOX_KIND_TABLE),
    scope: scopeOfRow(row),
    surfaceId: rowText(row, 'surface_id'),
    operationId: rowText(row, 'operation_id'),
    payload: rowObject(row, 'payload_json'),
    claimEpoch: rowInt(row, 'claim_epoch'),
    attempt: rowInt(row, 'attempt'),
    claimUntil: rowIntOrNull(row, 'claim_until'),
    createdAt: rowInt(row, 'created_at'),
    completedAt: rowIntOrNull(row, 'completed_at'),
  };
}

function recoverableFromRow(row: Row): RecoverableOperation {
  return {
    scope: scopeOfRow(row),
    surfaceId: rowText(row, 'surface_id'),
    operationId: rowText(row, 'operation_id'),
  };
}

/** SQLite 的唯一性约束冲突（主键 1555、唯一索引 2067）。 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'errcode' in error &&
    typeof error.errcode === 'number' &&
    (error.errcode === 1555 || error.errcode === 2067)
  );
}

/** 连接已关闭时 node:sqlite 抛出的状态错误。 */
function isClosedDatabase(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ERR_INVALID_STATE';
}

/**
 * 把存储层的异常归类：唯一性冲突转成 DUPLICATE_CONFLICT，已关闭的连接转成 HOST_UNAVAILABLE，
 * 其余错误带上下文后以 HOST_UNAVAILABLE 抛出；存储错误本身原样穿透。
 */
function translateError(error: unknown, what: string): never {
  if (error instanceof HostStoreError) throw error;
  if (isUniqueViolation(error)) throw new HostStoreError('DUPLICATE_CONFLICT', `${what}已存在`, 'duplicate_key');
  if (isClosedDatabase(error)) throw new HostStoreError('HOST_UNAVAILABLE', '存储已关闭', 'store_closed');
  const message = error instanceof Error ? error.message : String(error);
  throw new HostStoreError('HOST_UNAVAILABLE', `${what}失败：${message}`, 'storage_error');
}

/** 影响行数判定：恰好一行才算命中。 */
function hitOne(changes: number | bigint): boolean {
  const count = Number(changes);
  if (count === 0) return false;
  if (count === 1) return true;
  throw new HostStoreError('HOST_UNAVAILABLE', `条件更新影响了 ${count} 行`, 'unexpected_row_count');
}

function assertSurface(record: SurfaceRecord): void {
  scopeArgs(record.scope);
  assertText(record.surfaceId, '卡片 ID');
  assertText(record.createCallId, '创建调用标识');
  assertText(record.createToolName, '创建工具名');
  if (record.templateRef !== null) assertText(record.templateRef, '模板引用');
  assertRevision(record.revision, '卡片版本');
  assertTimestamp(record.createdAt, '创建时刻');
  assertTimestamp(record.updatedAt, '更新时刻');
  if (record.expiresAt !== null) assertTimestamp(record.expiresAt, '到期时刻');
  if (!isMember(SURFACE_STATUS_TABLE, record.status)) {
    throw new HostStoreError('INVALID_FIELD', '卡片状态不在允许的取值内', 'bad_status');
  }
  if (!isMember(PUBLICATION_TABLE, record.publication)) {
    throw new HostStoreError('INVALID_FIELD', '发布状态不在允许的取值内', 'bad_status');
  }
}

function assertAnchor(record: AnchorRecord): void {
  scopeArgs(record.scope);
  assertText(record.createCallId, '创建调用标识');
  assertText(record.surfaceId, '卡片 ID');
  assertText(record.createToolName, '创建工具名');
  assertText(record.requestDigest, '创建请求摘要');
  assertTimestamp(record.createdAt, '创建时刻');
  assertTimestamp(record.updatedAt, '更新时刻');
  if (record.resultSeq !== null) assertRevision(record.resultSeq, '结果序号');
  if (!isMember(PUBLICATION_TABLE, record.publication)) {
    throw new HostStoreError('INVALID_FIELD', '发布状态不在允许的取值内', 'bad_status');
  }
}

function assertPrepare(record: PrepareRecord): void {
  scopeArgs(record.scope);
  assertText(record.surfaceId, '卡片 ID');
  assertText(record.prepareId, '准备标识');
  assertText(record.actionId, '动作 ID');
  assertRevision(record.revision, '数据版本');
  assertText(record.paramsDigest, '参数摘要');
  assertText(record.warningsDigest, '警告摘要');
  assertText(record.ruleVersion, '规则版本');
  assertText(record.bindingVersion, '绑定版本');
  assertText(record.sourceVersion, '来源版本');
  assertTimestamp(record.createdAt, '创建时刻');
}

function assertOperation(record: OperationRecord): void {
  scopeArgs(record.scope);
  assertText(record.surfaceId, '卡片 ID');
  assertText(record.operationId, '操作编号');
  assertText(record.actionId, '动作 ID');
  assertRevision(record.baseRevision, '基线版本');
  assertText(record.requestDigest, '请求摘要');
  assertText(record.paramsDigest, '参数摘要');
  assertRevision(record.statusVersion, '状态版本');
  assertText(record.downstreamRequestId, '下游请求标识');
  assertTimestamp(record.createdAt, '创建时刻');
  assertTimestamp(record.updatedAt, '更新时刻');
  if (!isMember(ACTION_KIND_TABLE, record.kind)) {
    throw new HostStoreError('INVALID_FIELD', '动作类别不在允许的取值内', 'bad_status');
  }
  if (!isMember(OPERATION_STATUS_TABLE, record.status)) {
    throw new HostStoreError('INVALID_FIELD', '操作状态不在允许的取值内', 'bad_status');
  }
}

function assertMutation(record: MutationRecord): void {
  scopeArgs(record.scope);
  assertText(record.surfaceId, '卡片 ID');
  assertText(record.mutationId, '变更标识');
  assertRevision(record.baseRevision, '基线版本');
  assertRevision(record.resultRevision, '结果版本');
  assertText(record.requestDigest, '请求摘要');
  if (!isPlainObject(record.result)) throw new HostStoreError('INVALID_FIELD', '变更记录的结果快照必须是对象', 'bad_result');
  assertTimestamp(record.createdAt, '创建时刻');
}

function assertValidation(record: ValidationRecord): void {
  scopeArgs(record.scope);
  assertText(record.surfaceId, '卡片 ID');
  assertRevision(record.dataRevision, '数据版本');
  assertText(record.templateFingerprint, '模板指纹');
  assertText(record.sourceVersion, '来源版本');
  assertText(record.ruleVersion, '规则版本');
  if (typeof record.expiresAt !== 'string' || Number.isNaN(Date.parse(record.expiresAt))) {
    throw new HostStoreError('INVALID_FIELD', '预检期限必须是可解析的 ISO 时刻', 'bad_expiry');
  }
}

function assertOutbox(task: OutboxTask): void {
  scopeArgs(task.scope);
  assertText(task.surfaceId, '卡片 ID');
  assertText(task.operationId, '操作编号');
  assertRevision(task.claimEpoch, '领取纪元');
  assertRevision(task.attempt, '尝试次数');
  assertTimestamp(task.createdAt, '创建时刻');
  if (task.claimUntil !== null) assertTimestamp(task.claimUntil, '租约到期时刻');
  if (task.completedAt !== null) assertTimestamp(task.completedAt, '完成时刻');
  if (!isMember(OUTBOX_KIND_TABLE, task.kind)) {
    throw new HostStoreError('INVALID_FIELD', 'outbox 任务类别不在允许的取值内', 'bad_status');
  }
}

/** 条件更新的新记录必须与定位键指向同一行。 */
function assertSameKey(scope: Scope, id: string, recordScope: Scope, recordId: string, label: string): void {
  const [tenant, actor, session] = scopeArgs(scope);
  const [recordTenant, recordActor, recordSession] = scopeArgs(recordScope);
  assertText(id, label);
  if (tenant !== recordTenant || actor !== recordActor || session !== recordSession || id !== recordId) {
    throw new HostStoreError('INVALID_FIELD', `新记录的${label}与被更新的记录不一致`, 'key_mismatch');
  }
}

const SURFACE_COLUMNS = `tenant_id, actor_id, session_id, surface_id, create_call_id, create_tool_name,
  template_ref, revision, status, publication, snapshot_json, initial_json, protected_json, created_at, updated_at, expires_at`;
const PREPARE_COLUMNS = `tenant_id, actor_id, session_id, surface_id, prepare_id, action_id, data_revision,
  binding_version, source_version, rule_version, frozen_input, params_json, params_digest, issues_json,
  warnings_json, warning_ids_json, warnings_digest, confirmation_ref, confirmation_expires_at, consumed,
  superseded, created_at`;
const OPERATION_COLUMNS = `tenant_id, actor_id, session_id, surface_id, operation_id, action_id, kind,
  base_revision, request_digest, frozen_input, params_json, params_digest, required_warning_ids_json,
  acknowledged_warning_ids_json, delivery_json, prepare_id, status, status_version, downstream_request_id,
  receipt_json, items_json, error_code, created_at, updated_at`;
const OUTBOX_COLUMNS = `kind, tenant_id, actor_id, session_id, surface_id, operation_id, payload_json,
  claim_epoch, attempt, claim_until, created_at, completed_at`;
const SCOPE_WHERE = 'tenant_id = ? AND actor_id = ? AND session_id = ?';
const OUTBOX_WHERE = `kind = ? AND ${SCOPE_WHERE} AND surface_id = ? AND operation_id = ?`;

function outboxKeyArgs(key: OutboxKey): [string, string, string, string, string, string] {
  if (!isMember(OUTBOX_KIND_TABLE, key.kind)) {
    throw new HostStoreError('INVALID_FIELD', 'outbox 任务类别不在允许的取值内', 'bad_status');
  }
  const [tenant, actor, session] = scopeArgs(key.scope);
  assertText(key.surfaceId, '卡片 ID');
  assertText(key.operationId, '操作编号');
  // 与 OUTBOX_WHERE 的占位顺序一致：kind 在前
  return [key.kind, tenant, actor, session, key.surfaceId, key.operationId];
}

/** 记录表访问：一个连接上的全部 SQL，供事务回调与事务外读取共用。 */
export class RecordTables implements OperationTx {
  private readonly statements = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {}

  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (statement === undefined) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private one(sql: string, ...args: SQLInputValue[]): Row | undefined {
    try {
      const row = this.stmt(sql).get(...args);
      return isPlainObject(row) ? row : undefined;
    } catch (error) {
      translateError(error, '读取记录');
    }
  }

  private all(sql: string, ...args: SQLInputValue[]): Row[] {
    try {
      const rows = this.stmt(sql).all(...args);
      return rows.filter(isPlainObject);
    } catch (error) {
      translateError(error, '读取记录');
    }
  }

  private run(sql: string, ...args: SQLInputValue[]): number | bigint {
    try {
      return this.stmt(sql).run(...args).changes;
    } catch (error) {
      translateError(error, '写入记录');
    }
  }

  getSurface(scope: Scope, surfaceId: string): SurfaceRecord | null {
    const row = this.one(
      `SELECT ${SURFACE_COLUMNS} FROM surfaces WHERE ${SCOPE_WHERE} AND surface_id = ?`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
    );
    return row === undefined ? null : surfaceFromRow(row);
  }

  getSurfaceByCall(scope: Scope, createCallId: string): SurfaceRecord | null {
    const row = this.one(
      `SELECT ${SURFACE_COLUMNS} FROM surfaces WHERE ${SCOPE_WHERE} AND create_call_id = ?`,
      ...scopeArgs(scope),
      assertText(createCallId, '创建调用标识'),
    );
    return row === undefined ? null : surfaceFromRow(row);
  }

  putSurface(record: SurfaceRecord): void {
    assertSurface(record);
    this.run(
      `INSERT INTO surfaces (${SURFACE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...scopeArgs(record.scope),
      record.surfaceId,
      record.createCallId,
      record.createToolName,
      record.templateRef,
      record.revision,
      record.status,
      record.publication,
      jsonText(record.snapshot, '卡片快照'),
      jsonText(record.initialData, '卡片初值'),
      jsonText(record.protectedPaths, '保护路径'),
      record.createdAt,
      record.updatedAt,
      record.expiresAt,
    );
  }

  updateSurface(scope: Scope, surfaceId: string, expectedRevision: number, next: SurfaceRecord): boolean {
    assertSurface(next);
    assertRevision(expectedRevision, '期望版本');
    assertSameKey(scope, surfaceId, next.scope, next.surfaceId, '卡片 ID');
    return hitOne(
      this.run(
        `UPDATE surfaces SET create_call_id = ?, create_tool_name = ?, template_ref = ?, revision = ?, status = ?, publication = ?,
           snapshot_json = ?, initial_json = ?, protected_json = ?, created_at = ?, updated_at = ?, expires_at = ?
         WHERE ${SCOPE_WHERE} AND surface_id = ? AND revision = ?`,
        next.createCallId,
        next.createToolName,
        next.templateRef,
        next.revision,
        next.status,
        next.publication,
        jsonText(next.snapshot, '卡片快照'),
        jsonText(next.initialData, '卡片初值'),
        jsonText(next.protectedPaths, '保护路径'),
        next.createdAt,
        next.updatedAt,
        next.expiresAt,
        ...scopeArgs(scope),
        next.surfaceId,
        expectedRevision,
      ),
    );
  }

  deleteSurface(scope: Scope, surfaceId: string): boolean {
    return (
      Number(
        this.run(`DELETE FROM surfaces WHERE ${SCOPE_WHERE} AND surface_id = ?`, ...scopeArgs(scope), assertText(surfaceId, '卡片 ID')),
      ) === 1
    );
  }

  listSurfaces(): SurfaceRecord[] {
    return this.all(`SELECT ${SURFACE_COLUMNS} FROM surfaces ORDER BY created_at, rowid`).map(surfaceFromRow);
  }

  listAnchors(publication: Publication): AnchorRecord[] {
    if (!isMember(PUBLICATION_TABLE, publication)) {
      throw new HostStoreError('INVALID_FIELD', '发布状态不在允许的取值内', 'bad_status');
    }
    return this.all('SELECT * FROM anchors WHERE publication = ? ORDER BY created_at, rowid', publication).map(
      anchorFromRow,
    );
  }

  getAnchorByCall(scope: Scope, createCallId: string): AnchorRecord | null {
    const row = this.one(
      `SELECT * FROM anchors WHERE ${SCOPE_WHERE} AND create_call_id = ?`,
      ...scopeArgs(scope),
      assertText(createCallId, '创建调用标识'),
    );
    return row === undefined ? null : anchorFromRow(row);
  }

  putAnchor(record: AnchorRecord): void {
    assertAnchor(record);
    this.run(
      `INSERT INTO anchors (tenant_id, actor_id, session_id, create_call_id, surface_id, create_tool_name,
         publication, request_digest, result_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...scopeArgs(record.scope),
      record.createCallId,
      record.surfaceId,
      record.createToolName,
      record.publication,
      record.requestDigest,
      record.resultSeq,
      record.createdAt,
      record.updatedAt,
    );
  }

  updateAnchor(scope: Scope, createCallId: string, expected: Publication, next: AnchorRecord): boolean {
    assertAnchor(next);
    if (!isMember(PUBLICATION_TABLE, expected)) {
      throw new HostStoreError('INVALID_FIELD', '发布状态不在允许的取值内', 'bad_status');
    }
    assertSameKey(scope, createCallId, next.scope, next.createCallId, '创建调用标识');
    return hitOne(
      this.run(
        `UPDATE anchors SET surface_id = ?, create_tool_name = ?, publication = ?, request_digest = ?, result_seq = ?,
           created_at = ?, updated_at = ?
         WHERE ${SCOPE_WHERE} AND create_call_id = ? AND publication = ?`,
        next.surfaceId,
        next.createToolName,
        next.publication,
        next.requestDigest,
        next.resultSeq,
        next.createdAt,
        next.updatedAt,
        ...scopeArgs(scope),
        next.createCallId,
        expected,
      ),
    );
  }

  getPrepare(scope: Scope, surfaceId: string, prepareId: string): PrepareRecord | null {
    const row = this.one(
      `SELECT ${PREPARE_COLUMNS} FROM prepares WHERE ${SCOPE_WHERE} AND surface_id = ? AND prepare_id = ?`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
      assertText(prepareId, '准备标识'),
    );
    return row === undefined ? null : prepareFromRow(row);
  }

  getPrepareByConfirmation(scope: Scope, surfaceId: string, confirmationRef: string): PrepareRecord | null {
    const row = this.one(
      `SELECT ${PREPARE_COLUMNS} FROM prepares WHERE ${SCOPE_WHERE} AND surface_id = ? AND confirmation_ref = ?`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
      assertText(confirmationRef, '确认引用'),
    );
    return row === undefined ? null : prepareFromRow(row);
  }

  latestPrepare(scope: Scope, surfaceId: string, actionId: string): PrepareRecord | null {
    const row = this.one(
      `SELECT ${PREPARE_COLUMNS} FROM prepares
       WHERE ${SCOPE_WHERE} AND surface_id = ? AND action_id = ?
       ORDER BY data_revision DESC, created_at DESC, rowid DESC LIMIT 1`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
      assertText(actionId, '动作 ID'),
    );
    return row === undefined ? null : prepareFromRow(row);
  }

  putPrepare(record: PrepareRecord): void {
    assertPrepare(record);
    this.run(
      `INSERT INTO prepares (${PREPARE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...scopeArgs(record.scope),
      record.surfaceId,
      record.prepareId,
      record.actionId,
      record.revision,
      record.bindingVersion,
      record.sourceVersion,
      record.ruleVersion,
      jsonText(record.frozenInput, '冻结输入'),
      jsonText(record.params, '冻结参数'),
      record.paramsDigest,
      jsonText(record.issues, '确认问题'),
      jsonText(record.warnings, '确认警告'),
      jsonText(record.requiredWarningIds, '必需警告'),
      record.warningsDigest,
      record.confirmationRef,
      record.confirmationExpiresAt,
      record.consumed ? 1 : 0,
      record.superseded ? 1 : 0,
      record.createdAt,
    );
  }

  consumePrepare(scope: Scope, surfaceId: string, prepareId: string): boolean {
    return (
      Number(
        this.run(
          `UPDATE prepares SET consumed = 1 WHERE ${SCOPE_WHERE} AND surface_id = ? AND prepare_id = ? AND consumed = 0 AND superseded = 0`,
          ...scopeArgs(scope),
          assertText(surfaceId, '卡片 ID'),
          assertText(prepareId, '准备标识'),
        ),
      ) === 1
    );
  }

  supersedePrepares(scope: Scope, surfaceId: string, actionId: string, keepPrepareId: string): number {
    assertText(actionId, '动作 ID');
    assertText(keepPrepareId, '准备标识');
    return Number(
      this.run(
        `UPDATE prepares SET superseded = 1
         WHERE ${SCOPE_WHERE} AND surface_id = ? AND action_id = ? AND prepare_id <> ? AND superseded = 0`,
        ...scopeArgs(scope),
        assertText(surfaceId, '卡片 ID'),
        actionId,
        keepPrepareId,
      ),
    );
  }

  getOperation(scope: Scope, surfaceId: string, operationId: string): OperationRecord | null {
    const row = this.one(
      `SELECT ${OPERATION_COLUMNS} FROM operations WHERE ${SCOPE_WHERE} AND surface_id = ? AND operation_id = ?`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
      assertText(operationId, '操作编号'),
    );
    return row === undefined ? null : operationFromRow(row);
  }

  putOperation(record: OperationRecord): void {
    assertOperation(record);
    this.run(
      `INSERT INTO operations (${OPERATION_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...scopeArgs(record.scope),
      record.surfaceId,
      record.operationId,
      record.actionId,
      record.kind,
      record.baseRevision,
      record.requestDigest,
      jsonText(record.frozenInput, '冻结输入'),
      jsonText(record.params, '冻结参数'),
      record.paramsDigest,
      jsonText(record.requiredWarningIds, '必需警告'),
      jsonText(record.acknowledgedWarningIds, '已确认警告'),
      record.delivery === null ? null : jsonText(record.delivery, '投递消息'),
      record.prepareId,
      record.status,
      record.statusVersion,
      record.downstreamRequestId,
      record.receipt === null ? null : jsonText(record.receipt, '回执'),
      jsonText(record.items, '逐项结果'),
      record.errorCode,
      record.createdAt,
      record.updatedAt,
    );
  }

  updateOperation(
    scope: Scope,
    surfaceId: string,
    operationId: string,
    expectedStatusVersion: number,
    next: OperationRecord,
  ): boolean {
    assertOperation(next);
    assertRevision(expectedStatusVersion, '期望状态版本');
    assertSameKey(scope, operationId, next.scope, next.operationId, '操作编号');
    assertText(surfaceId, '卡片 ID');
    if (surfaceId !== next.surfaceId) {
      throw new HostStoreError('INVALID_FIELD', '新记录的卡片 ID 与被更新的记录不一致', 'key_mismatch');
    }
    return hitOne(
      this.run(
        `UPDATE operations SET action_id = ?, kind = ?, base_revision = ?, request_digest = ?, frozen_input = ?,
           params_json = ?, params_digest = ?, required_warning_ids_json = ?, acknowledged_warning_ids_json = ?,
           delivery_json = ?, prepare_id = ?, status = ?, status_version = ?, downstream_request_id = ?,
           receipt_json = ?, items_json = ?, error_code = ?, created_at = ?, updated_at = ?
         WHERE ${SCOPE_WHERE} AND surface_id = ? AND operation_id = ? AND status_version = ?`,
        next.actionId,
        next.kind,
        next.baseRevision,
        next.requestDigest,
        jsonText(next.frozenInput, '冻结输入'),
        jsonText(next.params, '冻结参数'),
        next.paramsDigest,
        jsonText(next.requiredWarningIds, '必需警告'),
        jsonText(next.acknowledgedWarningIds, '已确认警告'),
        next.delivery === null ? null : jsonText(next.delivery, '投递消息'),
        next.prepareId,
        next.status,
        next.statusVersion,
        next.downstreamRequestId,
        next.receipt === null ? null : jsonText(next.receipt, '回执'),
        jsonText(next.items, '逐项结果'),
        next.errorCode,
        next.createdAt,
        next.updatedAt,
        ...scopeArgs(scope),
        next.surfaceId,
        next.operationId,
        expectedStatusVersion,
      ),
    );
  }

  listOperations(scope: Scope, surfaceId: string): OperationRecord[] {
    return this.all(
      `SELECT ${OPERATION_COLUMNS} FROM operations WHERE ${SCOPE_WHERE} AND surface_id = ?
       ORDER BY updated_at, rowid`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
    ).map(operationFromRow);
  }

  getMutation(scope: Scope, surfaceId: string, mutationId: string): MutationRecord | null {
    const row = this.one(
      `SELECT * FROM mutations WHERE ${SCOPE_WHERE} AND surface_id = ? AND mutation_id = ?`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
      assertText(mutationId, '变更标识'),
    );
    return row === undefined ? null : mutationFromRow(row);
  }

  putMutation(record: MutationRecord): void {
    assertMutation(record);
    this.run(
      `INSERT INTO mutations (tenant_id, actor_id, session_id, surface_id, mutation_id, base_revision,
         request_digest, result_revision, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...scopeArgs(record.scope),
      record.surfaceId,
      record.mutationId,
      record.baseRevision,
      record.requestDigest,
      record.resultRevision,
      jsonText(record.result, '变更结果快照'),
      record.createdAt,
    );
  }

  getValidation(scope: Scope, surfaceId: string, dataRevision: number): ValidationRecord | null {
    const row = this.one(
      `SELECT * FROM validations WHERE ${SCOPE_WHERE} AND surface_id = ? AND data_revision = ?`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
      assertRevision(dataRevision, '数据版本'),
    );
    return row === undefined ? null : validationFromRow(row);
  }

  latestValidation(scope: Scope, surfaceId: string): ValidationRecord | null {
    const row = this.one(
      `SELECT * FROM validations WHERE ${SCOPE_WHERE} AND surface_id = ? ORDER BY data_revision DESC LIMIT 1`,
      ...scopeArgs(scope),
      assertText(surfaceId, '卡片 ID'),
    );
    return row === undefined ? null : validationFromRow(row);
  }

  putValidation(record: ValidationRecord): void {
    assertValidation(record);
    this.run(
      `INSERT INTO validations (tenant_id, actor_id, session_id, surface_id, data_revision, template_fingerprint,
         source_version, rule_version, issues_json, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...scopeArgs(record.scope),
      record.surfaceId,
      record.dataRevision,
      record.templateFingerprint,
      record.sourceVersion,
      record.ruleVersion,
      jsonText(record.issues, '预检问题'),
      record.expiresAt,
    );
  }

  enqueueOutbox(task: OutboxTask): void {
    assertOutbox(task);
    this.run(
      `INSERT INTO outbox (${OUTBOX_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind, tenant_id, actor_id, session_id, surface_id, operation_id) DO NOTHING`,
      task.kind,
      ...scopeArgs(task.scope),
      task.surfaceId,
      task.operationId,
      jsonText(task.payload, '任务载荷'),
      task.claimEpoch,
      task.attempt,
      task.claimUntil,
      task.createdAt,
      task.completedAt,
    );
  }

  getOutboxTask(key: OutboxKey): OutboxTask | null {
    const row = this.one(
      `SELECT ${OUTBOX_COLUMNS} FROM outbox WHERE ${OUTBOX_WHERE}`,
      ...outboxKeyArgs(key),
    );
    return row === undefined ? null : outboxFromRow(row);
  }

  completeOutbox(key: OutboxKey, now: number): void {
    assertTimestamp(now, '完成时刻');
    this.run(
      `UPDATE outbox SET completed_at = COALESCE(completed_at, ?) WHERE ${OUTBOX_WHERE}`,
      now,
      ...outboxKeyArgs(key),
    );
  }
}

/**
 * 版本门控：agent 投递只有带版本摘要的记录可被领取。
 * 判据是 service.ts 导出的唯一函数（严格解码恰为 32 字节），不合格的行不领取、不预留、不投递。
 */
function isGatedAgentRow(row: Row): boolean {
  if (row.op_kind !== 'agent') return false;
  return typeof row.op_digest !== 'string' || !isVersionedAgentDigest(row.op_digest);
}

/**
 * 领取未完成且租约空闲的任务，在同一事务里抬高 attempt 与 claim_epoch 并设置新租约。
 * 只能在事务里调用；返回解析后的任务，调用方据此执行。
 * 候选不带 LIMIT：版本门控在领取之前判定，被拦下的行不占用领取名额。
 */
export function claimOutboxRows(
  db: DatabaseSync,
  options: { limit: number; now: number; leaseMs: number; owner: string },
): OutboxTask[] {
  const { limit, now, leaseMs, owner } = options;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new HostStoreError('INVALID_FIELD', '领取数量必须是正整数', 'bad_limit');
  }
  assertTimestamp(now, '当前时刻');
  const candidates = db
    .prepare(
      `SELECT b.rowid AS rowid, o.kind AS op_kind, o.request_digest AS op_digest
       FROM outbox b
       LEFT JOIN operations o
         ON o.tenant_id = b.tenant_id AND o.actor_id = b.actor_id AND o.session_id = b.session_id
        AND o.surface_id = b.surface_id AND o.operation_id = b.operation_id
       WHERE b.completed_at IS NULL AND (b.claim_until IS NULL OR b.claim_until <= ?)
       ORDER BY b.created_at, b.rowid`,
    )
    .all(now);
  const claim = db.prepare(
    `UPDATE outbox SET claim_owner = ?, claim_until = ?, claim_epoch = claim_epoch + 1, attempt = attempt + 1
     WHERE rowid = ? AND completed_at IS NULL AND (claim_until IS NULL OR claim_until <= ?)`,
  );
  const claimed: OutboxTask[] = [];
  const readClaimed = db.prepare(`SELECT ${OUTBOX_COLUMNS} FROM outbox WHERE rowid = ?`);
  for (const candidate of candidates) {
    if (claimed.length >= limit) break;
    if (!isPlainObject(candidate) || typeof candidate.rowid !== 'number') continue;
    if (isGatedAgentRow(candidate)) continue;
    const rowid = candidate.rowid;
    const changes = claim.run(owner, now + leaseMs, rowid, now).changes;
    if (Number(changes) !== 1) continue;
    const row = readClaimed.get(rowid);
    if (isPlainObject(row)) claimed.push(outboxFromRow(row));
  }
  return claimed;
}

/**
 * 需要核对或补做的操作：unknown；pending 且 execute 任务未领取、领取过期或没有 outbox 行。
 * 已成功、已失败、已部分成功的不返回。
 */
export function listRecoverableRows(db: DatabaseSync, now: number): RecoverableOperation[] {
  assertTimestamp(now, '当前时刻');
  return db
    .prepare(
      `SELECT o.tenant_id, o.actor_id, o.session_id, o.surface_id, o.operation_id
       FROM operations o
       WHERE o.status = 'unknown'
          OR (o.status = 'pending' AND (
                NOT EXISTS (
                  SELECT 1 FROM outbox b
                  WHERE b.kind = 'execute' AND b.tenant_id = o.tenant_id AND b.actor_id = o.actor_id
                    AND b.session_id = o.session_id AND b.surface_id = o.surface_id AND b.operation_id = o.operation_id)
                OR EXISTS (
                  SELECT 1 FROM outbox b
                  WHERE b.kind = 'execute' AND b.tenant_id = o.tenant_id AND b.actor_id = o.actor_id
                    AND b.session_id = o.session_id AND b.surface_id = o.surface_id AND b.operation_id = o.operation_id
                    AND b.completed_at IS NULL AND (b.claim_until IS NULL OR b.claim_until <= ?))
              ))
       ORDER BY o.created_at, o.rowid`,
    )
    .all(now)
    .filter(isPlainObject)
    .map(recoverableFromRow);
}
