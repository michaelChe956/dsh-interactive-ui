/**
 * 受限协议的类型定义与校验器。
 *
 * 校验顺序固定：先按字节与结构限额拒绝，再校验指针、组件树、单父、唯一 ID、
 * 绑定范围与已声明动作。模型只能描述展示意图，不能声明宿主属性或写权限。
 */
import { canonicalize, parseStrictJSON } from './canonical.js';
import { type IUIError, type IUIErrorCode, type Result } from './errors.js';

export type SurfaceId = string;
export type OperationId = string;
export type MutationId = string;
export type SourceRef = string;
export type ActionId = string;
export type TemplateRef = string;

/** 卡片状态机的七种状态。 */
export type SurfaceStatus =
  | 'open'
  | 'submitting'
  | 'uncertain'
  | 'submitted'
  | 'partial'
  | 'closed'
  | 'expired';

/** 宿主范围：租户、主体与会话；原生端租户是私有 profile 标识。 */
export interface Scope {
  tenantId: string;
  actorId: string;
  sessionId: string;
}

/** 组件目录。 */
export type ComponentType =
  | 'Stack'
  | 'Grid'
  | 'Group'
  | 'Tabs'
  | 'Divider'
  | 'Text'
  | 'Badge'
  | 'Alert'
  | 'Metric'
  | 'Table'
  | 'Chart'
  | 'Choice'
  | 'TextInput'
  | 'NumberInput'
  | 'DateInput'
  | 'Form'
  | 'FileList'
  | 'FileUpload'
  | 'Issues'
  | 'ActionBar'
  | 'Button'
  | 'Receipt';

/** 字段的写入权限。 */
export type Writable = 'none' | 'user' | 'ai' | 'both';

/** 字段元数据：稳定路径、展示名与写权限。 */
export interface FieldMeta {
  path: string;
  label: string;
  group?: string;
  origin?: string;
  writable: Writable;
}

/** 目录中全部组件类型，用于登记期校验。 */
export const COMPONENT_TYPES: readonly ComponentType[] = [
  'Stack',
  'Grid',
  'Group',
  'Tabs',
  'Divider',
  'Text',
  'Badge',
  'Alert',
  'Metric',
  'Table',
  'Chart',
  'Choice',
  'TextInput',
  'NumberInput',
  'DateInput',
  'Form',
  'FileList',
  'FileUpload',
  'Issues',
  'ActionBar',
  'Button',
  'Receipt',
];

/** 允许声明写权限的组件类型。 */
const WRITABLE_COMPONENT_TYPES: readonly ComponentType[] = [
  'Choice',
  'TextInput',
  'NumberInput',
  'DateInput',
  'Form',
];

/** 组件描述；除固定字段外允许渲染器自有的附加属性。 */
export interface Component {
  id: string;
  type: ComponentType;
  children?: string[];
  label?: string;
  bind?: string;
  options?: { value: string; label: string }[];
  actionId?: ActionId;
  writable?: Writable;
  fieldMeta?: FieldMeta[];
  [key: string]: unknown;
}

/** 动作类别。 */
export type ActionKind = 'local' | 'agent' | 'tool';

/** 模型可申请的最小动作。 */
export interface ActionRequest {
  id: ActionId;
  kind: ActionKind;
  read?: string[];
  write?: string[];
}

/** 宿主收窄后的有效动作清单。 */
export interface ActionDescriptor extends ActionRequest {
  prepare: 'required' | 'none';
  executable: boolean;
  terminal: boolean;
  label?: string;
}

/** 视图模式。 */
export type ViewMode = 'inline' | 'fullscreen';

/** 内联视图。 */
export interface InlineView {
  modes: ViewMode[];
  root: string;
  components: Component[];
  actions: ActionRequest[];
  template?: undefined;
}

/** 模板视图：组件与动作由宿主展开。 */
export interface TemplateView {
  modes: ViewMode[];
  template: TemplateRef;
  root?: undefined;
  components?: undefined;
  actions?: undefined;
}

/** 视图；内联与模板互斥。 */
export type View = InlineView | TemplateView;

/** 问题条目。 */
export interface Issue {
  path?: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  ruleVersion?: string;
  source?: 'schema' | 'provider';
}

/** 预检结果。 */
export interface ValidationState {
  dataRevision: number;
  templateFingerprint: string;
  sourceVersion: string;
  ruleVersion: string;
  expiresAt?: string;
  issues: Issue[];
}

/** 变更操作。 */
export type Change =
  | { op: 'set'; path: string; value: unknown }
  | { op: 'reset'; path: string }
  | { op: 'resetAll' };

/** 一次原子保存。 */
export interface Mutation {
  baseRevision: number;
  mutationId: MutationId;
  changes: Change[];
}

/** 操作状态。 */
export type OperationStatus = 'pending' | 'succeeded' | 'partial' | 'failed' | 'unknown';

/** 操作回执。 */
export interface Receipt {
  operationId: OperationId;
  actionId: ActionId;
  status: OperationStatus;
  statusVersion: number;
  revision: number;
  receipt?: Record<string, unknown>;
}

/** 提交前的确认凭据；无需确认时引用与到期时间为 null。 */
export interface Confirmation {
  actionId: ActionId;
  revision: number;
  summary: string;
  issues: Issue[];
  warnings: Issue[];
  confirmationRef: string | null;
  confirmationExpiresAt: string | null;
}

/** 宿主文件引用。 */
export interface FileRef {
  id: string;
  name: string;
  mimeType?: string;
  size?: number;
}

/** 宿主事件。 */
export interface HostEvent {
  type: 'ui_created' | 'ui_updated' | 'ui_closed' | 'ui_operation';
  surfaceId: SurfaceId;
  revision: number;
  operationId?: OperationId;
  statusVersion?: number;
  anchorSeq?: number;
}

/** 宿主端口：渲染器只拿读能力与意图，不拿连接与凭据。 */
export interface HostPort {
  load(id: SurfaceId): Promise<SurfaceSnapshot>;
  save(id: SurfaceId, mutation: Mutation): Promise<SurfaceSnapshot>;
  dispatch(id: SurfaceId, intent: DispatchIntent): Promise<Confirmation | Receipt>;
  getOperation(id: SurfaceId, operationId: OperationId): Promise<Receipt>;
  subscribe(listener: (event: HostEvent) => void): () => void;
  pickFile(): Promise<FileRef[]>;
  openFile(ref: FileRef): Promise<void>;
}

/** 宿主展开后的公开快照。 */
export interface SurfaceSnapshot {
  protocol: 'iui/1.0';
  catalog: 'base/1';
  surfaceId: SurfaceId;
  revision: number;
  status: SurfaceStatus;
  title: string;
  summary: string;
  view: View;
  data: Record<string, unknown>;
  actions: ActionDescriptor[];
  validation?: ValidationState;
  receipts?: Receipt[];
  protected?: string[];
  origin?: { templateFingerprint?: string; sourceVersion?: string };
  dropped?: string[];
}

/** 派发意图：prepare 与 execute。 */
export interface DispatchIntent {
  phase: 'prepare' | 'execute';
  actionId: ActionId;
  baseRevision: number;
  operationId?: OperationId;
  input?: Record<string, unknown>;
  confirmationRef?: string;
  acknowledgedWarningIds?: string[];
}

/** 展示意图。 */
export interface PresentIntent {
  kind: 'present';
  title: string;
  summary: string;
  view: View;
  data?: Record<string, unknown>;
  sourceRef?: SourceRef;
}

/** 更新意图。 */
export interface UpdateIntent {
  kind: 'update';
  surfaceId: SurfaceId;
  baseRevision: number;
  changes: Change[];
}

/** 关闭意图。 */
export interface CloseIntent {
  kind: 'close';
  surfaceId: SurfaceId;
  baseRevision: number;
  reason: string;
}

/** 模型侧工具意图。 */
export type ToolIntent = PresentIntent | UpdateIntent | CloseIntent;

/** 意图：模型侧工具意图或宿主派发意图。 */
export type Intent = ToolIntent | DispatchIntent;

/** 限额。 */
export interface Limits {
  inlineBytes: number;
  expandedBytes: number;
  nodes: number;
  fields: number;
  depth: number;
  actions: number;
  rowsPerPage: number;
  sourceRefTtlMs: number;
  confirmationTtlMs: number;
  draftTtlMs: number;
  readonlyTtlMs: number;
}

/** 默认限额；宿主只能收紧。 */
export const DEFAULT_LIMITS: Limits = {
  inlineBytes: 65536,
  expandedBytes: 2097152,
  nodes: 512,
  fields: 500,
  depth: 12,
  actions: 32,
  rowsPerPage: 100,
  sourceRefTtlMs: 900000,
  confirmationTtlMs: 300000,
  draftTtlMs: 2592000000,
  readonlyTtlMs: 2592000000,
};

/** 宿主能力声明。 */
export interface Capabilities {
  protocolMajors: string[];
  catalogVersions: string[];
  components: ComponentType[];
  layouts: ('inline' | 'fullscreen')[];
  actions: ActionId[];
  limits?: Partial<Limits>;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WRITE_SCOPES: readonly Writable[] = ['none', 'user', 'ai', 'both'];
const ACTION_KINDS: readonly ActionKind[] = ['local', 'agent', 'tool'];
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

/** Schema 受限子集允许的关键字。 */
const ALLOWED_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'items',
  'required',
  'enum',
  'const',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'format',
  'title',
  'description',
]);

/** Schema 受限子集允许的取值格式。 */
const ALLOWED_FORMATS = new Set(['date', 'date-time', 'decimal']);

/** 数据值的类型标签，用于变更的类型一致性判断。 */
type DataType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null' | 'other';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasOwn(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function isSafeIntegerAtLeast(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function dataTypeOf(value: unknown): DataType {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  if (typeof value === 'object') {
    return isPlainObject(value) ? 'object' : 'other';
  }
  if (typeof value === 'string') {
    return 'string';
  }
  if (typeof value === 'number') {
    return 'number';
  }
  if (typeof value === 'boolean') {
    return 'boolean';
  }
  return 'other';
}

function fail(
  code: IUIErrorCode,
  message: string,
  extra?: {
    path?: string | undefined;
    detail?: string | undefined;
    data?: Record<string, unknown> | undefined;
    safeSummary?: { title?: string; summary?: string } | undefined;
  },
): IUIError {
  const error: IUIError = { code, message };
  if (extra?.path !== undefined) {
    error.path = extra.path;
  }
  if (extra?.detail !== undefined) {
    error.detail = extra.detail;
  }
  if (extra?.data !== undefined) {
    error.data = extra.data;
  }
  if (extra?.safeSummary !== undefined) {
    error.safeSummary = extra.safeSummary;
  }
  return error;
}

/** 只取顶层的标题与摘要，各截断到 200 字符。 */
function buildSafeSummary(raw: unknown): { title?: string; summary?: string } | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const summary: { title?: string; summary?: string } = {};
  if (typeof raw.title === 'string') {
    summary.title = raw.title.slice(0, 200);
  }
  if (typeof raw.summary === 'string') {
    summary.summary = raw.summary.slice(0, 200);
  }
  return Object.keys(summary).length > 0 ? summary : undefined;
}

function resolveLimits(caps: Capabilities, limits?: Partial<Limits>): Limits {
  return { ...DEFAULT_LIMITS, ...caps.limits, ...limits };
}

/** 受限 JSON Pointer：段内不允许 `~`、`/` 与空段，禁止原型链字段。 */
export function isRestrictedPointer(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    return false;
  }
  const segments = value.slice(1).split('/');
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      !segment.includes('~') &&
      !segment.includes('/') &&
      !FORBIDDEN_KEYS.has(segment),
  );
}

/** 按受限指针在数据里取值；不存在时 found 为 false。 */
export function resolvePointer(data: unknown, pointer: string): { found: boolean; value: unknown } {
  let current: unknown = data;
  for (const segment of pointer.slice(1).split('/')) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment)) {
        return { found: false, value: undefined };
      }
      const index = Number(segment);
      if (index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index];
      continue;
    }
    if (isPlainObject(current) && hasOwn(current, segment)) {
      current = current[segment];
      continue;
    }
    return { found: false, value: undefined };
  }
  return { found: true, value: current };
}

/** 校验数据值：只允许字符串、布尔、有限数值、null、普通对象与数组。 */
export function validateDataValue(value: unknown, path: string): IUIError | null {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? null
      : fail('INVALID_FIELD', `数值必须是有限值：${path}`, { path });
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const error = validateDataValue(value[index], `${path}/${index}`);
      if (error) {
        return error;
      }
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return fail('INVALID_FIELD', `数据对象含禁止的键：${key}`, { path: `${path}/${key}` });
      }
      const error = validateDataValue(value[key], `${path}/${key}`);
      if (error) {
        return error;
      }
    }
    return null;
  }
  return fail('INVALID_FIELD', `数据值类型不受支持：${path}`, { path });
}

/** 校验 Schema 是否落在受限子集内。 */
export function validateSchemaSubset(schema: unknown, path: string): IUIError | null {
  if (typeof schema === 'boolean') {
    return fail('INVALID_FIELD', 'Schema 不允许布尔简写', { path });
  }
  if (!isPlainObject(schema)) {
    return fail('INVALID_FIELD', 'Schema 必须是普通对象', { path });
  }
  for (const key of Object.keys(schema)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return fail('INVALID_FIELD', `Schema 含禁止的键：${key}`, { path: `${path}/${key}` });
    }
    if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
      return fail('INVALID_FIELD', `Schema 关键字不在受限子集内：${key}`, { path: `${path}/${key}` });
    }
  }
  if (schema.format !== undefined && !ALLOWED_FORMATS.has(String(schema.format))) {
    return fail('INVALID_FIELD', `Schema 格式不受支持：${String(schema.format)}`, {
      path: `${path}/format`,
    });
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') {
      return fail('INVALID_FIELD', 'Schema 的 pattern 必须是字符串', { path: `${path}/pattern` });
    }
    if (schema.pattern.length > 200) {
      return fail('INVALID_FIELD', 'Schema 的 pattern 过长', { path: `${path}/pattern` });
    }
    if (/\\[1-9]|\(\?[^)]*[+*]|\(\?[:=!]/.test(schema.pattern)) {
      return fail('INVALID_FIELD', 'Schema 的 pattern 不允许嵌套量词', { path: `${path}/pattern` });
    }
  }
  if (isPlainObject(schema.properties)) {
    for (const [key, sub] of Object.entries(schema.properties)) {
      const error = validateSchemaSubset(sub, `${path}/properties/${key}`);
      if (error) {
        return error;
      }
    }
  }
  if (schema.items !== undefined) {
    const error = validateSchemaSubset(schema.items, `${path}/items`);
    if (error) {
      return error;
    }
  }
  return null;
}

/** 组件树的结构事实。 */
export interface ComponentTreeShape {
  components: Component[];
  depth: number;
}

/** 校验组件树：ID 唯一、根存在、单父、无环、全部可达。 */
export function validateComponentTree(
  components: unknown,
  root: string,
  path: string,
): { ok: true; value: ComponentTreeShape } | { ok: false; error: IUIError } {
  if (!Array.isArray(components)) {
    return { ok: false, error: fail('INVALID_FIELD', '组件列表必须是数组', { path }) };
  }
  const byId = new Map<string, Component>();
  const indexes = new Map<string, number>();
  const normalizedComponents: Component[] = [];
  for (let index = 0; index < components.length; index += 1) {
    const component = components[index];
    if (!isPlainObject(component)) {
      return { ok: false, error: fail('INVALID_FIELD', '组件必须是普通对象', { path: `${path}/${index}` }) };
    }
    const id = component.id;
    if (!isNonEmptyString(id)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '组件 ID 必须是非空字符串', { path: `${path}/${index}/id` }),
      };
    }
    if (byId.has(id)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `组件 ID 重复：${id}`, { path: `${path}/${index}/id` }),
      };
    }
    const type = component.type;
    if (!isNonEmptyString(type)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '组件类型必须是非空字符串', { path: `${path}/${index}/type` }),
      };
    }
    for (const key of Object.keys(component)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `组件含禁止的键：${key}`, { path: `${path}/${index}/${key}` }),
        };
      }
    }
    // 运行时类型可能是目录外的未知类型，由能力协商决定丢弃或拒绝，这里只做一次断言。
    const normalized: Component = { ...component, id, type: type as ComponentType };
    byId.set(id, normalized);
    indexes.set(id, index);
    normalizedComponents.push(normalized);
  }
  const parentOf = new Map<string, string>();
  for (const [id, component] of byId) {
    const children = component.children;
    if (children === undefined) {
      continue;
    }
    if (!Array.isArray(children)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '组件子项必须是数组', {
          path: `${path}/${indexes.get(id)}/children`,
        }),
      };
    }
    for (const child of children) {
      if (!isNonEmptyString(child) || !byId.has(child)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `子组件不存在：${String(child)}`, {
            path: `${path}/${indexes.get(id)}/children`,
          }),
        };
      }
      if (parentOf.has(child)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `子组件被多个父节点引用：${child}`, {
            path: `${path}/${indexes.get(id)}/children`,
          }),
        };
      }
      parentOf.set(child, id);
    }
  }
  if (!byId.has(root)) {
    return { ok: false, error: fail('INVALID_FIELD', `根组件不存在：${root}`, { path: '/view/root' }) };
  }
  const visited = new Set<string>();
  const ancestors: string[] = [];
  let depth = 0;
  const visit = (id: string, level: number): IUIError | null => {
    if (ancestors.includes(id)) {
      return fail('INVALID_FIELD', `组件树存在循环引用：${id}`, { path: `${path}/${id}` });
    }
    if (visited.has(id)) {
      return null;
    }
    visited.add(id);
    ancestors.push(id);
    depth = Math.max(depth, level);
    const children = byId.get(id)?.children;
    for (const child of Array.isArray(children) ? children : []) {
      const error = visit(child, level + 1);
      if (error) {
        return error;
      }
    }
    ancestors.pop();
    return null;
  };
  const cycleError = visit(root, 1);
  if (cycleError) {
    return { ok: false, error: cycleError };
  }
  for (const id of byId.keys()) {
    if (!visited.has(id)) {
      return { ok: false, error: fail('INVALID_FIELD', `组件不可达：${id}`, { path: `${path}/${id}` }) };
    }
  }
  return { ok: true, value: { components: normalizedComponents, depth } };
}

/** 未知类型节点若不承载绑定与动作则丢弃，否则拒绝。 */
function applyComponentTypes(
  components: Component[],
  caps: Capabilities,
  path: string,
): { ok: true; value: { components: Component[]; dropped: string[] } } | { ok: false; error: IUIError } {
  const dropped = new Set<string>();
  const byId = new Map<string, Component>();
  for (const component of components) {
    byId.set(component.id, component);
  }
  for (const component of components) {
    if (caps.components.includes(component.type)) {
      continue;
    }
    if (component.bind !== undefined || component.actionId !== undefined) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `宿主不支持的组件类型：${component.type}`, {
          path: `${path}/${component.id}/type`,
        }),
      };
    }
    const pending = [component.id];
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined || dropped.has(current)) {
        continue;
      }
      dropped.add(current);
      const children = byId.get(current)?.children;
      for (const child of Array.isArray(children) ? children : []) {
        pending.push(child);
      }
    }
  }
  const kept: Component[] = [];
  for (const component of components) {
    if (dropped.has(component.id)) {
      continue;
    }
    const children = Array.isArray(component.children)
      ? component.children.filter((child) => !dropped.has(child))
      : undefined;
    kept.push(children ? { ...component, children } : { ...component });
  }
  return { ok: true, value: { components: kept, dropped: [...dropped] } };
}

/** 动作是否只被已丢弃的未知组件引用。 */
function droppedActionIds(
  original: Component[],
  dropped: string[],
  actionId: string,
): boolean {
  if (dropped.length === 0) {
    return false;
  }
  const droppedSet = new Set(dropped);
  return original.some(
    (component) => droppedSet.has(component.id) && component.actionId === actionId,
  );
}

/** 表单字段路径：按 schema 展开对象与数组行。 */
function collectFormFields(component: Component, data: Record<string, unknown>): string[] {
  const prefix = typeof component.bind === 'string' ? component.bind : '';
  const rootValue = prefix === '' ? data : resolvePointer(data, prefix).value;
  const fields: string[] = [];
  collectSchemaFields(component.schema, prefix, rootValue, fields);
  return fields;
}

function collectSchemaFields(
  schema: unknown,
  prefix: string,
  value: unknown,
  fields: string[],
): void {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) {
    return;
  }
  for (const [key, sub] of Object.entries(schema.properties)) {
    if (!isPlainObject(sub)) {
      continue;
    }
    const path = `${prefix}/${key}`;
    const childValue =
      isPlainObject(value) || Array.isArray(value) ? resolvePointer(value, `/${key}`).value : undefined;
    if (isPlainObject(sub.properties)) {
      collectSchemaFields(sub, path, childValue, fields);
      continue;
    }
    const items = sub.items;
    if (isPlainObject(items) && isPlainObject(items.properties)) {
      const rows = Array.isArray(childValue) ? childValue : [];
      if (rows.length === 0) {
        fields.push(path);
        continue;
      }
      for (let index = 0; index < rows.length; index += 1) {
        collectSchemaFields(items, `${path}/${index}`, rows[index], fields);
      }
      continue;
    }
    fields.push(path);
  }
}

interface DeclaredPaths {
  paths: Set<string>;
  tableArrays: string[];
}

/** 收集已声明的写入路径：绑定路径与表单字段路径。 */
function collectDeclaredPaths(view: InlineView, data: Record<string, unknown>): DeclaredPaths {
  const paths = new Set<string>();
  const tableArrays: string[] = [];
  for (const component of view.components) {
    if (typeof component.bind === 'string' && isRestrictedPointer(component.bind)) {
      paths.add(component.bind);
      if (component.type === 'Table') {
        tableArrays.push(component.bind);
      }
    }
    if (component.type === 'Form') {
      for (const field of collectFormFields(component, data)) {
        paths.add(field);
      }
    }
  }
  return { paths, tableArrays };
}

/** 校验写权限取值。 */
function validateWritableScope(value: unknown, path: string): IUIError | null {
  if (!WRITE_SCOPES.includes(value as Writable)) {
    return fail('INVALID_FIELD', `写权限取值不合法：${String(value)}`, { path });
  }
  return null;
}

/** 校验组件上的写权限与字段元数据。 */
function validateComponentPermissions(component: Component, path: string): IUIError | null {
  if (component.writable !== undefined) {
    if (!WRITABLE_COMPONENT_TYPES.includes(component.type)) {
      return fail('INVALID_FIELD', `只有可绑定组件才能声明写权限：${component.type}`, {
        path: `${path}/writable`,
      });
    }
    const error = validateWritableScope(component.writable, `${path}/writable`);
    if (error) {
      return error;
    }
  }
  if (component.fieldMeta !== undefined) {
    if (component.type !== 'Form') {
      return fail('INVALID_FIELD', '只有表单组件才能声明字段元数据', { path: `${path}/fieldMeta` });
    }
    if (!Array.isArray(component.fieldMeta)) {
      return fail('INVALID_FIELD', '字段元数据必须是数组', { path: `${path}/fieldMeta` });
    }
    const prefix = typeof component.bind === 'string' ? component.bind : '';
    const seen = new Set<string>();
    for (let index = 0; index < component.fieldMeta.length; index += 1) {
      const field = component.fieldMeta[index];
      const fieldPath = `${path}/fieldMeta/${index}`;
      if (!isPlainObject(field)) {
        return fail('INVALID_FIELD', '字段元数据必须是普通对象', { path: fieldPath });
      }
      if (!isRestrictedPointer(field.path)) {
        return fail('INVALID_FIELD', `字段路径不是受限 JSON Pointer：${String(field.path)}`, {
          path: `${fieldPath}/path`,
        });
      }
      if (seen.has(field.path)) {
        return fail('INVALID_FIELD', `字段路径重复：${field.path}`, { path: `${fieldPath}/path` });
      }
      seen.add(field.path);
      if (prefix !== '' && !field.path.startsWith(`${prefix}/`)) {
        return fail('INVALID_FIELD', `字段路径越出表单的绑定子树：${field.path}`, {
          path: `${fieldPath}/path`,
        });
      }
      if (!isNonEmptyString(field.label)) {
        return fail('INVALID_FIELD', '字段标签必须是非空字符串', { path: `${fieldPath}/label` });
      }
      const scopeError = validateWritableScope(field.writable, `${fieldPath}/writable`);
      if (scopeError) {
        return scopeError;
      }
    }
  }
  return null;
}

interface ViewValidation {
  view: InlineView;
  dropped: string[];
  declaredPaths: DeclaredPaths;
}

/** 校验内联视图：模式、组件树、绑定与动作。 */
function validateInlineView(
  raw: unknown,
  data: Record<string, unknown>,
  caps: Capabilities,
  limits: Limits,
  path: string,
): { ok: true; value: ViewValidation } | { ok: false; error: IUIError } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: fail('INVALID_FIELD', '视图必须是普通对象', { path }) };
  }
  const modes = validateModes(raw.modes, caps, `${path}/modes`);
  if (modes.error) {
    return { ok: false, error: modes.error };
  }
  const root = raw.root;
  const declaredComponents = raw.components;
  const declaredActions = raw.actions;
  if (!isNonEmptyString(root)) {
    return { ok: false, error: fail('INVALID_FIELD', '视图根节点必须是非空字符串', { path: `${path}/root` }) };
  }
  const tree = validateComponentTree(declaredComponents, root, `${path}/components`);
  if (!tree.ok) {
    return { ok: false, error: tree.error };
  }
  if (tree.value.components.length > limits.nodes) {
    return {
      ok: false,
      error: fail('LIMIT_EXCEEDED', `组件数量超过上限 ${limits.nodes}`, {
        path: `${path}/components`,
        data: { limit: 'nodes' },
      }),
    };
  }
  if (tree.value.depth > limits.depth) {
    return {
      ok: false,
      error: fail('LIMIT_EXCEEDED', `组件树深度超过上限 ${limits.depth}`, {
        path: `${path}/components`,
        data: { limit: 'depth' },
      }),
    };
  }
  const typed = applyComponentTypes(tree.value.components, caps, `${path}/components`);
  if (!typed.ok) {
    return { ok: false, error: typed.error };
  }
  let fieldCount = 0;
  for (const component of typed.value.components) {
    const permissionError = validateComponentPermissions(component, `${path}/components/${component.id}`);
    if (permissionError) {
      return { ok: false, error: permissionError };
    }
    if (component.type === 'Form') {
      fieldCount += collectFormFields(component, data).length;
    }
  }
  if (fieldCount > limits.fields) {
    return {
      ok: false,
      error: fail('LIMIT_EXCEEDED', `表单字段数超过上限 ${limits.fields}`, {
        path: `${path}/components`,
        data: { limit: 'fields' },
      }),
    };
  }
  for (const component of typed.value.components) {
    if (typeof component.pageSize === 'number' && component.pageSize > limits.rowsPerPage) {
      return {
        ok: false,
        error: fail('LIMIT_EXCEEDED', `表格每页行数超过上限 ${limits.rowsPerPage}`, {
          path: `${path}/components/${component.id}/pageSize`,
          data: { limit: 'rowsPerPage' },
        }),
      };
    }
    if (Array.isArray(component.rows) && component.rows.length > limits.rowsPerPage) {
      return {
        ok: false,
        error: fail('LIMIT_EXCEEDED', `表格每页行数超过上限 ${limits.rowsPerPage}`, {
          path: `${path}/components/${component.id}/rows`,
          data: { limit: 'rowsPerPage' },
        }),
      };
    }
  }
  const actionResult = validateActionList(declaredActions, caps, `${path}/actions`);
  if (!actionResult.ok) {
    return { ok: false, error: actionResult.error };
  }
  const referenced = new Set<string>();
  for (const component of typed.value.components) {
    if (component.actionId === undefined) {
      continue;
    }
    if (!isNonEmptyString(component.actionId)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '组件动作 ID 必须是非空字符串', {
          path: `${path}/components/${component.id}/actionId`,
        }),
      };
    }
    if (!actionResult.value.some((action) => action.id === component.actionId)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `组件引用了未声明的动作：${component.actionId}`, {
          path: `${path}/components/${component.id}/actionId`,
        }),
      };
    }
    referenced.add(component.actionId);
  }
  const droppedActions = new Set<string>();
  for (const action of actionResult.value) {
    if (referenced.has(action.id)) {
      continue;
    }
    if (droppedActionIds(tree.value.components, typed.value.dropped, action.id)) {
      droppedActions.add(action.id);
      continue;
    }
    return {
      ok: false,
      error: fail('INVALID_FIELD', `动作没有被任何组件引用：${action.id}`, {
        path: `${path}/actions`,
      }),
    };
  }
  const keptActions = actionResult.value.filter((action) => !droppedActions.has(action.id));
  for (const component of typed.value.components) {
    if (component.bind === undefined) {
      continue;
    }
    if (!isRestrictedPointer(component.bind)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `绑定路径不是受限 JSON Pointer：${component.bind}`, {
          path: `${path}/components/${component.id}/bind`,
        }),
      };
    }
    if (!resolvePointer(data, component.bind).found) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `绑定路径在数据中不存在：${component.bind}`, {
          path: `${path}/components/${component.id}/bind`,
        }),
      };
    }
  }
  const view: InlineView = {
    modes: modes.value,
    root,
    components: typed.value.components,
    actions: keptActions,
  };
  return {
    ok: true,
    value: { view, dropped: typed.value.dropped, declaredPaths: collectDeclaredPaths(view, data) },
  };
}

function validateModes(
  raw: unknown,
  caps: Capabilities,
  path: string,
): { value: ViewMode[]; error?: IUIError } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { value: [], error: fail('INVALID_FIELD', '视图模式必须是非空数组', { path }) };
  }
  const supported: ViewMode[] = [];
  for (const mode of raw) {
    if (mode !== 'inline' && mode !== 'fullscreen') {
      return { value: [], error: fail('INVALID_FIELD', `视图模式不受支持：${String(mode)}`, { path }) };
    }
    if (caps.layouts.includes(mode) && !supported.includes(mode)) {
      supported.push(mode);
    }
  }
  if (supported.length === 0) {
    return { value: [], error: fail('UNSUPPORTED_VERSION', '没有宿主支持的视图模式', { path }) };
  }
  return { value: supported };
}

function validateActionList(
  raw: unknown,
  caps: Capabilities,
  path: string,
): { ok: true; value: ActionRequest[] } | { ok: false; error: IUIError } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: fail('INVALID_FIELD', '动作列表必须是数组', { path }) };
  }
  const actions: ActionRequest[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const action = raw[index];
    const actionPath = `${path}/${index}`;
    if (!isPlainObject(action)) {
      return { ok: false, error: fail('INVALID_FIELD', '动作必须是普通对象', { path: actionPath }) };
    }
    const id = action.id;
    if (!isNonEmptyString(id)) {
      return { ok: false, error: fail('INVALID_FIELD', '动作 ID 必须是非空字符串', { path: `${actionPath}/id` }) };
    }
    if (seen.has(id)) {
      return { ok: false, error: fail('INVALID_FIELD', `动作 ID 重复：${id}`, { path: `${actionPath}/id` }) };
    }
    seen.add(id);
    const kind = action.kind as ActionKind;
    if (!ACTION_KINDS.includes(kind)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `动作类别不合法：${String(action.kind)}`, { path: `${actionPath}/kind` }),
      };
    }
    for (const key of ['executable', 'prepare', 'terminal']) {
      if (hasOwn(action, key)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `模型不能声明宿主属性：${key}`, { path: `${actionPath}/${key}` }),
        };
      }
    }
    for (const key of ['read', 'write'] as const) {
      const paths = action[key];
      if (paths === undefined) {
        continue;
      }
      if (!Array.isArray(paths)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `动作的 ${key} 必须是数组`, { path: `${actionPath}/${key}` }),
        };
      }
      for (const pointer of paths) {
        if (!isRestrictedPointer(pointer)) {
          return {
            ok: false,
            error: fail('INVALID_FIELD', `动作的 ${key} 含非法路径：${String(pointer)}`, {
              path: `${actionPath}/${key}`,
            }),
          };
        }
      }
    }
    if (kind === 'tool' && !caps.actions.includes(id)) {
      return {
        ok: false,
        error: fail('ACTION_UNAVAILABLE', `宿主未声明该动作能力：${id}`, { path: `${actionPath}/id` }),
      };
    }
    const request: ActionRequest = { id, kind };
    if (Array.isArray(action.read)) {
      request.read = action.read as string[];
    }
    if (Array.isArray(action.write)) {
      request.write = action.write as string[];
    }
    actions.push(request);
  }
  return { ok: true, value: actions };
}

/** 校验动作描述符清单（宿主收窄后的有效动作）。 */
export function validateActionDescriptors(
  raw: unknown,
  path: string,
): { ok: true; value: ActionDescriptor[] } | { ok: false; error: IUIError } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: fail('INVALID_FIELD', '有效动作清单必须是数组', { path }) };
  }
  const descriptors: ActionDescriptor[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const action = raw[index];
    const actionPath = `${path}/${index}`;
    if (!isPlainObject(action)) {
      return { ok: false, error: fail('INVALID_FIELD', '有效动作必须是普通对象', { path: actionPath }) };
    }
    const id = action.id;
    if (!isNonEmptyString(id)) {
      return { ok: false, error: fail('INVALID_FIELD', '动作 ID 必须是非空字符串', { path: `${actionPath}/id` }) };
    }
    if (seen.has(id)) {
      return { ok: false, error: fail('INVALID_FIELD', `动作 ID 重复：${id}`, { path: `${actionPath}/id` }) };
    }
    seen.add(id);
    const kind = action.kind as ActionKind;
    if (!ACTION_KINDS.includes(kind)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `动作类别不合法：${String(action.kind)}`, { path: `${actionPath}/kind` }),
      };
    }
    if (action.prepare !== 'required' && action.prepare !== 'none') {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `准备要求不合法：${String(action.prepare)}`, {
          path: `${actionPath}/prepare`,
        }),
      };
    }
    if (typeof action.executable !== 'boolean' || typeof action.terminal !== 'boolean') {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '可执行与终结标记必须是布尔值', { path: actionPath }),
      };
    }
    const descriptor: ActionDescriptor = {
      id,
      kind,
      prepare: action.prepare,
      executable: action.executable,
      terminal: action.terminal,
    };
    if (Array.isArray(action.read)) {
      descriptor.read = action.read as string[];
    }
    if (Array.isArray(action.write)) {
      descriptor.write = action.write as string[];
    }
    if (typeof action.label === 'string') {
      descriptor.label = action.label;
    }
    descriptors.push(descriptor);
  }
  return { ok: true, value: descriptors };
}

function validateIssueList(
  raw: unknown,
  path: string,
): { ok: true; value: Issue[] } | { ok: false; error: IUIError } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: fail('INVALID_FIELD', '问题列表必须是数组', { path }) };
  }
  const issues: Issue[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const issue = raw[index];
    const issuePath = `${path}/${index}`;
    if (!isPlainObject(issue)) {
      return { ok: false, error: fail('INVALID_FIELD', '问题条目必须是普通对象', { path: issuePath }) };
    }
    if (issue.severity !== 'error' && issue.severity !== 'warning' && issue.severity !== 'info') {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `问题级别不合法：${String(issue.severity)}`, {
          path: `${issuePath}/severity`,
        }),
      };
    }
    if (!isNonEmptyString(issue.message)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '问题文案必须是非空字符串', { path: `${issuePath}/message` }),
      };
    }
    const entry: Issue = { severity: issue.severity, message: issue.message };
    if (typeof issue.path === 'string') {
      entry.path = issue.path;
    }
    if (typeof issue.ruleVersion === 'string') {
      entry.ruleVersion = issue.ruleVersion;
    }
    if (issue.source === 'schema' || issue.source === 'provider') {
      entry.source = issue.source;
    }
    issues.push(entry);
  }
  return { ok: true, value: issues };
}

/**
 * 校验宿主展开后的快照。
 */
export function validateSnapshot(
  raw: unknown,
  caps: Capabilities,
  limits?: Partial<Limits>,
): Result<SurfaceSnapshot> {
  const effective = resolveLimits(caps, limits);
  if (!isPlainObject(raw)) {
    return { ok: false, error: fail('INVALID_FIELD', '快照必须是普通对象') };
  }
  if (raw.protocol !== 'iui/1.0' || !caps.protocolMajors.includes('1')) {
    return {
      ok: false,
      error: fail('UNSUPPORTED_VERSION', `不支持的协议版本：${String(raw.protocol)}`, {
        safeSummary: buildSafeSummary(raw),
      }),
    };
  }
  if (raw.catalog !== 'base/1' || !caps.catalogVersions.includes('base/1')) {
    return {
      ok: false,
      error: fail('UNSUPPORTED_VERSION', `不支持的目录版本：${String(raw.catalog)}`, {
        safeSummary: buildSafeSummary(raw),
      }),
    };
  }
  let expandedBytes = 0;
  try {
    expandedBytes = Buffer.byteLength(canonicalize(raw), 'utf8');
  } catch (error) {
    return {
      ok: false,
      error: fail('INVALID_FIELD', `快照不是可规范化的 JSON：${String(error)}`),
    };
  }
  if (expandedBytes > effective.expandedBytes) {
    return {
      ok: false,
      error: fail('LIMIT_EXCEEDED', `展开快照超过 ${effective.expandedBytes} 字节`, {
        data: { limit: 'expandedBytes' },
      }),
    };
  }
  const surfaceId = raw.surfaceId;
  const revision = raw.revision;
  const status = raw.status as SurfaceStatus;
  const title = raw.title;
  const summary = raw.summary;
  if (!isNonEmptyString(surfaceId)) {
    return { ok: false, error: fail('INVALID_FIELD', '卡片 ID 必须是非空字符串', { path: '/surfaceId' }) };
  }
  if (!isSafeIntegerAtLeast(revision, 1)) {
    return { ok: false, error: fail('INVALID_FIELD', '卡片版本必须是大于等于 1 的安全整数', { path: '/revision' }) };
  }
  if (!SURFACE_STATUSES.includes(status)) {
    return { ok: false, error: fail('INVALID_FIELD', `卡片状态不合法：${String(raw.status)}`, { path: '/status' }) };
  }
  if (typeof title !== 'string' || title.length > 120) {
    return { ok: false, error: fail('INVALID_FIELD', '标题必须是 120 字符以内的字符串', { path: '/title' }) };
  }
  if (typeof summary !== 'string' || summary.length > 500) {
    return { ok: false, error: fail('INVALID_FIELD', '摘要必须是 500 字符以内的字符串', { path: '/summary' }) };
  }
  const data = raw.data;
  if (!isPlainObject(data)) {
    return { ok: false, error: fail('INVALID_FIELD', '数据必须是普通对象', { path: '/data' }) };
  }
  const dataError = validateDataValue(data, '/data');
  if (dataError) {
    return { ok: false, error: dataError };
  }
  const view = raw.view;
  if (!isPlainObject(view)) {
    return { ok: false, error: fail('INVALID_FIELD', '视图必须是普通对象', { path: '/view' }) };
  }
  if (view.template !== undefined) {
    return {
      ok: false,
      error: fail('INVALID_FIELD', '快照必须使用展开后的内联视图', { path: '/view/template' }),
    };
  }
  const viewResult = validateInlineView(view, data, caps, effective, '/view');
  if (!viewResult.ok) {
    return { ok: false, error: viewResult.error };
  }
  const descriptors = validateActionDescriptors(raw.actions, '/actions');
  if (!descriptors.ok) {
    return { ok: false, error: descriptors.error };
  }
  if (descriptors.value.length > effective.actions) {
    return {
      ok: false,
      error: fail('LIMIT_EXCEEDED', `动作数超过上限 ${effective.actions}`, {
        path: '/actions',
        data: { limit: 'actions' },
      }),
    };
  }
  const snapshot: SurfaceSnapshot = {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId,
    revision,
    status,
    title,
    summary,
    view: viewResult.value.view,
    data,
    actions: descriptors.value,
  };
  if (viewResult.value.dropped.length > 0) {
    snapshot.dropped = viewResult.value.dropped;
  }
  if (raw.validation !== undefined) {
    const validation = raw.validation;
    if (!isPlainObject(validation)) {
      return { ok: false, error: fail('INVALID_FIELD', '预检结果必须是普通对象', { path: '/validation' }) };
    }
    const dataRevision = validation.dataRevision;
    const templateFingerprint = validation.templateFingerprint;
    const sourceVersion = validation.sourceVersion;
    const ruleVersion = validation.ruleVersion;
    if (!isSafeIntegerAtLeast(dataRevision, 0)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '数据版本必须是安全整数', { path: '/validation/dataRevision' }),
      };
    }
    if (!isNonEmptyString(templateFingerprint)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', 'templateFingerprint 必须是非空字符串', {
          path: '/validation/templateFingerprint',
        }),
      };
    }
    if (!isNonEmptyString(sourceVersion)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', 'sourceVersion 必须是非空字符串', {
          path: '/validation/sourceVersion',
        }),
      };
    }
    if (!isNonEmptyString(ruleVersion)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', 'ruleVersion 必须是非空字符串', {
          path: '/validation/ruleVersion',
        }),
      };
    }
    const issues = validateIssueList(validation.issues, '/validation/issues');
    if (!issues.ok) {
      return { ok: false, error: issues.error };
    }
    const state: ValidationState = {
      dataRevision,
      templateFingerprint,
      sourceVersion,
      ruleVersion,
      issues: issues.value,
    };
    if (typeof validation.expiresAt === 'string') {
      state.expiresAt = validation.expiresAt;
    }
    snapshot.validation = state;
  }
  if (raw.receipts !== undefined) {
    if (!Array.isArray(raw.receipts)) {
      return { ok: false, error: fail('INVALID_FIELD', '回执列表必须是数组', { path: '/receipts' }) };
    }
    const receipts: Receipt[] = [];
    for (let index = 0; index < raw.receipts.length; index += 1) {
      const receipt = raw.receipts[index];
      const receiptPath = `/receipts/${index}`;
      if (!isPlainObject(receipt)) {
        return { ok: false, error: fail('INVALID_FIELD', '回执必须是普通对象', { path: receiptPath }) };
      }
      const operationId = receipt.operationId;
      const actionId = receipt.actionId;
      const operationStatus = receipt.status as OperationStatus;
      const statusVersion = receipt.statusVersion;
      const receiptRevision = receipt.revision;
      if (!isNonEmptyString(operationId) || !isNonEmptyString(actionId)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', '回执缺少操作编号或动作编号', { path: receiptPath }),
        };
      }
      if (!OPERATION_STATUSES.includes(operationStatus)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `操作状态不合法：${String(receipt.status)}`, {
            path: `${receiptPath}/status`,
          }),
        };
      }
      if (!isSafeIntegerAtLeast(statusVersion, 0) || !isSafeIntegerAtLeast(receiptRevision, 1)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', '回执的状态版本或卡片版本不合法', { path: receiptPath }),
        };
      }
      const entry: Receipt = {
        operationId,
        actionId,
        status: operationStatus,
        statusVersion,
        revision: receiptRevision,
      };
      if (isPlainObject(receipt.receipt)) {
        entry.receipt = receipt.receipt;
      }
      receipts.push(entry);
    }
    snapshot.receipts = receipts;
  }
  if (raw.protected !== undefined) {
    if (!Array.isArray(raw.protected)) {
      return { ok: false, error: fail('INVALID_FIELD', '保护路径必须是数组', { path: '/protected' }) };
    }
    const seen = new Set<string>();
    const protectedPaths: string[] = [];
    for (let index = 0; index < raw.protected.length; index += 1) {
      const pointer = raw.protected[index];
      if (!isRestrictedPointer(pointer)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `保护路径不是受限 JSON Pointer：${String(pointer)}`, {
            path: `/protected/${index}`,
          }),
        };
      }
      if (seen.has(pointer)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `保护路径重复：${pointer}`, { path: `/protected/${index}` }),
        };
      }
      seen.add(pointer);
      if (!viewResult.value.declaredPaths.paths.has(pointer)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `保护路径未在视图中声明：${pointer}`, {
            path: `/protected/${index}`,
          }),
        };
      }
      protectedPaths.push(pointer);
    }
    snapshot.protected = protectedPaths;
  }
  if (raw.origin !== undefined) {
    if (!isPlainObject(raw.origin)) {
      return { ok: false, error: fail('INVALID_FIELD', '来源信息必须是普通对象', { path: '/origin' }) };
    }
    const origin: { templateFingerprint?: string; sourceVersion?: string } = {};
    for (const key of ['templateFingerprint', 'sourceVersion'] as const) {
      const value = raw.origin[key];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `${key} 必须是 1 至 128 字符的字符串`, { path: `/origin/${key}` }),
        };
      }
      origin[key] = value;
    }
    snapshot.origin = origin;
  }
  return { ok: true, value: snapshot };
}

/**
 * 校验模型侧工具意图。
 */
export function validateIntent(
  raw: unknown,
  caps: Capabilities,
  limits?: Partial<Limits>,
): Result<ToolIntent> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: fail('INVALID_FIELD', '意图必须是普通对象') };
  }
  const kind = raw.kind;
  if (kind === 'present') {
    return validatePresentIntent(raw, caps, limits);
  }
  if (kind === 'update') {
    return validateUpdateIntent(raw);
  }
  if (kind === 'close') {
    return validateCloseIntent(raw);
  }
  return { ok: false, error: fail('INVALID_FIELD', `未知的意图类别：${String(kind)}`, { path: '/kind' }) };
}

function validateTitleAndSummary(raw: Record<string, unknown>): IUIError | null {
  const title = raw.title;
  const summary = raw.summary;
  if (typeof title !== 'string' || title.length > 120) {
    return fail('INVALID_FIELD', '标题必须是 120 字符以内的字符串', { path: '/title' });
  }
  if (typeof summary !== 'string' || summary.length > 500) {
    return fail('INVALID_FIELD', '摘要必须是 500 字符以内的字符串', { path: '/summary' });
  }
  return null;
}

function validatePresentIntent(
  raw: Record<string, unknown>,
  caps: Capabilities,
  limits?: Partial<Limits>,
): Result<ToolIntent> {
  const effective = resolveLimits(caps, limits);
  const headerError = validateTitleAndSummary(raw);
  if (headerError) {
    return { ok: false, error: headerError };
  }
  const title = raw.title as string;
  const summary = raw.summary as string;
  const view = raw.view;
  if (!isPlainObject(view)) {
    return { ok: false, error: fail('INVALID_FIELD', '视图必须是普通对象', { path: '/view' }) };
  }
  const templateRef = view.template;
  if (templateRef !== undefined) {
    if (!isNonEmptyString(templateRef)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '模板引用必须是非空字符串', { path: '/view/template' }),
      };
    }
    for (const key of ['root', 'components', 'actions']) {
      if (view[key] !== undefined) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `模板模式不允许内联 ${key}`, { path: `/view/${key}` }),
        };
      }
    }
    if (raw.data !== undefined) {
      return { ok: false, error: fail('INVALID_FIELD', '模板模式不允许内联数据', { path: '/data' }) };
    }
    const sourceRef = raw.sourceRef;
    if (!isNonEmptyString(sourceRef)) {
      return { ok: false, error: fail('INVALID_FIELD', '模板模式必须提供来源引用', { path: '/sourceRef' }) };
    }
    const modes = validateModes(view.modes, caps, '/view/modes');
    if (modes.error) {
      return { ok: false, error: modes.error };
    }
    const templateView: TemplateView = { modes: modes.value, template: templateRef };
    const intent: PresentIntent = {
      kind: 'present',
      title,
      summary,
      view: templateView,
      sourceRef,
    };
    return { ok: true, value: intent };
  }
  if (raw.sourceRef !== undefined) {
    return { ok: false, error: fail('INVALID_FIELD', '内联模式不允许来源引用', { path: '/sourceRef' }) };
  }
  const rawData = raw.data;
  const data = rawData === undefined ? {} : rawData;
  if (!isPlainObject(data)) {
    return { ok: false, error: fail('INVALID_FIELD', '数据必须是普通对象', { path: '/data' }) };
  }
  const dataError = validateDataValue(data, '/data');
  if (dataError) {
    return { ok: false, error: dataError };
  }
  const viewResult = validateInlineView(view, data, caps, effective, '/view');
  if (!viewResult.ok) {
    return { ok: false, error: viewResult.error };
  }
  const intent: PresentIntent = {
    kind: 'present',
    title,
    summary,
    view: viewResult.value.view,
  };
  if (rawData !== undefined) {
    intent.data = data;
  }
  return { ok: true, value: intent };
}

function validateUpdateIntent(raw: Record<string, unknown>): Result<ToolIntent> {
  const surfaceId = raw.surfaceId;
  const baseRevision = raw.baseRevision;
  if (!isNonEmptyString(surfaceId)) {
    return { ok: false, error: fail('INVALID_FIELD', '卡片 ID 必须是非空字符串', { path: '/surfaceId' }) };
  }
  if (!isSafeIntegerAtLeast(baseRevision, 0)) {
    return {
      ok: false,
      error: fail('INVALID_FIELD', '基线版本必须是大于等于 0 的安全整数', { path: '/baseRevision' }),
    };
  }
  const shapes = validateChangeShapes(raw.changes);
  if (!shapes.ok) {
    return { ok: false, error: shapes.error };
  }
  const intent: UpdateIntent = {
    kind: 'update',
    surfaceId,
    baseRevision,
    changes: shapes.value,
  };
  return { ok: true, value: intent };
}

function validateCloseIntent(raw: Record<string, unknown>): Result<ToolIntent> {
  const surfaceId = raw.surfaceId;
  const baseRevision = raw.baseRevision;
  const reason = raw.reason;
  if (!isNonEmptyString(surfaceId)) {
    return { ok: false, error: fail('INVALID_FIELD', '卡片 ID 必须是非空字符串', { path: '/surfaceId' }) };
  }
  if (!isSafeIntegerAtLeast(baseRevision, 0)) {
    return {
      ok: false,
      error: fail('INVALID_FIELD', '基线版本必须是大于等于 0 的安全整数', { path: '/baseRevision' }),
    };
  }
  if (!isNonEmptyString(reason)) {
    return { ok: false, error: fail('INVALID_FIELD', '关闭原因必须是非空字符串', { path: '/reason' }) };
  }
  const intent: CloseIntent = {
    kind: 'close',
    surfaceId,
    baseRevision,
    reason,
  };
  return { ok: true, value: intent };
}

/** 校验变更数组的结构、路径、重复与重叠。 */
function validateChangeShapes(raw: unknown): { ok: true; value: Change[] } | { ok: false; error: IUIError } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: fail('INVALID_FIELD', '变更列表必须是非空数组', { path: '/changes' }) };
  }
  const changes: Change[] = [];
  const paths: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const change = raw[index];
    const changePath = `/changes/${index}`;
    if (!isPlainObject(change)) {
      return { ok: false, error: fail('INVALID_FIELD', '变更项必须是普通对象', { path: changePath }) };
    }
    if (change.op === 'resetAll') {
      if (raw.length > 1) {
        return { ok: false, error: fail('INVALID_FIELD', '整卡还原必须单独出现', { path: changePath }) };
      }
      changes.push({ op: 'resetAll' });
      continue;
    }
    if (change.op !== 'set' && change.op !== 'reset') {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `变更操作不合法：${String(change.op)}`, { path: `${changePath}/op` }),
      };
    }
    const pointer = change.path;
    if (!isRestrictedPointer(pointer)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `变更路径不是受限 JSON Pointer：${String(pointer)}`, {
          path: `${changePath}/path`,
        }),
      };
    }
    for (const existing of paths) {
      if (existing === pointer) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `变更路径重复：${pointer}`, { path: `${changePath}/path` }),
        };
      }
      if (pointer.startsWith(`${existing}/`) || existing.startsWith(`${pointer}/`)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `变更路径重叠：${pointer}`, { path: `${changePath}/path` }),
        };
      }
    }
    paths.push(pointer);
    if (change.op === 'set') {
      if (!hasOwn(change, 'value')) {
        return { ok: false, error: fail('INVALID_FIELD', '赋值变更缺少 value', { path: `${changePath}/value` }) };
      }
      const valueError = validateDataValue(change.value, `${changePath}/value`);
      if (valueError) {
        return { ok: false, error: valueError };
      }
      changes.push({ op: 'set', path: pointer, value: change.value });
      continue;
    }
    changes.push({ op: 'reset', path: pointer });
  }
  return { ok: true, value: changes };
}

/**
 * 校验整批变更：路径必须已声明、类型必须相符，整批原子。
 */
export function validateChanges(
  raw: unknown,
  snapshot: SurfaceSnapshot,
  limits?: Partial<Limits>,
): Result<Change[]> {
  const shapes = validateChangeShapes(raw);
  if (!shapes.ok) {
    return { ok: false, error: shapes.error };
  }
  const view = snapshot.view;
  if (view.template !== undefined) {
    return { ok: false, error: fail('INVALID_FIELD', '模板视图不支持直接变更', { path: '/view' }) };
  }
  const declared = collectDeclaredPaths(view, snapshot.data);
  for (const change of shapes.value) {
    if (change.op === 'resetAll') {
      continue;
    }
    const pointer = change.path;
    for (const tablePath of declared.tableArrays) {
      if (pointer === tablePath || pointer.startsWith(`${tablePath}/`)) {
        const segment = pointer.slice(tablePath.length + 1).split('/')[0];
        if (segment !== undefined && /^(0|[1-9][0-9]*)$/.test(segment)) {
          return {
            ok: false,
            error: fail('INVALID_FIELD', `表格行只能用稳定行键修改：${pointer}`, { path: pointer }),
          };
        }
      }
    }
    if (!declared.paths.has(pointer)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `变更路径未在视图中声明：${pointer}`, { path: pointer }),
      };
    }
    if (change.op !== 'set') {
      continue;
    }
    if (change.value === null) {
      continue;
    }
    const existing = resolvePointer(snapshot.data, pointer);
    if (!existing.found || existing.value === null) {
      continue;
    }
    const expected = dataTypeOf(existing.value);
    const actual = change.value;
    const matches =
      (expected === 'string' && typeof actual === 'string') ||
      (expected === 'number' && typeof actual === 'number' && Number.isFinite(actual)) ||
      (expected === 'boolean' && typeof actual === 'boolean') ||
      (expected === 'object' && isPlainObject(actual)) ||
      (expected === 'array' && Array.isArray(actual));
    if (!matches) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `变更值类型不符：${pointer}`, { path: pointer }),
      };
    }
  }
  return { ok: true, value: shapes.value };
}

/**
 * 校验提交前的确认凭据。
 */
export function validateConfirmation(raw: unknown): Result<Confirmation> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: fail('INVALID_FIELD', '确认凭据必须是普通对象') };
  }
  const actionId = raw.actionId;
  const revision = raw.revision;
  if (!isNonEmptyString(actionId)) {
    return { ok: false, error: fail('INVALID_FIELD', '动作 ID 必须是非空字符串', { path: '/actionId' }) };
  }
  if (!isSafeIntegerAtLeast(revision, 1)) {
    return {
      ok: false,
      error: fail('INVALID_FIELD', '卡片版本必须是大于等于 1 的安全整数', { path: '/revision' }),
    };
  }
  if (typeof raw.summary !== 'string') {
    return { ok: false, error: fail('INVALID_FIELD', '确认文案必须是字符串', { path: '/summary' }) };
  }
  const issues = validateIssueList(raw.issues, '/issues');
  if (!issues.ok) {
    return { ok: false, error: issues.error };
  }
  const warnings = validateIssueList(raw.warnings, '/warnings');
  if (!warnings.ok) {
    return { ok: false, error: warnings.error };
  }
  for (const key of ['confirmationRef', 'confirmationExpiresAt'] as const) {
    const value = raw[key];
    if (value !== null && typeof value !== 'string') {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `${key} 必须是字符串或 null`, { path: `/${key}` }),
      };
    }
  }
  const confirmation: Confirmation = {
    actionId,
    revision,
    summary: raw.summary,
    issues: issues.value,
    warnings: warnings.value,
    confirmationRef: raw.confirmationRef as string | null,
    confirmationExpiresAt: raw.confirmationExpiresAt as string | null,
  };
  return { ok: true, value: confirmation };
}

/**
 * 校验内联描述文本：先按 UTF-8 字节数判断上限，再严格解析，最后校验意图。
 */
export function validateIntentText(
  text: string,
  caps: Capabilities,
  limits?: Partial<Limits>,
): Result<ToolIntent> {
  const effective = resolveLimits(caps, limits);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > effective.inlineBytes) {
    return {
      ok: false,
      error: fail('LIMIT_EXCEEDED', `内联描述超过 ${effective.inlineBytes} 字节`, {
        data: { limit: 'inlineBytes' },
      }),
    };
  }
  const parsed = parseStrictJSON(text);
  if (!parsed.ok) {
    return parsed;
  }
  return validateIntent(parsed.value, caps, limits);
}

/** 视图里允许 AI 写入的路径，按组件声明顺序去重。 */
export function aiWritablePaths(view: View): string[] {
  return writablePaths(view, ['ai', 'both']);
}

/** 视图里允许用户写入的路径，按组件声明顺序去重。 */
export function userWritablePaths(view: View): string[] {
  return writablePaths(view, ['user', 'both']);
}

function writablePaths(view: View, scopes: Writable[]): string[] {
  if (view.template !== undefined) {
    return [];
  }
  const result: string[] = [];
  const push = (path: string): void => {
    if (!result.includes(path)) {
      result.push(path);
    }
  };
  for (const component of view.components) {
    if (component.type === 'Form') {
      for (const field of component.fieldMeta ?? []) {
        if (scopes.includes(field.writable)) {
          push(field.path);
        }
      }
      continue;
    }
    if (component.writable !== undefined && scopes.includes(component.writable)) {
      if (typeof component.bind === 'string') {
        push(component.bind);
      }
    }
  }
  return result;
}
