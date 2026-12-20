/**
 * Studio 卡片 REST 客户端。
 *
 * 前缀 `/api/v1/conversations/{id}/ui`，`S = /surfaces/{surface_id}`。传输由调用方注入并已完成鉴权，
 * 适配层只负责路径、幂等头、六字段包络解析与逻辑码转换。写请求一律不自动重发：
 * 收到 HTTP 500 后按原操作编号回源核对，重发会破坏「同一请求只生效一次」的契约。
 *
 * 字段名按服务端契约固定，不做多写法兼容：
 * - 公开快照（`GET S`）用协议快照的 camelCase：`surfaceId`、`title`、`summary`、`view`、`data`、
 *   `actions`、`validation`、`receipts`、`protected`；
 * - 操作记录（`POST S/actions`、`GET S/operations/{id}`、快照里的 `receipts`）用 snake_case：
 *   `operation_id`、`surface_id`、`action_id`、`kind`、`status`、`status_version`、`revision`；
 * - 预检结果（`POST S/prepare`）用 snake_case：`action_id`、`revision`、`summary`、`issues`、
 *   `warnings`、`confirmation_ref`、`confirmation_expires_at`。
 * 请求体一律用 camelCase：`baseRevision`、`mutationId`、`changes`、`operationId`、`actionId`、
 * `input`、`confirmationRef`、`acknowledgedWarningIds`。
 */
import type {
  ActionDescriptor,
  ActionRequest,
  Component,
  Confirmation,
  DispatchIntent,
  IUIError,
  IUIErrorCode,
  Issue,
  Mutation,
  OperationStatus,
  Receipt,
  SurfaceSnapshot,
  SurfaceStatus,
  ValidationState,
  View,
  ViewMode,
} from '@iui/protocol';
import { parseStudioEnvelope, toIUIError, type StudioApiError } from './errors.js';

/** 传输请求；body 只在有正文的写请求上出现。 */
export interface StudioTransportRequest {
  method: 'GET' | 'POST' | 'PATCH';
  url: string;
  headers: Record<string, string>;
  body?: string;
}

/** 传输响应；只要求状态码、头读取与文本读取。 */
export interface StudioTransportResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** 传输函数：调用方注入已鉴权的实现（浏览器 fetch、Node fetch 或测试替身）。 */
export type StudioTransport = (request: StudioTransportRequest) => Promise<StudioTransportResponse>;

/** 适配层抛出的失败：带 IUI 逻辑码，宿主控制器可直接识别。 */
export class StudioRequestError extends Error implements IUIError {
  readonly code: IUIErrorCode;
  readonly path?: string;
  readonly data?: Record<string, unknown>;

  constructor(issue: IUIError) {
    super(issue.message);
    this.name = 'StudioRequestError';
    this.code = issue.code;
    if (issue.path !== undefined) {
      this.path = issue.path;
    }
    if (issue.data !== undefined) {
      this.data = issue.data;
    }
  }
}

/** 客户端构造选项。 */
export interface StudioSurfaceClientOptions {
  /** 已鉴权的传输实现。 */
  transport: StudioTransport;
  /** 服务根地址，例如 `https://studio.example.com`。 */
  baseUrl: string;
  /** 会话标识。 */
  conversationId: string;
  /** 幂等键生成器；只在调用方未给出编号时使用。 */
  generateId?: (prefix: string) => string;
}

/** 卡片 REST 客户端。 */
export interface StudioSurfaceClient {
  getSurface(surfaceId: string): Promise<SurfaceSnapshot>;
  patchSurface(surfaceId: string, mutation: Mutation): Promise<SurfaceSnapshot>;
  prepare(surfaceId: string, intent: DispatchIntent): Promise<Confirmation>;
  submitAction(surfaceId: string, intent: DispatchIntent): Promise<Receipt>;
  getOperation(surfaceId: string, operationId: string): Promise<Receipt>;
}

const SURFACE_STATUSES: readonly SurfaceStatus[] = [
  'open',
  'submitting',
  'uncertain',
  'submitted',
  'partial',
  'closed',
  'expired',
];

const OPERATION_STATUSES: readonly OperationStatus[] = [
  'pending',
  'succeeded',
  'partial',
  'failed',
  'unknown',
];

const ACTION_KINDS: readonly ActionDescriptor['kind'][] = ['local', 'agent', 'tool'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只按给定的一个键读值：字段名由服务端契约固定，不做多写法兼容。 */
function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

function readNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readBoolean(source: Record<string, unknown>, key: string): boolean | undefined {
  const value = source[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readStringArray(source: Record<string, unknown>, key: string): string[] | undefined {
  const value = source[key];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value as string[];
  }
  return undefined;
}

/** 协议非法时抛出宿主不可用；不猜测缺失字段的含义。 */
function invalidSnapshot(message: string): StudioRequestError {
  return new StudioRequestError({ code: 'HOST_UNAVAILABLE', message });
}

/** 协议主版本或目录版本不受支持。 */
function unsupportedVersion(message: string): StudioRequestError {
  return new StudioRequestError({ code: 'UNSUPPORTED_VERSION', message });
}

/** 问题条目：与协议 Issue 同形（camelCase）。 */
function readIssues(value: unknown): Issue[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const issues: Issue[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      continue;
    }
    const severity = readString(item, 'severity');
    const message = readString(item, 'message');
    if (message === undefined) {
      continue;
    }
    const issue: Issue = {
      severity: severity === 'error' || severity === 'warning' || severity === 'info' ? severity : 'error',
      message,
    };
    const path = readString(item, 'path');
    if (path !== undefined) {
      issue.path = path;
    }
    const ruleVersion = readString(item, 'ruleVersion');
    if (ruleVersion !== undefined) {
      issue.ruleVersion = ruleVersion;
    }
    const source = readString(item, 'source');
    if (source === 'schema' || source === 'provider') {
      issue.source = source;
    }
    issues.push(issue);
  }
  return issues;
}

/** 预检状态：协议快照的 camelCase 字段。 */
function readValidation(value: unknown): ValidationState | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const dataRevision = readNumber(value, 'dataRevision');
  const templateFingerprint = readString(value, 'templateFingerprint');
  const sourceVersion = readString(value, 'sourceVersion');
  const ruleVersion = readString(value, 'ruleVersion');
  if (
    dataRevision === undefined ||
    templateFingerprint === undefined ||
    sourceVersion === undefined ||
    ruleVersion === undefined
  ) {
    return undefined;
  }
  const validation: ValidationState = {
    dataRevision,
    templateFingerprint,
    sourceVersion,
    ruleVersion,
    issues: readIssues(value['issues']),
  };
  const expiresAt = readString(value, 'expiresAt');
  if (expiresAt !== undefined) {
    validation.expiresAt = expiresAt;
  }
  return validation;
}

/** 宿主收窄后的有效动作清单：与协议 ActionDescriptor 同形。 */
function readActions(value: unknown): ActionDescriptor[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const actions: ActionDescriptor[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      continue;
    }
    const id = readString(item, 'id');
    const kind = readString(item, 'kind');
    if (id === undefined || kind === undefined) {
      continue;
    }
    if (!ACTION_KINDS.includes(kind as ActionDescriptor['kind'])) {
      continue;
    }
    const action: ActionDescriptor = {
      id,
      kind: kind as ActionDescriptor['kind'],
      prepare: readString(item, 'prepare') === 'required' ? 'required' : 'none',
      executable: readBoolean(item, 'executable') ?? true,
      terminal: readBoolean(item, 'terminal') ?? false,
    };
    const read = readStringArray(item, 'read');
    if (read !== undefined) {
      action.read = read;
    }
    const write = readStringArray(item, 'write');
    if (write !== undefined) {
      action.write = write;
    }
    const label = readString(item, 'label');
    if (label !== undefined) {
      action.label = label;
    }
    actions.push(action);
  }
  return actions;
}

/** 操作记录：服务端用 snake_case（operation_id、action_id、status_version…）。 */
function readReceipt(value: unknown): Receipt | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const operationId = readString(value, 'operation_id');
  const actionId = readString(value, 'action_id');
  const status = readString(value, 'status');
  const statusVersion = readNumber(value, 'status_version');
  const revision = readNumber(value, 'revision');
  if (
    operationId === undefined ||
    actionId === undefined ||
    status === undefined ||
    statusVersion === undefined ||
    revision === undefined
  ) {
    return undefined;
  }
  if (!OPERATION_STATUSES.includes(status as OperationStatus)) {
    return undefined;
  }
  const receipt: Receipt = {
    operationId,
    actionId,
    status: status as OperationStatus,
    statusVersion,
    revision,
  };
  const detail = value['receipt'];
  if (isPlainObject(detail)) {
    receipt.receipt = detail;
  }
  return receipt;
}

function readReceipts(value: unknown): Receipt[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const receipts: Receipt[] = [];
  for (const item of value) {
    const receipt = readReceipt(item);
    if (receipt !== undefined) {
      receipts.push(receipt);
    }
  }
  return receipts;
}

/**
 * 读取公开快照。
 *
 * 键名与协议快照一致（camelCase）；`receipts` 是操作记录，用服务端同一套 snake_case 字段。
 */
export function readSnapshot(value: unknown): SurfaceSnapshot {
  if (!isPlainObject(value)) {
    throw invalidSnapshot('宿主返回的卡片快照不是对象');
  }
  const protocol = readString(value, 'protocol');
  if (protocol !== undefined && protocol !== 'iui/1.0') {
    throw unsupportedVersion(`宿主返回的协议版本不受支持：${protocol}`);
  }
  const catalog = readString(value, 'catalog');
  if (catalog !== undefined && catalog !== 'base/1') {
    throw unsupportedVersion(`宿主返回的组件目录版本不受支持：${catalog}`);
  }
  const surfaceId = readString(value, 'surfaceId');
  const revision = readNumber(value, 'revision');
  const status = readString(value, 'status');
  if (surfaceId === undefined || revision === undefined || status === undefined) {
    throw invalidSnapshot('宿主返回的卡片快照缺少标识、版本或状态');
  }
  if (!SURFACE_STATUSES.includes(status as SurfaceStatus)) {
    throw invalidSnapshot('宿主返回的卡片状态不在协议取值内');
  }
  const rawView = value['view'];
  if (!isPlainObject(rawView)) {
    throw invalidSnapshot('宿主返回的卡片快照缺少视图');
  }
  const modes = readStringArray(rawView, 'modes');
  if (modes === undefined || modes.length === 0) {
    throw invalidSnapshot('宿主返回的卡片视图缺少模式');
  }
  const template = readString(rawView, 'template');
  const root = readString(rawView, 'root');
  let view: View;
  if (template !== undefined) {
    view = {
      modes: modes as ViewMode[],
      template,
    };
  } else {
    const components = rawView['components'];
    if (root === undefined || !Array.isArray(components)) {
      throw invalidSnapshot('宿主返回的内联视图缺少根或组件');
    }
    const declaredActions = Array.isArray(rawView['actions']) ? rawView['actions'] : [];
    view = {
      modes: modes as ViewMode[],
      root,
      components: components as Component[],
      actions: declaredActions as ActionRequest[],
    };
  }
  const data = isPlainObject(value['data']) ? value['data'] : {};
  const snapshot: SurfaceSnapshot = {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId,
    revision,
    status: status as SurfaceStatus,
    title: readString(value, 'title') ?? '',
    summary: readString(value, 'summary') ?? '',
    view,
    data,
    actions: readActions(value['actions']),
  };
  const validation = readValidation(value['validation']);
  if (validation !== undefined) {
    snapshot.validation = validation;
  }
  const receipts = readReceipts(value['receipts']);
  if (receipts !== undefined) {
    snapshot.receipts = receipts;
  }
  const protectedPaths = readStringArray(value, 'protected');
  if (protectedPaths !== undefined) {
    snapshot.protected = protectedPaths;
  }
  const origin = value['origin'];
  if (isPlainObject(origin)) {
    const templateFingerprint = readString(origin, 'templateFingerprint');
    const sourceVersion = readString(origin, 'sourceVersion');
    // 业务动作只能来自获准模板：actionSource 只接受协议定义的 model 与 template。
    const actionSource = readString(origin, 'actionSource');
    if (actionSource !== undefined && actionSource !== 'model' && actionSource !== 'template') {
      throw invalidSnapshot('宿主返回的 origin.actionSource 不在协议取值内');
    }
    if (
      templateFingerprint !== undefined ||
      sourceVersion !== undefined ||
      actionSource !== undefined
    ) {
      snapshot.origin = {};
      if (templateFingerprint !== undefined) {
        snapshot.origin.templateFingerprint = templateFingerprint;
      }
      if (sourceVersion !== undefined) {
        snapshot.origin.sourceVersion = sourceVersion;
      }
      if (actionSource !== undefined) {
        snapshot.origin.actionSource = actionSource;
      }
    }
  }
  const dropped = readStringArray(value, 'dropped');
  if (dropped !== undefined) {
    snapshot.dropped = dropped;
  }
  return snapshot;
}

/** 从变更列表读出宿主要的形状；只透传协议允许的三个操作。 */
function readChanges(mutation: Mutation): Array<Record<string, unknown>> {
  const changes: Array<Record<string, unknown>> = [];
  for (const change of mutation.changes) {
    if (change.op === 'resetAll') {
      changes.push({ op: 'resetAll' });
      continue;
    }
    if (change.op === 'reset') {
      changes.push({ op: 'reset', path: change.path });
      continue;
    }
    changes.push({ op: 'set', path: change.path, value: change.value });
  }
  return changes;
}

/** 生成宿主可接受的编号；只用于调用方未给出编号的路径。 */
function defaultGenerateId(prefix: string): string {
  const random = Math.random().toString(36).slice(2, 10);
  const stamp = Date.now().toString(36);
  return `${prefix}_${stamp}${random}`;
}

/**
 * 创建卡片 REST 客户端。
 *
 * 幂等契约：`PATCH` 的 `Idempotency-Key` 与请求体 `mutationId` 逐字相等；
 * `POST S/actions` 的 `Idempotency-Key` 与 `operationId` 逐字相等；`prepare` 与 `GET` 不带该头。
 */
export function createStudioSurfaceClient(
  options: StudioSurfaceClientOptions,
): StudioSurfaceClient {
  const { transport, baseUrl, conversationId } = options;
  const generateId = options.generateId ?? defaultGenerateId;

  const root = baseUrl.replace(/\/+$/, '');
  const convSegment = encodeURIComponent(conversationId);

  const surfaceUrl = (surfaceId: string): string =>
    `${root}/api/v1/conversations/${convSegment}/ui/surfaces/${encodeURIComponent(surfaceId)}`;

  /** 发起请求并解析六字段包络；失败时抛出带逻辑码的 StudioRequestError。 */
  async function request(
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    body: unknown,
    idempotencyKey?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (idempotencyKey !== undefined) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    const request: StudioTransportRequest = { method, url, headers };
    if (body !== undefined) {
      request.body = JSON.stringify(body);
    }
    const response = await transport(request);
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text === '' ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const envelope = parseStudioEnvelope(parsed, response.status);
    if (!envelope.ok) {
      throw new StudioRequestError(toIUIError(envelope.error));
    }
    return envelope.data;
  }

  async function getSurface(surfaceId: string): Promise<SurfaceSnapshot> {
    const data = await request('GET', surfaceUrl(surfaceId), undefined);
    return readSnapshot(data);
  }

  async function patchSurface(surfaceId: string, mutation: Mutation): Promise<SurfaceSnapshot> {
    const body = {
      baseRevision: mutation.baseRevision,
      mutationId: mutation.mutationId,
      changes: readChanges(mutation),
    };
    const data = await request('PATCH', surfaceUrl(surfaceId), body, mutation.mutationId);
    // 宿主按契约只返回获准字段与新版本（surface_id、revision、changed、data）：此时取完整快照再返回。
    if (!isPlainObject(data) || data['view'] === undefined) {
      return getSurface(surfaceId);
    }
    return readSnapshot(data);
  }

  async function prepare(surfaceId: string, intent: DispatchIntent): Promise<Confirmation> {
    const body = {
      actionId: intent.actionId,
      baseRevision: intent.baseRevision,
      input: intent.input ?? {},
    };
    const data = await request('POST', `${surfaceUrl(surfaceId)}/prepare`, body);
    if (!isPlainObject(data)) {
      throw invalidSnapshot('宿主返回的预检结果不是对象');
    }
    const actionId = readString(data, 'action_id');
    const revision = readNumber(data, 'revision');
    const summary = readString(data, 'summary');
    if (actionId === undefined || revision === undefined || summary === undefined) {
      throw invalidSnapshot('宿主返回的预检结果缺少动作、版本或摘要');
    }
    return {
      actionId,
      revision,
      summary,
      issues: readIssues(data['issues']),
      warnings: readIssues(data['warnings']),
      confirmationRef: readString(data, 'confirmation_ref') ?? null,
      confirmationExpiresAt: readString(data, 'confirmation_expires_at') ?? null,
    };
  }

  async function submitAction(surfaceId: string, intent: DispatchIntent): Promise<Receipt> {
    const operationId = intent.operationId ?? generateId('op');
    const body: Record<string, unknown> = {
      operationId,
      actionId: intent.actionId,
      baseRevision: intent.baseRevision,
      input: intent.input ?? {},
    };
    if (intent.confirmationRef !== undefined) {
      body['confirmationRef'] = intent.confirmationRef;
    }
    if (intent.acknowledgedWarningIds !== undefined) {
      body['acknowledgedWarningIds'] = intent.acknowledgedWarningIds;
    }
    const data = await request('POST', `${surfaceUrl(surfaceId)}/actions`, body, operationId);
    const receipt = readReceipt(data);
    if (receipt === undefined) {
      throw invalidSnapshot('宿主返回的操作记录不完整');
    }
    return receipt;
  }

  async function getOperation(surfaceId: string, operationId: string): Promise<Receipt> {
    const url = `${surfaceUrl(surfaceId)}/operations/${encodeURIComponent(operationId)}`;
    const data = await request('GET', url, undefined);
    const receipt = readReceipt(data);
    if (receipt === undefined) {
      throw invalidSnapshot('宿主返回的操作记录不完整');
    }
    return receipt;
  }

  return { getSurface, patchSurface, prepare, submitAction, getOperation };
}

/** 导出类型，便于宿主按需引用。 */
export type { StudioApiError };
