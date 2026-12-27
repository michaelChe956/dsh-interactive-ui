/**
 * 动作绑定、提供方端口与登记表。
 *
 * 只做可证明的本地判定：绑定形状、描述符一致性、本地动作白名单与输入键白名单。readPaths 是登记的
 * 读白名单，字段级读授权、最终授权与保护裁决由宿主收窄；本模块不发请求、不落库、没有模块级可变状态。
 */
import type { ActionDescriptor, IUIErrorCode, IUIError, Result, Scope, SurfaceSnapshot } from '@iui/protocol';

import { deepClone, isPlainObject } from './catalog.js';

export type SideEffect = 'none' | 'read' | 'write';

export interface ActionBinding {
  actionId: string;
  kind: 'local' | 'agent' | 'tool';
  /** 提供方标识；local / agent 可为空串。 */
  providerId: string;
  /** 提供方内的固定操作名；local / agent 可为空串。 */
  operation: string;
  /** 读字段白名单（受限 JSON Pointer）。 */
  readPaths: string[];
  /** 投给模型或写入参数时必须省略的路径。 */
  redactPaths?: string[];
  /** 可选：{ type: 'object', properties: { ... } }，只用顶层键名做输入键白名单。 */
  inputSchema?: unknown;
  sideEffect: SideEffect;
  /** 终结型：成功后卡片进入只读终态。 */
  terminal: boolean;
  prepare: 'required' | 'none';
  /** 预检时效；缺省用宿主给的值。 */
  validationTtlMs?: number;
  /** 下游支持按操作号幂等。 */
  idempotent: boolean;
  /** 下游支持按请求号对账。 */
  reconcilable: boolean;
  bindingVersion: string;
}

export interface ProviderContext {
  scope: Scope;
  surfaceId: string;
  operationId: string;
  revision: number;
  /** 冻结后的规范化参数。 */
  params: Readonly<Record<string, unknown>>;
  /** 幂等键，默认等于 operationId。 */
  downstreamRequestId: string;
}

export interface ProviderResult {
  status: 'succeeded' | 'failed' | 'unknown';
  /** 脱敏回执。 */
  receipt?: Record<string, unknown>;
  /**
   * 逐项结果。给了就以逐项汇总为权威状态：任一未知为未知，成功与失败混合为部分，显式空列表为失败。
   * 没给时顶层 status 才是权威；没有逐项证据时顶层 status 不得自报部分。
   */
  items?: Array<{
    id: string;
    sourceVersion?: string;
    status: 'succeeded' | 'failed' | 'unknown';
    receipt?: Record<string, unknown>;
  }>;
}

export interface ProviderPort {
  execute(ctx: ProviderContext): Promise<ProviderResult>;
  reconcile?(ctx: ProviderContext): Promise<ProviderResult>;
}

export interface ProviderRegistry {
  register(binding: ActionBinding, provider?: ProviderPort): void;
  get(actionId: string): ActionBinding | undefined;
  list(): readonly ActionBinding[];
  authorize(
    scope: Scope,
    snapshot: SurfaceSnapshot,
    actionId: string,
    input: unknown,
  ): Result<{ binding: ActionBinding; descriptor: ActionDescriptor }>;
}

interface Registration {
  binding: ActionBinding;
  provider: ProviderPort | undefined;
}

const FORBIDDEN_KEYS: ReadonlySet<unknown> = new Set(['__proto__', 'constructor', 'prototype']);
const ACTION_KINDS: ReadonlySet<unknown> = new Set(['local', 'agent', 'tool']);
const SIDE_EFFECTS: ReadonlySet<unknown> = new Set(['none', 'read', 'write']);
const PREPARE_MODES: ReadonlySet<unknown> = new Set(['required', 'none']);

/**
 * 模型可以申请的本地动作。放在不依赖其他业务模块的底层模块里，登记表、意图构造器与操作门禁
 * 共用同一份名单；它是冻结的数组，运行时改不了（Set 即使冻结也仍能增删）。
 */
export const LOCAL_ACTION_WHITELIST: readonly string[] = Object.freeze([
  'expand',
  'collapse',
  'sort',
  'locate',
  'page',
  'reset',
]);

export interface ErrorDetails {
  path?: string;
  detail?: string;
  data?: Record<string, unknown>;
}

/** 组装只带安全信息的逻辑错误；未给出的字段不出现。 */
export function logicalError(code: IUIErrorCode, message: string, details: ErrorDetails = {}): IUIError {
  const result: IUIError = { code, message };
  if (details.path !== undefined) {
    result.path = details.path;
  }
  if (details.detail !== undefined) {
    result.detail = details.detail;
  }
  if (details.data !== undefined) {
    result.data = details.data;
  }
  return result;
}

/** 深冻结：结果里的任何一层都不能再被改写。 */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** 合法的 Unicode 文本：不含孤立的 UTF-16 代理项。规范化会拒绝孤立代理项，JSON 与严格解析器却都能读出它。 */
function isWellFormedText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed();
}

/** 诊断路径里的一个段：按 JSON Pointer 转义（~ → ~0，/ → ~1），解析回去能命中实际的键。 */
export function escapeSegment(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * 诊断文案里安全地引用一个可能是任意类型的标识：字符串取它的合法 Unicode 形式，
 * 其他类型给出固定说明，不让错误组装本身抛异常而盖住原有的逻辑错误。
 */
export function describeToken(value: unknown, label = '标识'): string {
  return typeof value === 'string' ? value.toWellFormed() : `<${label}不是字符串>`;
}

/** 键里孤立代理项的码元，按 U+XXXX 列出；合法的一对不算。 */
function loneSurrogateUnits(text: string): string[] {
  const units: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const next = text.charCodeAt(index + 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      units.push(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      units.push(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
    }
  }
  return units;
}

/** 键名含孤立代理项：键本身不能进路径，路径指向所在对象，detail 写明第几个键与出问题的码元。 */
function loneKeyProblem(path: string, index: number, key: string): IUIError {
  return logicalError('INVALID_FIELD', '对象键名含孤立代理项', {
    path,
    detail: `第 ${index + 1} 个自有键含孤立代理项（${loneSurrogateUnits(key).join('、')}）`,
  });
}

/** 受限 JSON Pointer（与协议同口径，另要求是合法 Unicode）：以 / 开头，每段非空、不含 ~ 与 /、不是原型链字段。 */
export function isRestrictedPointer(value: unknown): value is string {
  return (
    isWellFormedText(value) &&
    value.startsWith('/') &&
    value
      .slice(1)
      .split('/')
      .every(
        (segment) =>
          segment.length > 0 && !segment.includes('~') && !segment.includes('/') && !FORBIDDEN_KEYS.has(segment),
      )
  );
}

/** 范围完整的判据：租户、主体与会话都是非空字符串。 */
export function scopeComplete(scope: Scope): boolean {
  return isNonEmptyString(scope.tenantId) && isNonEmptyString(scope.actorId) && isNonEmptyString(scope.sessionId);
}

/** 输入键白名单：只用 inputSchema 的顶层键名；没有 schema 或形状不对时为空。 */
function inputWhitelist(binding: ActionBinding): ReadonlySet<string> {
  const schema = binding.inputSchema;
  if (!isPlainObject(schema) || schema.type !== 'object' || !isPlainObject(schema.properties)) {
    return new Set();
  }
  return new Set(Object.keys(schema.properties));
}

/** 输入不合规时给出 INVALID_FIELD：必须是普通对象，键都在白名单内且不是禁段。 */
export function inputError(binding: ActionBinding, input: unknown): IUIError | null {
  if (!isPlainObject(input)) {
    return logicalError('INVALID_FIELD', '动作输入必须是普通对象', { path: '/input' });
  }
  const whitelist = inputWhitelist(binding);
  for (const [index, key] of Object.keys(input).entries()) {
    if (FORBIDDEN_KEYS.has(key)) {
      return logicalError('INVALID_FIELD', `动作输入含禁止的键：${key}`, { path: `/input/${key}` });
    }
    if (!key.isWellFormed()) {
      return loneKeyProblem('/input', index, key);
    }
    if (!whitelist.has(key)) {
      return logicalError('INVALID_FIELD', `动作输入含白名单外的键：${key.toWellFormed()}`, {
        path: `/input/${escapeSegment(key)}`,
      });
    }
  }
  return null;
}

function unavailable(message: string, path: string): IUIError {
  return logicalError('ACTION_UNAVAILABLE', message, { path });
}

/**
 * 卡片不在 open 状态时的统一口径，准备与执行共用：
 * 已关闭或到期 → SURFACE_EXPIRED；提交中、待核对或已终结 → ACTION_UNAVAILABLE。detail 写当前状态。
 */
export function statusProblem(snapshot: SurfaceSnapshot): IUIError | null {
  if (snapshot.status === 'open') {
    return null;
  }
  const detail = `当前状态 ${describeToken(snapshot.status, '状态')}`;
  return snapshot.status === 'closed' || snapshot.status === 'expired'
    ? logicalError('SURFACE_EXPIRED', '卡片已关闭或到期', { detail })
    : logicalError('ACTION_UNAVAILABLE', '卡片当前不受理操作', { detail });
}

/**
 * 当前快照里该动作的描述符必须存在、可执行，并与绑定同类、同终结标记；
 * 绑定要求确认时描述符也必须要求（可以更严，不能更松）；本地动作必须在白名单内。
 * `claimed` 是调用方手里的描述符，必须属于同一动作。
 */
export function descriptorProblem(
  binding: ActionBinding,
  snapshot: SurfaceSnapshot,
  claimed?: ActionDescriptor,
): IUIError | null {
  const actionId = describeToken(binding.actionId, '动作 ID');
  const index = snapshot.actions.findIndex((action) => action.id === binding.actionId);
  const descriptor = snapshot.actions[index];
  if (index < 0 || descriptor === undefined || (claimed !== undefined && claimed.id !== binding.actionId)) {
    return unavailable(`卡片未声明该动作：${actionId}`, '/actionId');
  }
  const path = `/actions/${index}/id`;
  if (!descriptor.executable) {
    return unavailable(`动作当前不可执行：${actionId}`, path);
  }
  if (descriptor.kind === 'local' && !LOCAL_ACTION_WHITELIST.includes(descriptor.id)) {
    return unavailable(`本地动作不在白名单内：${describeToken(descriptor.id, '动作 ID')}`, path);
  }
  if (descriptor.kind !== binding.kind) {
    return unavailable('动作类别与绑定不一致', path);
  }
  if (descriptor.terminal !== binding.terminal) {
    return unavailable('动作终结标记与绑定不一致', path);
  }
  if (binding.prepare === 'required' && descriptor.prepare !== 'required') {
    return unavailable('绑定要求确认准备，卡片描述符未要求', path);
  }
  return null;
}

/**
 * 生效的确认要求：绑定与卡片当前描述符取较严的一侧。
 * 宿主给免确认动作启用预览确认后，准备与执行都必须真的要求确认。
 */
export function effectivePrepare(binding: ActionBinding, snapshot: SurfaceSnapshot): 'required' | 'none' {
  const descriptor = snapshot.actions.find((action) => action.id === binding.actionId);
  return binding.prepare === 'required' || descriptor?.prepare === 'required' ? 'required' : 'none';
}

function notJson(path: string, reason: string): IUIError {
  return logicalError('INVALID_FIELD', `${reason}：${path}`, { path });
}

/**
 * JSON 边界的单项校验（不复制所在的整份结构）：值必须可规范化，否则给出带路径的 INVALID_FIELD。
 * 供只需核对少数几个标量的调用方使用，避免为校验而创建并丢弃整份副本。
 */
export function scalarBoundaryProblem(value: unknown, path: string): IUIError | null {
  const checked = copyJsonValue(value, path);
  return checked.ok ? null : checked.error;
}

/** 进入下一层时要继续脱敏的相对路径：去掉已经匹配的第一段，只留下多于一段的。 */
function descend(redactions: readonly (readonly string[])[], key: string): string[][] {
  return redactions
    .filter((segments) => segments.length > 1 && segments[0] === key)
    .map((segments) => segments.slice(1));
}

/**
 * 普通对象的 JSON 副本。自有键名出现 __proto__、constructor、prototype 时拒绝（与协议的数据值同一口径，
 * 递归生效）；键名含孤立代理项也拒绝，路径指向所在对象并在 detail 里写明第几个键。
 * 命中脱敏路径的成员直接略过：不校验、不复制。其余自有属性逐键定义、原样保留，不改变任何值的结构。
 */
export function copyJsonObject(
  record: Record<string, unknown>,
  path: string,
  ancestors: Set<object>,
  redactions: readonly (readonly string[])[] = [],
): Result<Record<string, unknown>> {
  const copy: Record<string, unknown> = {};
  for (const [index, key] of Object.keys(record).entries()) {
    if (FORBIDDEN_KEYS.has(key)) {
      return {
        ok: false,
        error: logicalError('INVALID_FIELD', `对象含原型链字段名：${key}`, { path: `${path}/${escapeSegment(key)}` }),
      };
    }
    if (!key.isWellFormed()) {
      return { ok: false, error: loneKeyProblem(path, index, key) };
    }
    if (redactions.some((segments) => segments.length === 1 && segments[0] === key)) {
      continue;
    }
    const member = copyJsonValue(record[key], `${path}/${escapeSegment(key)}`, ancestors, descend(redactions, key));
    if (!member.ok) {
      return member;
    }
    Object.defineProperty(copy, key, { value: member.value, enumerable: true, writable: true, configurable: true });
  }
  return { ok: true, value: copy };
}

/** 数组的 JSON 副本；命中脱敏路径的元素留 null 占位，不校验、不复制，下标不变。 */
function copyJsonElements(
  items: unknown[],
  path: string,
  ancestors: Set<object>,
  redactions: readonly (readonly string[])[],
): Result<unknown[]> {
  const copy: unknown[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const key = String(index);
    if (redactions.some((segments) => segments.length === 1 && segments[0] === key)) {
      copy.push(null);
      continue;
    }
    const item = copyJsonValue(items[index], `${path}/${key}`, ancestors, descend(redactions, key));
    if (!item.ok) {
      return item;
    }
    copy.push(item.value);
  }
  return { ok: true, value: copy };
}

/**
 * JSON 边界：值必须是可规范化的 JSON（null、字符串、布尔、有限数、数组、普通对象），返回它的无损副本。
 * 不可规范化的值（undefined、函数、非有限数、循环引用、类实例、稀疏数组、含孤立代理项的字符串）
 * 给出带路径的 INVALID_FIELD，不抛错；对象自有键名（含嵌套对象与数组元素）出现 __proto__、
 * constructor、prototype 或孤立代理项时同样拒绝。诊断路径的每一段都按 JSON Pointer 转义。
 * `redactions` 是相对当前值的脱敏路径，命中的成员在复制时略过。
 */
export function copyJsonValue(
  value: unknown,
  path: string,
  ancestors: Set<object> = new Set(),
  redactions: readonly (readonly string[])[] = [],
): Result<unknown> {
  if (typeof value === 'string') {
    return value.isWellFormed() ? { ok: true, value } : { ok: false, error: notJson(path, '字符串含孤立代理项') };
  }
  if (value === null || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false, error: notJson(path, '数值不是有限值') };
  }
  if (typeof value !== 'object') {
    return { ok: false, error: notJson(path, '值不是 JSON 可表示的类型') };
  }
  if (ancestors.has(value)) {
    return { ok: false, error: notJson(path, '循环引用') };
  }
  ancestors.add(value);
  const copy = Array.isArray(value)
    ? copyJsonElements(value, path, ancestors, redactions)
    : isPlainObject(value)
      ? copyJsonObject(value, path, ancestors, redactions)
      : notAnObject(path);
  ancestors.delete(value);
  return copy;
}

function notAnObject(path: string): Result<unknown> {
  return { ok: false, error: notJson(path, '值不是普通对象') };
}

function pointerListProblem(value: unknown, label: string): string | null {
  if (!Array.isArray(value)) {
    return `${label}必须是指针数组`;
  }
  for (const pointer of value) {
    if (!isRestrictedPointer(pointer)) {
      return `${label}不是受限指针或含禁段：${String(pointer).toWellFormed()}`;
    }
  }
  return null;
}

function inputSchemaProblem(schema: unknown): string | null {
  if (schema === undefined) {
    return null;
  }
  if (!isPlainObject(schema) || schema.type !== 'object' || !isPlainObject(schema.properties)) {
    return "inputSchema 必须是 { type: 'object', properties } 形状";
  }
  for (const name of Object.keys(schema.properties)) {
    if (FORBIDDEN_KEYS.has(name)) {
      return `inputSchema 的属性名含禁止键：${name}`;
    }
  }
  return null;
}

/** 登记前对绑定本身的校验；返回违规原因，合法时为 null。 */
function registrationProblem(
  candidate: unknown,
  provider: ProviderPort | undefined,
  registrations: ReadonlyMap<string, Registration>,
): string | null {
  if (!isPlainObject(candidate)) {
    return '动作绑定必须是普通对象';
  }
  const actionId = candidate.actionId;
  if (!isNonEmptyString(actionId)) {
    return '动作 ID（actionId）必须是非空字符串';
  }
  if (!actionId.isWellFormed()) {
    return '动作 ID（actionId）含孤立代理项';
  }
  if (!ACTION_KINDS.has(candidate.kind)) {
    return `动作类别不合法：${String(candidate.kind).toWellFormed()}`;
  }
  const isTool = candidate.kind === 'tool';
  if (!isWellFormedText(candidate.providerId)) {
    return '提供方 ID（providerId）必须是合法的 Unicode 字符串';
  }
  if (!isWellFormedText(candidate.operation)) {
    return '操作名（operation）必须是合法的 Unicode 字符串';
  }
  if (isTool && candidate.providerId === '') {
    return 'tool 动作的提供方 ID（providerId）不能为空';
  }
  if (isTool && candidate.operation === '') {
    return 'tool 动作的操作名（operation）不能为空';
  }
  const readProblem = pointerListProblem(candidate.readPaths, '读路径（readPaths）');
  if (readProblem !== null) {
    return readProblem;
  }
  if (candidate.redactPaths !== undefined) {
    const redactProblem = pointerListProblem(candidate.redactPaths, '脱敏路径（redactPaths）');
    if (redactProblem !== null) {
      return redactProblem;
    }
  }
  if (!SIDE_EFFECTS.has(candidate.sideEffect)) {
    return `副作用类型不合法：${String(candidate.sideEffect).toWellFormed()}`;
  }
  for (const key of ['terminal', 'idempotent', 'reconcilable']) {
    if (typeof candidate[key] !== 'boolean') {
      return `标记 ${key} 必须是布尔值`;
    }
  }
  if (!PREPARE_MODES.has(candidate.prepare)) {
    return `确认准备要求不合法：${String(candidate.prepare).toWellFormed()}`;
  }
  if (!isNonEmptyString(candidate.bindingVersion) || !candidate.bindingVersion.isWellFormed()) {
    return '绑定版本（bindingVersion）必须是非空的合法 Unicode 字符串';
  }
  const validationTtlMs = candidate.validationTtlMs;
  if (
    validationTtlMs !== undefined &&
    !(typeof validationTtlMs === 'number' && Number.isFinite(validationTtlMs) && validationTtlMs > 0)
  ) {
    return '预检时效（validationTtlMs）必须是正的有限数';
  }
  const schemaProblem = inputSchemaProblem(candidate.inputSchema);
  if (schemaProblem !== null) {
    return schemaProblem;
  }
  if (registrations.has(actionId)) {
    return `动作 ID 重复：${actionId}`;
  }
  if (isTool && provider === undefined) {
    return 'tool 动作必须登记提供方';
  }
  if (candidate.terminal && (candidate.idempotent === false || candidate.reconcilable === false)) {
    return candidate.idempotent === false ? '终结型动作必须支持按操作号幂等' : '终结型动作必须支持按请求号对账';
  }
  if (candidate.sideEffect === 'write' && candidate.prepare === 'none') {
    return "有写副作用的动作必须要求确认准备（prepare: 'required'）";
  }
  return null;
}

/**
 * 动作登记表：状态只在闭包里，每个登记表互不影响。
 * 登记时保存绑定的冻结副本，之后调用方修改原对象不影响已登记的白名单。
 */
export function createProviderRegistry(): ProviderRegistry {
  const registrations = new Map<string, Registration>();

  const register: ProviderRegistry['register'] = (binding, provider) => {
    const problem = registrationProblem(binding, provider, registrations);
    if (problem !== null) {
      throw new Error(problem);
    }
    // 形状已逐项校验，这里按 ActionBinding 存入登记表。
    const validated = binding as ActionBinding;
    registrations.set(validated.actionId, { binding: deepFreeze(deepClone(validated)), provider });
  };

  return {
    register,
    get: (actionId) => registrations.get(actionId)?.binding,
    list: () => Object.freeze([...registrations.values()].map((registration) => registration.binding)),
    authorize: (scope, snapshot, actionId, input) => {
      if (!scopeComplete(scope)) {
        return { ok: false, error: logicalError('ACCESS_DENIED', '操作范围不完整', { path: '/scope' }) };
      }
      const registration = registrations.get(actionId);
      if (registration === undefined) {
        return { ok: false, error: unavailable(`未登记的动作：${describeToken(actionId, '动作 ID')}`, '/actionId') };
      }
      const problem =
        descriptorProblem(registration.binding, snapshot) ?? inputError(registration.binding, input);
      if (problem !== null) {
        return { ok: false, error: problem };
      }
      const descriptor = snapshot.actions.find((action) => action.id === actionId);
      return descriptor === undefined
        ? { ok: false, error: unavailable(`卡片未声明该动作：${describeToken(actionId, '动作 ID')}`, '/actionId') }
        : { ok: true, value: { binding: registration.binding, descriptor } };
    },
  };
}
