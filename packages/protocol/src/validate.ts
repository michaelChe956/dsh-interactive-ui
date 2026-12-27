/**
 * 受限协议的类型定义与校验器。
 *
 * 校验顺序固定：先按字节与原始数量预检拒绝，再校验指针、组件树、单父、唯一 ID、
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
  /**
   * 来源展开按初始数据物化的条目。读侧只把它当叠加层：路径不再属于按当前数据枚举出的记录时，
   * 不提供权限与标签、不计数；没有此标记的条目是独立声明。
   */
  materialized?: boolean;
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

/** 简单输入组件：其绑定路径本身就是一个可写字段。 */
export const SIMPLE_INPUT_TYPES: readonly ComponentType[] = [
  'Choice',
  'TextInput',
  'NumberInput',
  'DateInput',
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
  /** 只在列出的视图模式里显示；缺省时所有模式都显示。 */
  showIn?: ViewMode[];
  [key: string]: unknown;
}

/** 动作类别。 */
export type ActionKind = 'local' | 'agent' | 'tool';

/** 快照里动作清单的来源：模型内联描述，或获准模板经宿主展开。声明了 tool 动作的快照必须标明 template。 */
export type ActionSource = 'model' | 'template';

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
  origin?: { templateFingerprint?: string; sourceVersion?: string; actionSource?: ActionSource };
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

/** Schema 受限子集允许的类型。 */
const ALLOWED_SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
]);

/** Schema 受限子集允许的取值格式；三者都是协议的值约束，只作用于 type 为 string 的节点。 */
const ALLOWED_FORMATS = new Set(['date', 'date-time', 'decimal']);

/** UI Schema 允许的关键字。 */
const ALLOWED_UI_SCHEMA_KEYS = new Set(['type', 'scope', 'elements', 'label', 'options']);

/** UI Schema 允许的控件类型。 */
const ALLOWED_UI_SCHEMA_TYPES = new Set([
  'Control',
  'VerticalLayout',
  'HorizontalLayout',
  'Group',
  'Categorization',
  'Label',
]);

/** UI Schema 选项允许的键。 */
const ALLOWED_UI_SCHEMA_OPTIONS = new Set(['format', 'readonly', 'hidden', 'disabled', 'multi']);
/** 工具意图专用的顶层字段：快照不得携带。与发布 Schema $defs.intent 的专用字段一致。 */
const INTENT_ONLY_FIELDS: readonly string[] = ['kind', 'sourceRef', 'baseRevision', 'changes', 'reason'];
/** 快照专用的顶层字段：工具意图不得携带。与发布 Schema $defs.snapshot 的专用字段一致。 */
const SNAPSHOT_ONLY_FIELDS: readonly string[] = [
  'protocol',
  'catalog',
  'revision',
  'status',
  'actions',
  'validation',
  'receipts',
  'protected',
  'origin',
  'dropped',
];

/** 数据值的类型标签，用于变更的类型一致性判断。 */
export type DataType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'object'
  | 'array'
  | 'null'
  | 'unknown';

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

/** UTF-8 字节数；浏览器与 Node 通用。 */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function dataTypeOf(value: unknown): DataType {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  if (typeof value === 'object') {
    return isPlainObject(value) ? 'object' : 'unknown';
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
  return 'unknown';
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

/** 取默认值、能力与调用方三者中最严格的限额，调用方不能放宽。 */
function resolveLimits(caps: Capabilities, limits?: Partial<Limits>): Limits {
  const resolved: Limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    const capability = caps.limits?.[key];
    const caller = limits?.[key];
    if (typeof capability === 'number') {
      resolved[key] = Math.min(resolved[key], capability);
    }
    if (typeof caller === 'number') {
      resolved[key] = Math.min(resolved[key], caller);
    }
  }
  return resolved;
}

/** 单个受限指针段：非空，不含 `~` 与 `/`，不是原型链字段。 */
function isPointerSegment(segment: string): boolean {
  return segment.length > 0 && !segment.includes('~') && !segment.includes('/') && !FORBIDDEN_KEYS.has(segment);
}

/** 受限 JSON Pointer：每一段都是受限指针段。 */
export function isRestrictedPointer(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    return false;
  }
  return value.slice(1).split('/').every(isPointerSegment);
}

/** 按受限指针在数据里取值；不存在时 found 为 false。 */
export function resolvePointer(data: unknown, pointer: string): { found: boolean; value: unknown } {
  let current: unknown = data;
  for (const segment of pointer.slice(1).split('/')) {
    if (Array.isArray(current)) {
      if (!isArrayIndex(segment)) {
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

/** 正则词元的类别：可量化的单字符或字符集合原子，不可量化的零宽断言。 */
type PatternToken = 'char' | 'class' | 'assertion';

/** 字符集合原子转义：可以量化，不能成为范围端点。 */
const CLASS_ATOM_ESCAPES = 'dDwWsS';

/** 常规控制转义与 `\b`（类内退格）、`\0` 对应的码元。 */
const CONTROL_ESCAPES: Record<string, number> = { n: 10, r: 13, t: 9, f: 12, v: 11, b: 8, '0': 0 };

/** 正则保留标点及 `/`：标点转义只允许这些字符。 */
const REGEX_PUNCTUATION = '^$\\.*+?()[]{}|/';

/** 类外必须转义才能作为字面量的结构字符。 */
const REGEX_SYNTAX = '()]}|.';

/**
 * 读取一个完整转义词元并返回类别与结束位置；非法转义返回 null。
 *
 * 类内 `\b` 是退格字符，`\B` 不在类转义白名单；`\x` 恰消费两个 hex 位，`\u` 恰消费四个；
 * `\0` 之后不得紧跟数字；反向引用、八进制、未知字母转义与 `p`/`P` 属性转义一律拒绝；
 * 标点转义仅允许正则保留标点及 `/`，`\-` 限于字符类。
 */
function readEscape(pattern: string, start: number, inClass: boolean): { kind: PatternToken; end: number } | null {
  const char = pattern[start + 1];
  if (char === undefined) {
    return null;
  }
  if (CLASS_ATOM_ESCAPES.includes(char)) {
    return { kind: 'class', end: start + 2 };
  }
  if (char === 'b') {
    return { kind: inClass ? 'char' : 'assertion', end: start + 2 };
  }
  if (char === 'B') {
    return inClass ? null : { kind: 'assertion', end: start + 2 };
  }
  if (CONTROL_ESCAPES[char] !== undefined) {
    const follower = pattern[start + 2];
    if (char === '0' && follower !== undefined && follower >= '0' && follower <= '9') {
      return null;
    }
    return { kind: 'char', end: start + 2 };
  }
  if (char === 'x' || char === 'u') {
    const width = char === 'x' ? 2 : 4;
    const digits = pattern.slice(start + 2, start + 2 + width);
    return digits.length === width && /^[0-9a-fA-F]+$/.test(digits)
      ? { kind: 'char', end: start + 2 + width }
      : null;
  }
  if (/[A-Za-z0-9]/.test(char)) {
    return null;
  }
  if (char === '-') {
    return inClass ? { kind: 'char', end: start + 2 } : null;
  }
  return REGEX_PUNCTUATION.includes(char) ? { kind: 'char', end: start + 2 } : null;
}

/** 单字符转义词元解码后的 UTF-16 码元；字符类范围按码元比较。 */
function codeUnitOf(escape: string): number {
  const control = CONTROL_ESCAPES[escape[1] ?? ''];
  if (control !== undefined) {
    return control;
  }
  return escape[1] === 'x' || escape[1] === 'u' ? parseInt(escape.slice(2), 16) : escape.charCodeAt(1);
}

/**
 * 扫描字符类并返回类尾之后的位置；未闭合、空类或非法项返回 -1。
 * 用同一个转义步骤消费完整词元，`\]` 不会被当成类尾；允许前导 `^` 与首尾字面 `-`，
 * 范围仅允许两个单字符端点，倒序或集合端点拒绝。
 */
function scanClass(pattern: string, start: number): number {
  let index = pattern[start + 1] === '^' ? start + 2 : start + 1;
  let items = 0;
  // 读取一个类项：返回端点码元（集合原子为 -1）与结束位置。
  const readItem = (at: number): { unit: number; end: number } | null => {
    const char = pattern[at];
    if (char === undefined || char === '[') {
      return null;
    }
    if (char !== '\\') {
      return { unit: char.charCodeAt(0), end: at + 1 };
    }
    const escape = readEscape(pattern, at, true);
    if (escape === null) {
      return null;
    }
    return { unit: escape.kind === 'char' ? codeUnitOf(pattern.slice(at, escape.end)) : -1, end: escape.end };
  };
  while (pattern[index] !== undefined && pattern[index] !== ']') {
    const item = readItem(index);
    if (item === null) {
      return -1;
    }
    if (pattern[item.end] === '-' && pattern[item.end + 1] !== undefined && pattern[item.end + 1] !== ']') {
      const right = readItem(item.end + 1);
      if (right === null || item.unit < 0 || right.unit < item.unit) {
        return -1;
      }
      index = right.end;
    } else {
      index = item.end;
    }
    items += 1;
  }
  return items > 0 && pattern[index] === ']' ? index + 1 : -1;
}

/**
 * 正则的有限语法检查：按完整词元单遍扫描，只允许字面量、简单字符类、锚点与单原子量词。
 *
 * 分组、择一、通配、裸括号与未闭合的字符类一律拒绝，避免回溯与高开销匹配；
 * 不执行输入的正则，也不因 RegExp 能编译就放行子集外的结构。
 */
function isSafePattern(pattern: string): boolean {
  if (pattern.length > 200) {
    return false;
  }
  let index = 0;
  // 上一个词元是否可量化：断言与量词之后不能再加量词，同一原子只允许一个量词。
  let quantifiable = false;
  while (index < pattern.length) {
    const char = pattern[index] as string;
    if (char === '\\') {
      const escape = readEscape(pattern, index, false);
      if (escape === null) {
        return false;
      }
      index = escape.end;
      quantifiable = escape.kind !== 'assertion';
      continue;
    }
    if (char === '[') {
      const end = scanClass(pattern, index);
      if (end < 0) {
        return false;
      }
      index = end;
      quantifiable = true;
      continue;
    }
    if (char === '*' || char === '+' || char === '?') {
      if (!quantifiable) {
        return false;
      }
      index += 1;
      quantifiable = false;
      continue;
    }
    if (char === '{') {
      // {n} 与 {n,m} 必须是十进制整数且 0 ≤ n ≤ m ≤ 1000；{n,}、缺数字与超界拒绝。
      const close = pattern.indexOf('}', index);
      const body = close < 0 ? '' : pattern.slice(index + 1, close);
      if (close < 0 || !quantifiable || !/^\d+(,\d+)?$/.test(body)) {
        return false;
      }
      const [lowerText, upperText] = body.split(',');
      const lower = Number(lowerText);
      const upper = upperText === undefined ? lower : Number(upperText);
      if (lower > 1000 || upper > 1000 || lower > upper) {
        return false;
      }
      index = close + 1;
      quantifiable = false;
      continue;
    }
    if (char === '^' || char === '$') {
      index += 1;
      quantifiable = false;
      continue;
    }
    if (REGEX_SYNTAX.includes(char)) {
      return false;
    }
    index += 1;
    quantifiable = true;
  }
  return true;
}

/** 校验 Schema 是否落在受限子集内，并逐个校验关键字的取值形状。 */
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
  if (schema.type !== undefined) {
    const type = schema.type;
    if (typeof type !== 'string' || !ALLOWED_SCHEMA_TYPES.has(type)) {
      return fail('INVALID_FIELD', `Schema 的 type 不合法：${String(type)}`, { path: `${path}/type` });
    }
  }
  // 描述数据值的节点只要带 properties 或 items，就必须显式声明容器类型：字段枚举与保护路径的
  // 过期判定都靠它区分数组与对象，缺省时两组关键字会给出相反的答案。
  if (
    (schema.properties !== undefined || schema.items !== undefined) &&
    schema.type !== 'object' &&
    schema.type !== 'array'
  ) {
    return fail('INVALID_FIELD', `Schema 带 properties 或 items 的节点必须显式声明 type 为 object 或 array：${path}`, {
      path,
    });
  }
  if (schema.format !== undefined) {
    const format = schema.format;
    if (typeof format !== 'string' || !ALLOWED_FORMATS.has(format)) {
      return fail('INVALID_FIELD', `Schema 格式不受支持：${String(format)}`, {
        path: `${path}/format`,
      });
    }
    // 三种格式都只约束字符串取值：节点不声明 type 为 string 时格式无从作用，错在声明而不是取值。
    if (schema.type !== 'string') {
      return fail('INVALID_FIELD', `Schema 格式 ${format} 要求 type 为 string`, { path: `${path}/format` });
    }
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') {
      return fail('INVALID_FIELD', 'Schema 的 pattern 必须是字符串', { path: `${path}/pattern` });
    }
    if (!isSafePattern(schema.pattern)) {
      return fail('INVALID_FIELD', 'Schema 的 pattern 只允许简单字符类', { path: `${path}/pattern` });
    }
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      return fail('INVALID_FIELD', 'Schema 的 properties 必须是普通对象', { path: `${path}/properties` });
    }
    for (const [key, sub] of Object.entries(schema.properties)) {
      // 属性名会原样拼成字段地址，必须能一对一映射为单个受限指针段；数据里的同名键只是不可寻址。
      if (!isPointerSegment(key)) {
        return fail('INVALID_FIELD', `Schema 属性名不能作为受限指针段：${JSON.stringify(key)}`, {
          path: `${path}/properties/${key}`,
        });
      }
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
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== 'string')) {
      return fail('INVALID_FIELD', 'Schema 的 required 必须是字符串数组', { path: `${path}/required` });
    }
    if (new Set(schema.required).size !== schema.required.length) {
      return fail('INVALID_FIELD', 'Schema 的 required 不允许重复', { path: `${path}/required` });
    }
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      return fail('INVALID_FIELD', 'Schema 的 enum 必须是非空数组', { path: `${path}/enum` });
    }
    for (const value of schema.enum) {
      const type = dataTypeOf(value);
      if (type === 'object' || type === 'array' || type === 'unknown') {
        return fail('INVALID_FIELD', 'Schema 的 enum 只允许基本类型', { path: `${path}/enum` });
      }
    }
  }
  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const) {
    const value = schema[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      return fail('INVALID_FIELD', `Schema 的 ${key} 必须是有限数值`, { path: `${path}/${key}` });
    }
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    const value = schema[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      return fail('INVALID_FIELD', `Schema 的 ${key} 必须是非负整数`, { path: `${path}/${key}` });
    }
  }
  for (const key of ['title', 'description'] as const) {
    const value = schema[key];
    if (value !== undefined && typeof value !== 'string') {
      return fail('INVALID_FIELD', `Schema 的 ${key} 必须是字符串`, { path: `${path}/${key}` });
    }
  }
  return null;
}

/** decimal 的取值：仅可带负号，整数必有且多位不以零开头，有点必有小数。 */
const DECIMAL_PATTERN = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
/** date 的取值形状：YYYY-MM-DD。 */
const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
/** date-time 的取值形状：日期接大写 T、时分秒、可选的小数部分与必选的 Z 或 ±HH:mm。 */
const DATE_TIME_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/;
/** 31 天的月份；二月按闰年单独算，其余是 30 天。 */
const LONG_MONTHS: readonly number[] = [1, 3, 5, 7, 8, 10, 12];
/** 时区偏移绝对值的上限（分钟）。 */
const MAX_OFFSET_MINUTES = 14 * 60;

/** 公历里真实存在的一天：年 0001–9999，月 01–12，日不超过当月天数，闰年二月多一天。 */
function isGregorianDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12) {
    return false;
  }
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 ? (leap ? 29 : 28) : LONG_MONTHS.includes(month) ? 31 : 30;
  return day >= 1 && day <= days;
}

/** 形状先由 DATE_PATTERN 整串匹配，这里只核对日历。 */
function isDateText(text: string): boolean {
  return DATE_PATTERN.test(text) && isGregorianDate(Number(text.slice(0, 4)), Number(text.slice(5, 7)), Number(text.slice(8, 10)));
}

/**
 * 形状先由 DATE_TIME_PATTERN 整串匹配；日期、时分与偏移按固定位读取。
 * 时 00–23，分秒 00–59；偏移分钟 00–59、绝对值不超过 14:00，-00:00 不表示任何时区，一律拒绝。
 */
function isDateTimeText(text: string): boolean {
  if (!DATE_TIME_PATTERN.test(text) || !isDateText(text.slice(0, 10))) {
    return false;
  }
  if (Number(text.slice(11, 13)) > 23 || Number(text.slice(14, 16)) > 59 || Number(text.slice(17, 19)) > 59) {
    return false;
  }
  if (text.endsWith('Z')) {
    return true;
  }
  const zone = text.slice(-6);
  const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  if (Number(zone.slice(4, 6)) > 59 || minutes > MAX_OFFSET_MINUTES) {
    return false;
  }
  return !(zone.startsWith('-') && minutes === 0);
}

/** 一种受限格式的取值规则：给用户看的提示与对字符串原文的判定。 */
interface FormatRule {
  message: string;
  accepts: (text: string) => boolean;
}

/**
 * 受限格式的取值规则：只认 ASCII 数字并整串匹配，拒绝首尾空白含末尾换行；不裁剪、不转浮点、
 * 不改写原文。提示语由渲染侧原样展示并播报，所以写成面向用户的说法。
 */
const FORMAT_RULES: Record<string, FormatRule> = {
  decimal: { message: '请输入十进制数，例如 -12.30', accepts: (text) => DECIMAL_PATTERN.test(text) },
  date: { message: '请输入有效日期，格式如 2026-12-20', accepts: isDateText },
  'date-time': {
    message: '请输入带时区的有效时间，格式如 2026-12-20T09:30:00+08:00',
    accepts: isDateTimeText,
  },
};

/**
 * 按表单 Schema 核对取值格式的判定器：内联创建、快照、变更与来源签发共用这一处。
 * 沿 properties 与 items 递归到实际叶子；带 format 的节点上只接受整串匹配的字符串，null 是未填，
 * 空串、JSON 数字与其它类型一律非法。首个非法即返回指向数据根下该叶子的 INVALID_FIELD。
 * 路径在数据里缺失与 null 同义：来源初值可以不带绑定的路径。
 */
function formatErrorBelow(schema: unknown, value: unknown, path: string): IUIError | null {
  if (!isPlainObject(schema) || value === null || value === undefined) {
    return null;
  }
  const format = schema.format;
  // format 是模型给出的文本：只认自有键，原型链上的名字不是格式。
  const rule = typeof format === 'string' && hasOwn(FORMAT_RULES, format) ? FORMAT_RULES[format] : undefined;
  if (rule !== undefined && !(typeof value === 'string' && rule.accepts(value))) {
    return fail('INVALID_FIELD', rule.message, { path, data: { format } });
  }
  if (Array.isArray(value)) {
    const { items } = schema;
    if (!isPlainObject(items)) {
      return null;
    }
    for (let index = 0; index < value.length; index += 1) {
      const error = formatErrorBelow(items, value[index], `${path}/${index}`);
      if (error) {
        return error;
      }
    }
    return null;
  }
  const { properties } = schema;
  if (!isPlainObject(properties) || !isPlainObject(value)) {
    return null;
  }
  for (const [key, sub] of Object.entries(properties)) {
    if (!hasOwn(value, key)) {
      continue;
    }
    const error = formatErrorBelow(sub, value[key], `${path}/${key}`);
    if (error) {
      return error;
    }
  }
  return null;
}

/**
 * 视图里每张表单按绑定路径核对自己子树的取值格式，没有 bind 的表单核对整个数据对象。
 * 只认 Form 组件的 schema；其余组件的 schema 是展示扩展，不产生取值约束。
 */
export function validateFormFormats(
  components: readonly Component[],
  data: Record<string, unknown>,
): IUIError | null {
  for (const component of components) {
    if (component.type !== 'Form') {
      continue;
    }
    const bind = typeof component.bind === 'string' ? component.bind : '';
    const root = bind === '' ? data : resolvePointer(data, bind).value;
    const error = formatErrorBelow(component.schema, root, bind);
    if (error) {
      return error;
    }
  }
  return null;
}

function formInitialTypeErrorBelow(schema: unknown, value: unknown, path: string): IUIError | null {
  if (!isPlainObject(schema) || value === null || value === undefined) {
    return null;
  }
  const declared = schemaTypeOf(schema);
  if (declared === 'string' || declared === 'number' || declared === 'integer' || declared === 'boolean') {
    const expected = declared === 'integer' ? 'number' : declared;
    const actual = dataTypeOf(value);
    if (actual !== expected) {
      return fail(
        'INVALID_FIELD',
        `表单初值类型不符：${path}，应为 ${declared}，实际为 ${actual}。请核对原始数据后重新调用 ui_present。`,
        { path },
      );
    }
  }
  if (declared === 'array') {
    if (!Array.isArray(value)) {
      return null;
    }
    const { items } = schema;
    if (!isPlainObject(items)) {
      return null;
    }
    for (let index = 0; index < value.length; index += 1) {
      const error = formInitialTypeErrorBelow(items, value[index], `${path}/${index}`);
      if (error) {
        return error;
      }
    }
    return null;
  }
  if (declared === 'object') {
    if (!isPlainObject(value)) {
      return null;
    }
    const { properties } = schema;
    if (!isPlainObject(properties)) {
      return null;
    }
    for (const [key, sub] of Object.entries(properties)) {
      if (!hasOwn(value, key)) {
        continue;
      }
      const error = formInitialTypeErrorBelow(sub, value[key], `${path}/${key}`);
      if (error) {
        return error;
      }
    }
  }
  return null;
}

/**
 * 建卡前核对 Form 显式声明的标量 JSON 类型与初值是否一致；只拒绝冲突，不转换或改写数据。
 * 路径沿用数据根下的实际地址，供模型按错误路径核对原始资料后重新调用 ui_present。
 */
export function validatePresentFormTypes(view: unknown, data: unknown): IUIError | null {
  if (!isPlainObject(view) || !Array.isArray(view.components) || !isPlainObject(data)) {
    return null;
  }
  for (const component of view.components) {
    if (!isPlainObject(component) || component.type !== 'Form') {
      continue;
    }
    const bind = typeof component.bind === 'string' ? component.bind : '';
    const resolved = bind === '' ? { found: true, value: data } : resolvePointer(data, bind);
    if (!resolved.found) {
      continue;
    }
    const error = formInitialTypeErrorBelow(component.schema, resolved.value, bind);
    if (error) {
      return error;
    }
  }
  return null;
}

/**
 * 一条 set 的取值按表单 Schema 核对格式：指针落在哪张表单的绑定子树内，就从该表单在指针处的节点
 * 往下递归，整对象与整数组替换因此逐叶核对。
 */
function formatErrorOfSet(
  components: readonly Component[],
  pointer: string,
  value: unknown,
): IUIError | null {
  for (const component of components) {
    if (component.type !== 'Form') {
      continue;
    }
    const bind = typeof component.bind === 'string' ? component.bind : '';
    if (bind !== '' && pointer !== bind && !pointer.startsWith(`${bind}/`)) {
      continue;
    }
    const node =
      pointer === bind
        ? component.schema
        : schemaNodeAt(component.schema, pointer.slice(bind.length + 1).split('/'));
    const error = formatErrorBelow(node, value, pointer);
    if (error) {
      return error;
    }
  }
  return null;
}

/** 校验 UI Schema：v1 只认有限的关键字集，条件规则一律拒绝。 */
export function validateUiSchemaSubset(uiSchema: unknown, path: string): IUIError | null {
  if (!isPlainObject(uiSchema)) {
    return fail('INVALID_FIELD', 'UI Schema 必须是普通对象', { path });
  }
  for (const [key, node] of Object.entries(uiSchema)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return fail('INVALID_FIELD', `UI Schema 含禁止的键：${key}`, { path: `${path}/${key}` });
    }
    const error = validateUiSchemaNode(node, `${path}/${key}`);
    if (error) {
      return error;
    }
  }
  return null;
}

function validateUiSchemaNode(node: unknown, path: string): IUIError | null {
  if (!isPlainObject(node)) {
    return fail('INVALID_FIELD', 'UI Schema 节点必须是普通对象', { path });
  }
  for (const key of Object.keys(node)) {
    if (!ALLOWED_UI_SCHEMA_KEYS.has(key)) {
      return fail('INVALID_FIELD', `UI Schema 关键字不在白名单内：${key}`, { path: `${path}/${key}` });
    }
  }
  if (node.type !== undefined) {
    const type = node.type;
    if (typeof type !== 'string' || !ALLOWED_UI_SCHEMA_TYPES.has(type)) {
      return fail('INVALID_FIELD', `UI Schema 的 type 不合法：${String(type)}`, { path: `${path}/type` });
    }
  }
  if (node.scope !== undefined && typeof node.scope !== 'string') {
    return fail('INVALID_FIELD', 'UI Schema 的 scope 必须是字符串', { path: `${path}/scope` });
  }
  if (node.label !== undefined && typeof node.label !== 'string') {
    return fail('INVALID_FIELD', 'UI Schema 的 label 必须是字符串', { path: `${path}/label` });
  }
  if (node.elements !== undefined) {
    if (!Array.isArray(node.elements)) {
      return fail('INVALID_FIELD', 'UI Schema 的 elements 必须是数组', { path: `${path}/elements` });
    }
    for (let index = 0; index < node.elements.length; index += 1) {
      const error = validateUiSchemaNode(node.elements[index], `${path}/elements/${index}`);
      if (error) {
        return error;
      }
    }
  }
  if (node.options !== undefined) {
    if (!isPlainObject(node.options)) {
      return fail('INVALID_FIELD', 'UI Schema 的 options 必须是普通对象', { path: `${path}/options` });
    }
    for (const [key, value] of Object.entries(node.options)) {
      if (!ALLOWED_UI_SCHEMA_OPTIONS.has(key)) {
        return fail('INVALID_FIELD', `UI Schema 的 options 不允许 ${key}`, {
          path: `${path}/options/${key}`,
        });
      }
      if (key === 'format') {
        if (typeof value !== 'string') {
          return fail('INVALID_FIELD', 'UI Schema 的 options.format 必须是字符串', {
            path: `${path}/options/format`,
          });
        }
        continue;
      }
      if (typeof value !== 'boolean') {
        return fail('INVALID_FIELD', `UI Schema 的 options.${key} 必须是布尔值`, {
          path: `${path}/options/${key}`,
        });
      }
    }
  }
  return null;
}

/** 组件树的结构事实。 */
export interface ComponentTreeShape {
  components: Component[];
  depth: number;
}

/**
 * 校验组件树：ID 唯一、根存在、单父、无环、全部可达，并守住深度上限；
 * 非 Form 组件的 schema 必须是普通对象，这一条在能力裁剪之前检查。
 */
export function validateComponentTree(
  components: unknown,
  root: string,
  path: string,
  limits: Limits,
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
    // 只有 Form 的 schema 是表单数据 Schema；其余组件的 schema 是对象扩展，原样保留，但外层必须是普通对象。
    // 在能力裁剪之前检查：会被降级丢弃的叶子同样不能带着不合规的 schema 混过视图入口。
    if (type !== 'Form' && component.schema !== undefined && !isPlainObject(component.schema)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', '非表单组件的 schema 必须是普通对象', { path: `${path}/${id}/schema` }),
      };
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
    if (level > limits.depth) {
      return fail('LIMIT_EXCEEDED', `组件树深度超过上限 ${limits.depth}`, {
        path: `${path}/${id}`,
        data: { limit: 'depth' },
      });
    }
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

/**
 * 能力裁剪只丢可选的纯展示叶：宿主不支持、不是根、没有子项，也不带绑定、动作、写权限或字段元数据。
 * 表单一律拒绝：它的必填与校验规则没有可靠的只读降级结果，丢掉之后剩下的动作照常可执行，却不再受规则约束。
 */
function applyComponentTypes(
  components: Component[],
  caps: Capabilities,
  root: string,
  path: string,
): { ok: true; value: { components: Component[]; dropped: string[] } } | { ok: false; error: IUIError } {
  const dropped = new Set<string>();
  for (const component of components) {
    if (caps.components.includes(component.type)) {
      continue;
    }
    if (component.id === root) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `宿主不支持的根组件类型：${component.type}`, {
          path: `${path}/${component.id}/type`,
        }),
      };
    }
    const children = Array.isArray(component.children) ? component.children : [];
    if (children.length > 0) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `宿主不支持的组件类型含子项，不能整体丢弃：${component.type}`, {
          path: `${path}/${component.id}/type`,
        }),
      };
    }
    if (component.type === 'Form') {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `宿主不支持的表单组件不能丢弃：${component.id}`, {
          path: `${path}/${component.id}/type`,
        }),
      };
    }
    if (
      component.bind !== undefined ||
      component.actionId !== undefined ||
      component.fieldMeta !== undefined ||
      component.writable !== undefined
    ) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `宿主不支持的组件类型承载绑定、动作、写权限或字段元数据，不能丢弃：${component.type}`, {
          path: `${path}/${component.id}/type`,
        }),
      };
    }
    dropped.add(component.id);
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

/** 表单内一条具体路径记录的形态。 */
export type FormFieldKind = 'field' | 'collection' | 'missingCollection' | 'filledCollection';

/** 一张表单按声明顺序展开的具体路径记录。 */
export interface FormFieldRecord {
  /** 具体地址；根路径只是遍历起点，不会成为字段地址。 */
  path: string;
  /**
   * 具体字段、实际空集合、现值缺失的集合，或当前有行的集合路径。
   * filledCollection 只是精确地址：可整体改写，但不计字段，也不提供权限与标签。
   */
  kind: FormFieldKind;
  /** Schema 声明的类型；只有元数据时为 unknown。 */
  type: DataType;
  /** 表单自己的字段元数据；与 Schema 同路径时两种证据留在同一条记录里。 */
  meta?: FieldMeta;
  /** 集合的行 Schema，用来核对行模板是否确实声明了底层字段。 */
  itemsSchema?: Record<string, unknown>;
}

/** 受限指针里的规范十进制下标：0 或非零开头的数字串。 */
export function isArrayIndex(segment: string): boolean {
  return /^(0|[1-9][0-9]*)$/.test(segment);
}

/**
 * Schema 节点的容器类型，字段枚举与保护路径的过期判定共用这一处：显式 type 优先；type 缺失时
 * 只有 properties 才是对象、只有 items 才是数组，两组关键字都有或都没有则确定不了。
 * 子集规则要求带 properties 或 items 的节点必须写显式 type，后几种情形只出现在校验前的预检里。
 */
function containerKindOf(node: unknown): 'array' | 'object' | undefined {
  if (!isPlainObject(node)) {
    return undefined;
  }
  if (node.type === 'array' || node.type === 'object') {
    return node.type;
  }
  if (node.type !== undefined) {
    return undefined;
  }
  const hasProperties = isPlainObject(node.properties);
  const hasItems = isPlainObject(node.items);
  if (hasProperties === hasItems) {
    return undefined;
  }
  return hasProperties ? 'object' : 'array';
}

/**
 * 沿模板段在 Schema 里定位节点，按节点类型分派：数组节点进入 items，段是规范下标才消费，
 * 否则视作省略的行号；对象节点只读自有属性。数字键只在数组节点当行号。
 */
export function schemaNodeAt(schema: unknown, segments: string[]): unknown {
  let node = schema;
  let index = 0;
  while (index < segments.length) {
    const segment = segments[index];
    if (!isPlainObject(node) || segment === undefined) {
      return undefined;
    }
    if (containerKindOf(node) === 'array') {
      node = node.items;
      if (isArrayIndex(segment)) {
        index += 1;
      }
      continue;
    }
    const properties = node.properties;
    if (!isPlainObject(properties) || !hasOwn(properties, segment)) {
      return undefined;
    }
    node = properties[segment];
    index += 1;
  }
  return node;
}

/** 表单 Schema 在绝对地址上的节点：地址就是绑定时是整个 Schema，越出绑定子树时为空。 */
function schemaNodeAtAddress(component: Component, path: string): unknown {
  const bind = typeof component.bind === 'string' ? component.bind : '';
  if (path === bind) {
    return component.schema;
  }
  if (bind !== '' && !path.startsWith(`${bind}/`)) {
    return undefined;
  }
  return schemaNodeAt(component.schema, path.slice(bind.length + 1).split('/'));
}

function schemaTypeOf(schema: Record<string, unknown>): DataType {
  const type = schema.type;
  if (type === 'string') {
    return 'string';
  }
  if (type === 'integer') {
    return 'integer';
  }
  if (type === 'number') {
    return 'number';
  }
  if (type === 'boolean') {
    return 'boolean';
  }
  if (type === 'object') {
    return 'object';
  }
  if (type === 'array') {
    return 'array';
  }
  if (type === 'null') {
    return 'null';
  }
  return 'unknown';
}

/**
 * 展开一张表单的具体路径记录：Schema 按声明顺序枚举，数组按真实行展开。
 *
 * - 实际空数组给出精确集合地址并标记集合；现值缺失或不是数组的集合只保留自身地址，不造行。
 * - 对象缺键时保留叶子字段的完整地址，类型取 Schema；没有数据时不知道容器形态，数组不留记录。
 * - 根路径只是遍历起点，不会成为字段地址；计入的字段数达到 limit 即停。
 * - 字段元数据并入同一份记录：带 materialized 的条目是叠加层，有数据时路径必须仍在按 Schema
 *   与当前数据枚举出的记录里；任何条目的行地址都必须对当前数组长度成立。过期条目不计数。
 * - 集合路径条目指向当前有行的数组时只是精确地址（filledCollection）：不计字段，字段数只算行叶子；
 *   数组为空时它仍是计 1 的集合字段。
 * - 没有数据时，物化的集合条目只说明结构可整体设置，不是授权路径，不进入记录。
 */
export function collectFormFields(
  component: Component,
  data: Record<string, unknown> | undefined,
  limit: number,
): FormFieldRecord[] {
  const records: FormFieldRecord[] = [];
  // 计入字段上限的记录数：filledCollection 只是精确地址，不计字段。
  let fieldCount = 0;
  const bind = typeof component.bind === 'string' ? component.bind : '';
  const rootValue = data === undefined || bind === '' ? data : resolvePointer(data, bind).value;
  // 记录一条具体路径；返回字段数是否已达到上限。
  const push = (record: FormFieldRecord): boolean => {
    if (record.path === '') {
      return false;
    }
    records.push(record);
    return ++fieldCount >= limit;
  };
  const walk = (schema: unknown, address: string, value: unknown): boolean => {
    if (!isPlainObject(schema)) {
      return false;
    }
    if (containerKindOf(schema) === 'array' || Array.isArray(value)) {
      const items = schema.items;
      if (!isPlainObject(items) || !isPlainObject(items.properties)) {
        return push({ path: address, kind: 'field', type: 'array' });
      }
      if (!Array.isArray(value)) {
        // 现值缺失、为 null 或不是数组：没有行可遍历，也不造行；没有数据时更不知道容器形态。
        const missing: FormFieldRecord = { path: address, kind: 'missingCollection', type: 'array', itemsSchema: items };
        return data !== undefined && push(missing);
      }
      if (value.length === 0) {
        return push({ path: address, kind: 'collection', type: 'array', itemsSchema: items });
      }
      for (let index = 0; index < value.length; index += 1) {
        if (walk(items, `${address}/${index}`, value[index])) {
          return true;
        }
      }
      return false;
    }
    const properties = schema.properties;
    if (!isPlainObject(properties)) {
      return push({ path: address, kind: 'field', type: schemaTypeOf(schema) });
    }
    for (const [key, sub] of Object.entries(properties)) {
      const childValue = isPlainObject(value) && hasOwn(value, key) ? value[key] : undefined;
      if (walk(sub, `${address}/${key}`, childValue)) {
        return true;
      }
    }
    return false;
  };
  walk(component.schema, bind, rootValue);

  // 只有元数据的字段也是真声明；与 Schema 同路径时并入同一条记录，只计一次。
  // 有数据时先按当前形态处理不在上面枚举结果里的条目；没有数据时无从核对，照旧保留。
  const byPath = new Map(records.map((record) => [record.path, record]));
  // 只有这个表单的 Schema 能说明断开的容器是不是数组。
  const declaredBy: Component[] = [component];
  for (const meta of Array.isArray(component.fieldMeta) ? component.fieldMeta : []) {
    if (fieldCount >= limit) {
      break;
    }
    if (!isPlainObject(meta) || typeof meta.path !== 'string') {
      continue;
    }
    let existing = byPath.get(meta.path);
    if (
      data === undefined &&
      meta.materialized === true &&
      existing === undefined &&
      containerKindOf(schemaNodeAtAddress(component, meta.path)) === 'array'
    ) {
      // 没有数据时，物化的集合条目只说明结构可整体设置，不是授权路径，不进入清单。
      continue;
    }
    if (data !== undefined && existing === undefined) {
      if (isStaleRowAddress(data, meta.path, declaredBy)) {
        continue;
      }
      const current = resolvePointer(data, meta.path);
      if (current.found && Array.isArray(current.value) && current.value.length > 0) {
        existing = { path: meta.path, kind: 'filledCollection', type: 'array', meta };
        records.push(existing);
        byPath.set(meta.path, existing);
        continue;
      }
      if (meta.materialized === true) {
        continue;
      }
    }
    if (existing) {
      existing.meta ??= meta;
      continue;
    }
    const record: FormFieldRecord = { path: meta.path, kind: 'field', type: 'unknown', meta };
    records.push(record);
    fieldCount += 1;
    byPath.set(meta.path, record);
  }
  return records;
}

/**
 * 表单 Schema 在绝对地址上声明的容器类型。多张表单的说法不一致时取保守的对象；确定不了为空。
 */
function declaredContainer(schemas: readonly Component[], path: string): 'array' | 'object' | undefined {
  let kind: 'array' | 'object' | undefined;
  for (const form of schemas) {
    const declared = containerKindOf(schemaNodeAtAddress(form, path));
    if (declared === 'object') {
      return 'object';
    }
    if (declared === 'array') {
      kind = 'array';
    }
  }
  return kind;
}

/**
 * 地址里的行号是否已对当前数据不成立。逐段走完整条路径：当前数据里有容器就按实际类型走，
 * 没有（缺失、null 或标量）就按 schemas 里表单 Schema 在该路径的声明走，声明也确定不了就保守
 * 认为地址仍成立。只有某一段是数组上的行号、且下标越界或数组为空（含容器缺失但声明为数组）
 * 时才算过期；对象的数字属性名不是行号，照常前进。
 */
function isStaleRowAddress(data: unknown, path: string, schemas: readonly Component[]): boolean {
  let current = data;
  let container = '';
  for (const segment of path.slice(1).split('/')) {
    if (Array.isArray(current)) {
      if (!isArrayIndex(segment)) {
        return false;
      }
      const row = Number(segment);
      if (row >= current.length) {
        return true;
      }
      current = current[row];
    } else if (isPlainObject(current)) {
      current = hasOwn(current, segment) ? current[segment] : undefined;
    } else {
      const declared = declaredContainer(schemas, container);
      if (declared === 'object') {
        current = undefined;
      } else {
        return declared === 'array' && isArrayIndex(segment);
      }
    }
    container = `${container}/${segment}`;
  }
  return false;
}

/** 视图里的字段声明：路径、展示名、写权限与声明类型。 */
export interface FieldDeclaration {
  path: string;
  label: string;
  group?: string;
  writable: Writable;
  type: DataType;
  origin: 'component' | 'form';
}

/** 视图的声明解析结果。 */
export interface ViewDeclarations {
  /** 可编辑字段：按具体路径合并后首次出现的顺序；写权限冲突的路径不在其中。 */
  fields: FieldDeclaration[];
  /** 组件 bind 的精确路径，含只读组件与表格。 */
  bindPaths: string[];
  /** 表格 bind 的精确集合路径。 */
  collectionPaths: string[];
  /** 每个表格集合已声明的列；相同 bind 的表格合并，与组件顺序无关。 */
  collectionColumns: Map<string, string[]>;
}

/** 变更路径的查询结果：精确声明，或通过行列门禁的表格派生单元格。 */
export type ChangePathLookup =
  | { declared: false }
  | { declared: true; kind: 'bind' | 'field' | 'cell'; field?: FieldDeclaration };

/** 按具体路径合并后的声明索引：所有权、类型与写权限只在这里收口。 */
export interface DeclarationIndex extends ViewDeclarations {
  /** 显式写权限互相冲突的具体路径，按首次出现排序。 */
  conflicts: string[];
  /** 精确声明：某个组件的 bind，或表单字段（含实际空集合）。 */
  exactDeclared(path: string): boolean;
  /** 变更路径查询：先过表格结构门禁，再判断精确声明或合法派生单元格；前缀不能让路径成为已声明。 */
  lookupChangePath(path: string): ChangePathLookup;
}

function componentInputType(type: ComponentType): DataType {
  if (type === 'NumberInput') {
    return 'number';
  }
  if (type === 'Choice' || type === 'TextInput' || type === 'DateInput') {
    return 'string';
  }
  return 'unknown';
}

/** 一条具体路径上合并中的证据。 */
interface PathEvidence {
  /** 去重后的显式写权限；为空表示没有任何显式声明。 */
  explicit: Writable[];
  /** 去重后的已知声明类型，不含 unknown。 */
  types: DataType[];
  declaration: FieldDeclaration;
}

/** 合并声明类型：integer 与 number 取 integer，其余互斥类型记为冲突并落回 unknown。 */
function mergeTypes(types: DataType[]): DataType {
  const [first] = types;
  if (types.length <= 1) {
    return first ?? 'unknown';
  }
  return types.includes('integer') && types.includes('number') && types.length === 2 ? 'integer' : 'unknown';
}

/** 同一具体路径的权限裁决结果。 */
export interface SettledWritable {
  /** 显式声明全相同时的唯一值；没有任何显式声明时为 user。 */
  writable: Writable;
  /** 去重后的显式声明多于一个。 */
  conflict: boolean;
}

/**
 * 合并同一具体路径的显式写权限：去重后多于一个即冲突，否则取唯一值，没有显式声明时回退为 user。
 * 声明索引与来源投影共用这一份裁决，展开时物化的最终权限与校验期采用的权限一致。
 */
export function settleWritable(explicit: readonly Writable[]): SettledWritable {
  const distinct = new Set(explicit);
  const [only] = distinct;
  return { writable: only ?? 'user', conflict: distinct.size > 1 };
}

/** 表单字段记录的显式写权限：自己的元数据优先，否则取表单的通用 writable。 */
export function formRecordWritable(
  component: Component,
  record: FormFieldRecord | undefined,
): Writable | undefined {
  return record?.meta?.writable ?? component.writable;
}

/**
 * 统一解析视图的声明索引：校验路径、保护路径、变更范围与写权限都取自这里。
 *
 * 简单输入与表单字段按具体路径合并证据：显式写权限全相同才采用，不同即冲突；
 * 没有显式声明的可编辑字段回退为 user；只读组件与表格的 bind 只是路径声明，不贡献权限。
 * formRecords 是限额预检已收集的逐表单记录，传入时不重复收集。
 */
export function resolveDeclarations(
  view: InlineView,
  data?: Record<string, unknown>,
  formRecords?: Map<string, FormFieldRecord[]>,
): DeclarationIndex {
  const evidence = new Map<string, PathEvidence>();
  const bindPaths: string[] = [];
  // 当前有行的集合路径：只是精确地址，不计字段，也不提供权限与标签。
  const filledCollections: string[] = [];
  const collectionPaths: string[] = [];
  const collectionColumns = new Map<string, string[]>();

  const declare = (
    path: string,
    writable: Writable | undefined,
    type: DataType,
    label: string,
    origin: FieldDeclaration['origin'],
    group: string | undefined,
  ): void => {
    let entry = evidence.get(path);
    if (entry === undefined) {
      const declaration: FieldDeclaration = { path, label, writable: 'user', type: 'unknown', origin };
      if (group !== undefined) {
        declaration.group = group;
      }
      entry = { explicit: [], types: [], declaration };
      evidence.set(path, entry);
    }
    if (writable !== undefined && !entry.explicit.includes(writable)) {
      entry.explicit.push(writable);
    }
    if (type !== 'unknown' && !entry.types.includes(type)) {
      entry.types.push(type);
    }
  };

  for (const component of view.components) {
    const bind = typeof component.bind === 'string' && isRestrictedPointer(component.bind)
      ? component.bind
      : undefined;
    if (bind !== undefined) {
      bindPaths.push(bind);
      if (component.type === 'Table') {
        if (!collectionPaths.includes(bind)) {
          collectionPaths.push(bind);
        }
        const columns = Array.isArray(component.columns)
          ? component.columns.filter((column): column is string => typeof column === 'string')
          : [];
        const merged = collectionColumns.get(bind);
        collectionColumns.set(
          bind,
          merged ? merged.concat(columns.filter((column) => !merged.includes(column))) : columns,
        );
      }
    }
    if (bind !== undefined && SIMPLE_INPUT_TYPES.includes(component.type)) {
      declare(
        bind,
        component.writable,
        componentInputType(component.type),
        component.label ?? bind,
        'component',
        undefined,
      );
      continue;
    }
    if (component.type !== 'Form') {
      continue;
    }
    const records = formRecords?.get(component.id) ?? collectFormFields(component, data, Number.MAX_SAFE_INTEGER);
    for (const record of records) {
      if (record.kind === 'filledCollection') {
        filledCollections.push(record.path);
        continue;
      }
      declare(
        record.path,
        formRecordWritable(component, record),
        record.type,
        record.meta?.label ?? record.path,
        'form',
        record.meta?.group,
      );
    }
  }

  const fields: FieldDeclaration[] = [];
  const conflicts: string[] = [];
  for (const entry of evidence.values()) {
    const settled = settleWritable(entry.explicit);
    if (settled.conflict) {
      conflicts.push(entry.declaration.path);
      continue;
    }
    entry.declaration.writable = settled.writable;
    entry.declaration.type = mergeTypes(entry.types);
    fields.push(entry.declaration);
  }

  // 表格结构门禁：底层值必须是稳定键字典，第一段是存在的对象行，第二段是实际声明的列。
  const tableGate = (collection: string, path: string): { ok: boolean; depth: number } => {
    const container = data === undefined ? undefined : resolvePointer(data, collection).value;
    if (!isPlainObject(container)) {
      return { ok: false, depth: 0 };
    }
    const segments = path.slice(collection.length + 1).split('/');
    const rowKey = segments[0];
    const row = rowKey === undefined || !hasOwn(container, rowKey) ? undefined : container[rowKey];
    const column = segments[1];
    if (!isPlainObject(row) || column === undefined || !(collectionColumns.get(collection) ?? []).includes(column)) {
      return { ok: false, depth: segments.length };
    }
    return { ok: true, depth: segments.length };
  };

  const fieldByPath = new Map(fields.map((field) => [field.path, field]));
  const exact = new Set<string>([...bindPaths, ...filledCollections, ...fields.map((field) => field.path)]);
  const lookupChangePath = (path: string): ChangePathLookup => {
    const field = fieldByPath.get(path);
    const exactHit = exact.has(path);
    let cell = false;
    for (const collection of collectionPaths) {
      if (!path.startsWith(`${collection}/`)) {
        continue;
      }
      // 每个真实外层表格的门禁都要通过；列后的多余段只能由完整地址的精确声明接管。
      const gate = tableGate(collection, path);
      if (!gate.ok || (gate.depth !== 2 && !exactHit)) {
        return { declared: false };
      }
      cell = gate.depth === 2;
    }
    if (field !== undefined) {
      return { declared: true, kind: 'field', field };
    }
    if (exactHit) {
      return { declared: true, kind: 'bind' };
    }
    return cell ? { declared: true, kind: 'cell' } : { declared: false };
  };

  return {
    fields,
    bindPaths,
    collectionPaths,
    collectionColumns,
    conflicts,
    exactDeclared: (path: string) => exact.has(path),
    lookupChangePath,
  };
}

/** 校验写权限取值。 */
function validateWritableScope(value: unknown, path: string): IUIError | null {
  if (!WRITE_SCOPES.includes(value as Writable)) {
    return fail('INVALID_FIELD', `写权限取值不合法：${String(value)}`, { path });
  }
  return null;
}

/** 校验组件上的写权限、字段元数据与内嵌规则；模板、快照与内联入口共用。 */
export function validateComponentRules(component: Component, path: string): IUIError | null {
  if (component.showIn !== undefined) {
    const showIn = component.showIn;
    if (!Array.isArray(showIn) || showIn.length === 0) {
      return fail('INVALID_FIELD', 'showIn 必须是非空数组', { path: `${path}/showIn` });
    }
    if (showIn.some((mode) => mode !== 'inline' && mode !== 'fullscreen')) {
      return fail('INVALID_FIELD', 'showIn 只允许 inline 与 fullscreen', { path: `${path}/showIn` });
    }
  }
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
      if (prefix !== '' && field.path !== prefix && !field.path.startsWith(`${prefix}/`)) {
        return fail('INVALID_FIELD', `字段路径越出表单的绑定子树：${field.path}`, {
          path: `${fieldPath}/path`,
        });
      }
      if (!isNonEmptyString(field.label)) {
        return fail('INVALID_FIELD', '字段标签必须是非空字符串', { path: `${fieldPath}/label` });
      }
      if (field.materialized !== undefined && typeof field.materialized !== 'boolean') {
        return fail('INVALID_FIELD', '字段元数据的 materialized 必须是布尔值', {
          path: `${fieldPath}/materialized`,
        });
      }
      const scopeError = validateWritableScope(field.writable, `${fieldPath}/writable`);
      if (scopeError) {
        return scopeError;
      }
    }
  }
  if (component.type === 'Form') {
    if (component.schema !== undefined) {
      const schemaError = validateSchemaSubset(component.schema, `${path}/schema`);
      if (schemaError) {
        return schemaError;
      }
    }
    if (component.uiSchema !== undefined) {
      const uiSchemaError = validateUiSchemaSubset(component.uiSchema, `${path}/uiSchema`);
      if (uiSchemaError) {
        return uiSchemaError;
      }
    }
  }
  return null;
}

/**
 * 动作清单按谁的申请校验：模型内联只能申请 local、agent；业务动作 tool 只来自获准模板展开的宿主视图。
 * 快照没有标明 template 来源时同样按 model 校验，旧的带 tool 快照没有豁免。
 */
type ActionOrigin = 'model' | 'host';

interface ViewValidation {
  view: InlineView;
  dropped: string[];
  declarations: DeclarationIndex;
  /** 归一化为输出新增了内容（重建的物化条目或被裁剪组件的记录）；只删除或原样保留时为 false。 */
  augmented: boolean;
}

/** 原始组件的字段扫描结果：全卡记录数与逐表单记录。 */
interface RawFieldScan {
  count: number;
  records: Map<string, FormFieldRecord[]>;
}

/**
 * 按原始组件收集每张表单的具体路径记录：表单内同路径只计一次，全卡求和，达到上限加一即停。
 * 只读候选形状：畸形记录在这里既不计数也不当作授权，由后续结构校验拒绝。
 */
function collectRawFormFields(components: unknown, data: Record<string, unknown>, limit: number): RawFieldScan {
  const scan: RawFieldScan = { count: 0, records: new Map() };
  if (!Array.isArray(components)) {
    return scan;
  }
  for (const component of components) {
    if (!isPlainObject(component) || component.type !== 'Form') {
      continue;
    }
    const records = collectFormFields(component as Component, data, limit - scan.count + 1);
    scan.records.set(typeof component.id === 'string' ? component.id : '', records);
    scan.count += records.reduce((count, record) => count + (record.kind === 'filledCollection' ? 0 : 1), 0);
    if (scan.count > limit) {
      break;
    }
  }
  return scan;
}

/**
 * 原始数量预检：节点、动作、字段与页行在裁剪与深遍历之前按最严格限额拒绝。
 * 成功时带回逐表单的具体路径记录，供已校验组件建立声明索引时复用。
 */
function preCheckRawLimits(
  view: unknown,
  actions: unknown,
  data: Record<string, unknown>,
  limits: Limits,
  viewPath: string,
  actionsPath: string,
): { error: IUIError | null; formRecords: Map<string, FormFieldRecord[]> } {
  const rejected = (error: IUIError): { error: IUIError; formRecords: Map<string, FormFieldRecord[]> } => ({
    error,
    formRecords: new Map(),
  });
  const viewObject = isPlainObject(view) ? view : undefined;
  const components = viewObject?.components;
  if (Array.isArray(components) && components.length > limits.nodes) {
    return rejected(
      fail('LIMIT_EXCEEDED', `组件数量超过上限 ${limits.nodes}`, {
        path: `${viewPath}/components`,
        data: { limit: 'nodes' },
      }),
    );
  }
  const viewActions = viewObject?.actions;
  if (Array.isArray(viewActions) && viewActions.length > limits.actions) {
    return rejected(
      fail('LIMIT_EXCEEDED', `动作数超过上限 ${limits.actions}`, {
        path: `${viewPath}/actions`,
        data: { limit: 'actions' },
      }),
    );
  }
  if (Array.isArray(actions) && actions.length > limits.actions) {
    return rejected(
      fail('LIMIT_EXCEEDED', `动作数超过上限 ${limits.actions}`, {
        path: actionsPath,
        data: { limit: 'actions' },
      }),
    );
  }
  const scan = collectRawFormFields(components, data, limits.fields);
  if (scan.count > limits.fields) {
    return rejected(
      fail('LIMIT_EXCEEDED', `表单字段数超过上限 ${limits.fields}`, {
        path: `${viewPath}/components`,
        data: { limit: 'fields' },
      }),
    );
  }
  if (Array.isArray(components)) {
    for (const component of components) {
      if (!isPlainObject(component) || component.type !== 'Table') {
        continue;
      }
      const id = typeof component.id === 'string' ? component.id : '';
      if (typeof component.pageSize === 'number' && component.pageSize > limits.rowsPerPage) {
        return rejected(
          fail('LIMIT_EXCEEDED', `表格每页行数超过上限 ${limits.rowsPerPage}`, {
            path: `${viewPath}/components/${id}/pageSize`,
            data: { limit: 'rowsPerPage' },
          }),
        );
      }
      if (Array.isArray(component.rows) && component.rows.length > limits.rowsPerPage) {
        return rejected(
          fail('LIMIT_EXCEEDED', `表格每页行数超过上限 ${limits.rowsPerPage}`, {
            path: `${viewPath}/components/${id}/rows`,
            data: { limit: 'rowsPerPage' },
          }),
        );
      }
      const bind = typeof component.bind === 'string' ? component.bind : '';
      if (bind === '') {
        continue;
      }
      const rows = resolvePointer(data, bind).value;
      if (Array.isArray(rows) && rows.length > limits.rowsPerPage) {
        return rejected(
          fail('LIMIT_EXCEEDED', `表格每页行数超过上限 ${limits.rowsPerPage}`, {
            path: `${viewPath}/components/${id}/rows`,
            data: { limit: 'rowsPerPage' },
          }),
        );
      }
    }
  }
  return { error: null, formRecords: scan.records };
}

/**
 * 校验内联视图：组件树、绑定与动作，最后建立声明索引。
 * 数量预检由入口在裁剪与深遍历之前完成，这里只复用它带回的逐表单记录。
 */
function validateInlineView(
  raw: unknown,
  data: Record<string, unknown>,
  caps: Capabilities,
  limits: Limits,
  path: string,
  formRecords: Map<string, FormFieldRecord[]>,
  origin: ActionOrigin,
  presentRawData?: { value: unknown },
): { ok: true; value: ViewValidation } | { ok: false; error: IUIError } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: fail('INVALID_FIELD', '视图必须是普通对象', { path }) };
  }
  const root = raw.root;
  const declaredComponents = raw.components;
  const declaredActions = raw.actions;

  const modes = validateModes(raw.modes, caps, `${path}/modes`);
  if (modes.error) {
    return { ok: false, error: modes.error };
  }
  if (!isNonEmptyString(root)) {
    return { ok: false, error: fail('INVALID_FIELD', '视图根节点必须是非空字符串', { path: `${path}/root` }) };
  }
  const rootComponent = Array.isArray(declaredComponents)
    ? declaredComponents.find((component) => isPlainObject(component) && component.id === root)
    : undefined;
  if (rootComponent && !caps.components.includes(rootComponent.type as ComponentType)) {
    return {
      ok: false,
      error: fail('INVALID_FIELD', `宿主不支持的根组件类型：${String(rootComponent.type)}`, {
        path: `${path}/components/${root}/type`,
      }),
    };
  }
  const tree = validateComponentTree(declaredComponents, root, `${path}/components`, limits);
  if (!tree.ok) {
    return { ok: false, error: tree.error };
  }
  const typed = applyComponentTypes(tree.value.components, caps, root, `${path}/components`);
  if (!typed.ok) {
    return { ok: false, error: typed.error };
  }
  for (const component of typed.value.components) {
    const permissionError = validateComponentRules(component, `${path}/components/${component.id}`);
    if (permissionError) {
      return { ok: false, error: permissionError };
    }
  }
  const actionResult = validateActionList(declaredActions, caps, `${path}/actions`, origin);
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
  for (const action of actionResult.value) {
    if (referenced.has(action.id)) {
      continue;
    }
    return {
      ok: false,
      error: fail('INVALID_FIELD', `动作没有被任何组件引用：${action.id}`, {
        path: `${path}/actions`,
      }),
    };
  }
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
    actions: actionResult.value,
  };
  // 权限冲突只能来自未经签发的内联或宿主视图：同一路径只能有一个写权限。
  const declarations = resolveDeclarations(view, data, formRecords);
  const conflict = declarations.conflicts[0];
  if (conflict !== undefined) {
    return {
      ok: false,
      error: fail('INVALID_FIELD', `同一路径的写权限声明冲突：${conflict}`, { path: conflict }),
    };
  }
  if (presentRawData !== undefined) {
    const formTypeError = validatePresentFormTypes(view, presentRawData.value);
    if (formTypeError) {
      return { ok: false, error: formTypeError };
    }
  }
  // 取值格式是协议的值约束：按绑定路径核对当前数据，错误指向实际叶子。
  const formatError = validateFormFormats(view.components, data);
  if (formatError) {
    return { ok: false, error: formatError };
  }
  const normalized = normalizeFieldMeta(view, formRecords, declarations);
  return {
    ok: true,
    value: {
      view: normalized.view,
      dropped: typed.value.dropped,
      declarations,
      augmented: normalized.materialized || typed.value.dropped.length > 0,
    },
  };
}

/**
 * 校验后的视图按当前数据归一字段元数据。来源显式声明的条目原样保留；过期地址的条目移除；
 * 已有的物化条目按当前最终权限重建；没有来源条目的行叶子记录（没有数据时看不到）补上带
 * 最终权限的物化条目，单参数清单才列得出当前行。只改写副本，调用方传入的视图原样不动。
 * materialized 表示本次重建过物化条目：移除条目只会让输出更短，只有重建才可能让输出超过入参。
 */
function normalizeFieldMeta(
  view: InlineView,
  formRecords: Map<string, FormFieldRecord[]>,
  declarations: DeclarationIndex,
): { view: InlineView; materialized: boolean } {
  const writableAt = new Map(declarations.fields.map((field) => [field.path, field.writable]));
  const components: Component[] = [];
  let materialized = false;
  for (const component of view.components) {
    const records = formRecords.get(component.id);
    if (records === undefined) {
      components.push(component);
      continue;
    }
    // 记录为空也要走归一化：表单的字段全部过期时，输出视图不能带着旧的元数据。
    const current = component.fieldMeta ?? [];
    const entries = new Map(current.map((meta) => [meta.path, meta]));
    const visible = new Set(
      collectFormFields(component, undefined, Number.MAX_SAFE_INTEGER).map((record) => record.path),
    );
    const next: FieldMeta[] = [];
    for (const record of records) {
      const entry = entries.get(record.path);
      const writable = writableAt.get(record.path);
      if (entry !== undefined && entry.materialized !== true) {
        next.push(entry);
      } else if (writable === undefined) {
        // 不是字段的记录（有行的集合路径）只是精确地址：保留原条目，不提供权限。
        if (entry !== undefined) {
          next.push(entry);
        }
      } else if (entry !== undefined || (record.kind === 'field' && !visible.has(record.path))) {
        // 物化条目按当前最终权限重建；没有数据时仍可见的记录由 Schema 自己声明，不必物化；
        // 空集合与缺值集合由枚举自己声明，只保留已有的条目。
        if (entry !== undefined && entry.writable === writable) {
          next.push(entry);
        } else {
          materialized = true;
          next.push({ path: record.path, label: record.path, writable, materialized: true });
        }
      }
    }
    components.push(
      next.length === current.length && next.every((meta, index) => meta === current[index])
        ? component
        : { ...component, fieldMeta: next },
    );
  }
  return {
    view: components.every((component, index) => component === view.components[index])
      ? view
      : { ...view, components },
    materialized,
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
  origin: ActionOrigin,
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
    if (kind === 'tool' && origin === 'model') {
      return {
        ok: false,
        error: fail('ACTION_UNAVAILABLE', `模型内联不能申请业务动作：${id}`, { path: `${actionPath}/id` }),
      };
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
    for (const key of ['read', 'write'] as const) {
      const paths = action[key];
      if (paths === undefined) {
        continue;
      }
      if (!Array.isArray(paths)) {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `有效动作的 ${key} 必须是数组`, { path: `${actionPath}/${key}` }),
        };
      }
      for (const pointer of paths) {
        if (!isRestrictedPointer(pointer)) {
          return {
            ok: false,
            error: fail('INVALID_FIELD', `有效动作的 ${key} 含非法路径：${String(pointer)}`, {
              path: `${actionPath}/${key}`,
            }),
          };
        }
      }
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

/** 根分派互斥：输入不得携带另一类实例专用的顶层字段，错误指向清单里第一个出现的字段。 */
function rejectForeignFields(raw: Record<string, unknown>, fields: readonly string[], owner: string): IUIError | null {
  for (const field of fields) {
    if (raw[field] !== undefined) {
      return fail('INVALID_FIELD', `${owner}不得携带另一类实例的专用字段：${field}`, { path: `/${field}` });
    }
  }
  return null;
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
  let expandedBytes = 0;
  try {
    expandedBytes = byteLength(canonicalize(raw));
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
  // 原始数量预检先于版本判定：超限时一律返回 LIMIT_EXCEEDED。
  const rawData = isPlainObject(raw.data) ? raw.data : {};
  const precheck = preCheckRawLimits(raw.view, raw.actions, rawData, effective, '/view', '/actions');
  if (precheck.error) {
    return { ok: false, error: precheck.error };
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
  // 根分派互斥排在各项限额与版本识别之后：超限仍一律返回 LIMIT_EXCEEDED，识别不了的版本保留安全摘要。
  const foreignField = rejectForeignFields(raw, INTENT_ONLY_FIELDS, '快照');
  if (foreignField) {
    return { ok: false, error: foreignField };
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
  // 业务动作只能来自获准模板：快照声明了 tool 动作时，必须以 origin.actionSource = template 标明来源。
  // 标记缺失或为 model 都按模型内联校验，由动作清单校验拒绝；取值非法是指向标记本身的字段错误。
  const actionSource = isPlainObject(raw.origin) ? raw.origin.actionSource : undefined;
  if (actionSource !== undefined && actionSource !== 'model' && actionSource !== 'template') {
    return {
      ok: false,
      error: fail('INVALID_FIELD', 'actionSource 必须是 model 或 template', { path: '/origin/actionSource' }),
    };
  }
  const viewResult = validateInlineView(
    view,
    data,
    caps,
    effective,
    '/view',
    precheck.formRecords,
    actionSource === 'template' ? 'host' : 'model',
  );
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
  for (let index = 0; index < descriptors.value.length; index += 1) {
    const descriptor = descriptors.value[index];
    if (!descriptor) {
      continue;
    }
    const request = viewResult.value.view.actions.find((action) => action.id === descriptor.id);
    if (!request) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `有效动作没有对应的视图动作：${descriptor.id}`, {
          path: `/actions/${index}/id`,
        }),
      };
    }
    if (request.kind !== descriptor.kind) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `有效动作的类别与视图动作不一致：${descriptor.id}`, {
          path: `/actions/${index}/kind`,
        }),
      };
    }
    for (const key of ['read', 'write'] as const) {
      const declared = request[key];
      const effectivePaths = descriptor[key] ?? [];
      if (declared === undefined) {
        if (effectivePaths.length > 0) {
          return {
            ok: false,
            error: fail('INVALID_FIELD', `有效动作的 ${key} 超出视图动作声明：${descriptor.id}`, {
              path: `/actions/${index}/${key}`,
            }),
          };
        }
        continue;
      }
      for (const pointer of effectivePaths) {
        if (!declared.includes(pointer)) {
          return {
            ok: false,
            error: fail('INVALID_FIELD', `有效动作的 ${key} 超出视图动作声明：${descriptor.id}`, {
              path: `/actions/${index}/${key}`,
            }),
          };
        }
      }
    }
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
    const { exactDeclared } = viewResult.value.declarations;
    // 保护路径不属于某一张表单：任何表单的 Schema 把断开的容器声明为数组，才按行号判定过期。
    const forms = viewResult.value.view.components.filter((component) => component.type === 'Form');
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
      // 指向已不存在行地址的保护条目自然过期：丢弃而不是拒绝，它已经保护不了任何东西。
      if (isStaleRowAddress(snapshot.data, pointer, forms)) {
        continue;
      }
      if (!exactDeclared(pointer)) {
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
    const origin: NonNullable<SurfaceSnapshot['origin']> = {};
    if (actionSource !== undefined) {
      origin.actionSource = actionSource;
    }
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
  // 入口只量了入参：归一化补上物化条目或 dropped 会让公开值比入参长。有增量时按同一预算复验最终输出，
  // 保证保存的结果在原限额下能重读；只删除的归一化不会超出已经通过的入参字节，不必再序列化一次。
  if (viewResult.value.augmented && byteLength(canonicalize(snapshot)) > effective.expandedBytes) {
    return {
      ok: false,
      error: fail('LIMIT_EXCEEDED', `归一化后的快照超过 ${effective.expandedBytes} 字节`, {
        data: { limit: 'expandedBytes' },
      }),
    };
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
  const foreignField = rejectForeignFields(raw, SNAPSHOT_ONLY_FIELDS, '意图');
  if (foreignField) {
    return { ok: false, error: foreignField };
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
  // 数量预检与快照入口处在同一相对位置：先于标题、来源引用与数据结构。
  const precheckData = isPlainObject(raw.data) ? raw.data : {};
  const precheck = preCheckRawLimits(raw.view, undefined, precheckData, effective, '/view', '/view/actions');
  if (precheck.error) {
    return { ok: false, error: precheck.error };
  }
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
    for (const key of Object.keys(view)) {
      if (key !== 'modes' && key !== 'template') {
        return {
          ok: false,
          error: fail('INVALID_FIELD', `模板视图只允许 modes 与 template：${key}`, { path: `/view/${key}` }),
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
  const viewResult = validateInlineView(view, data, caps, effective, '/view', precheck.formRecords, 'model', {
    value: rawData,
  });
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

function valueMatchesType(expected: DataType, value: unknown): boolean {
  if (expected === 'string') {
    return typeof value === 'string';
  }
  if (expected === 'number') {
    return typeof value === 'number' && Number.isFinite(value);
  }
  if (expected === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  if (expected === 'boolean') {
    return typeof value === 'boolean';
  }
  if (expected === 'object') {
    return isPlainObject(value);
  }
  if (expected === 'array') {
    return Array.isArray(value);
  }
  return false;
}

/**
 * 校验整批变更：路径必须已声明、类型必须相符、三种格式的取值必须合法；按变更顺序报首错，整批原子。
 */
export function validateChanges(
  raw: unknown,
  snapshot: SurfaceSnapshot,
  limits?: Partial<Limits>,
): Result<Change[]> {
  void limits;
  const shapes = validateChangeShapes(raw);
  if (!shapes.ok) {
    return { ok: false, error: shapes.error };
  }
  const view = snapshot.view;
  if (view.template !== undefined) {
    return { ok: false, error: fail('INVALID_FIELD', '模板视图不支持直接变更', { path: '/view' }) };
  }
  // 索引只做结构与类型校验：writable 不参与这里，表格结构合法也不等于任何一方的授权。
  const { lookupChangePath } = resolveDeclarations(view, snapshot.data);
  for (const change of shapes.value) {
    if (change.op === 'resetAll') {
      continue;
    }
    const pointer = change.path;
    const lookup = lookupChangePath(pointer);
    if (!lookup.declared) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `变更路径未在视图中声明：${pointer}`, { path: pointer }),
      };
    }
    if (change.op !== 'set' || change.value === null) {
      continue;
    }
    // 非空现值的类型优先；现值为 null 或缺失时用合并后的声明类型，unknown 不接受非空值。
    const existing = resolvePointer(snapshot.data, pointer);
    const expected =
      existing.found && existing.value !== null ? dataTypeOf(existing.value) : lookup.field?.type ?? 'unknown';
    if (!valueMatchesType(expected, change.value)) {
      return {
        ok: false,
        error: fail('INVALID_FIELD', `变更值类型不符：${pointer}`, { path: pointer }),
      };
    }
    const formatError = formatErrorOfSet(view.components, pointer, change.value);
    if (formatError) {
      return { ok: false, error: formatError };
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
  const bytes = byteLength(text);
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
  const declarations = resolveDeclarations(view);
  const result: string[] = [];
  for (const field of declarations.fields) {
    if (!scopes.includes(field.writable)) {
      continue;
    }
    if (!result.includes(field.path)) {
      result.push(field.path);
    }
  }
  return result;
}
