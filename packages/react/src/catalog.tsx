/**
 * 渲染器登记、获准数据切片与安全回退。
 *
 * 每个组件类型最多一个渲染器，外壳按类型取到定义后才调用。渲染器只拿到自己的配置、卡片级标量和按绑定
 * 获准的数据切片：无绑定只有自身配置，普通绑定只有精确地址，表单只有本表按声明与当前数据展开的有效地址，
 * 表格只有可信页内的稳定键行与声明列。整卡快照、待发与在途请求、冲突内容和其他控件的输入法文字不进入
 * 上下文；切片是深冻结的副本，与控制器内部对象隔离。
 * 未登记、协议固定属性不合法、渲染器自己的属性校验不通过、本人不可写、渲染抛错，都落成安全文本：
 * 不执行、不向外抛。
 */
import { Component as ReactComponent, createContext, type ReactElement, type ReactNode } from 'react';
import {
  COMPONENT_TYPES,
  userWritablePaths,
  type Component,
  type ComponentType,
  type SurfaceStatus,
  type View,
  type ViewMode,
  type Writable,
} from '@iui/protocol';
import type { EditResult } from '@iui/core';
import type { Theme } from './theme.js';

/** 深只读的 JSON 值。 */
export type DeepReadonly =
  | null
  | undefined
  | boolean
  | number
  | string
  | { readonly [key: string]: DeepReadonly }
  | readonly DeepReadonly[];

/** 卡片级标量：任何组件都可见；不含字段值、保存请求或冲突内容。 */
export interface CardScalars {
  readonly status: SurfaceStatus;
  readonly revoked: boolean;
  readonly unsaved: boolean;
  readonly canSubmit: boolean;
  readonly validationFresh: boolean;
}

/** 一个获准地址与它的当前值；value 是深冻结的副本。 */
export interface AddressSlice {
  readonly path: string;
  /** 当前数据里没有这个地址时为 false，此时 value 为 undefined。 */
  readonly exists: boolean;
  readonly value: DeepReadonly;
  /** 本节点能否写这个地址：声明允许，且地址在全视图本人可写清单里。 */
  readonly writable: boolean;
}

/** 表格的一行：稳定键加声明列的单元格。 */
export interface TableRow {
  readonly key: string;
  readonly cells: Readonly<Record<string, DeepReadonly>>;
}

/** 节点获准的数据切片，按组件类型分。 */
export type NodeData =
  /** 无绑定，或绑定不是受限指针：只有自身配置。 */
  | { readonly kind: 'none' }
  /** 普通绑定：只有精确地址。 */
  | { readonly kind: 'value'; readonly address: AddressSlice }
  /**
   * 表单：只有本表按声明与当前数据展开的有效叶字段。指向非空集合的元数据只是精确地址，
   * 不交出整个集合，也就带不出未声明的列。
   */
  | { readonly kind: 'form'; readonly addresses: readonly AddressSlice[] }
  /**
   * 表格：只读，只有声明列。行只能来自宿主交付的可信页；在外壳拿到可信页的来源之前不给行，
   * 组件自己的页码、页大小与绑定字典都换不来行。
   */
  | { readonly kind: 'table'; readonly path: string; readonly columns: readonly string[]; readonly rows: readonly TableRow[] };

/** 渲染器每次渲染拿到的状态：卡片级标量与本节点的获准切片，深只读。 */
export interface RendererState {
  readonly card: CardScalars;
  readonly data: NodeData;
  /** 只在本节点的地址上正在输入法组合时给出。 */
  readonly composing: { readonly path: string; readonly text: string } | null;
}

/**
 * 渲染器可以发出的意图：只涉及自己获准的地址，或自己声明的动作。
 * 整卡保存、全量还原与关闭由外壳独占，不作为组件意图。
 */
export type SurfaceIntent =
  | { type: 'edit'; path: string; value: unknown }
  | { type: 'reset'; path: string }
  | { type: 'composition-start'; path: string }
  | { type: 'composition-update'; path: string; text: string }
  | { type: 'composition-end'; path: string; text: string }
  | { type: 'blur'; path: string }
  | { type: 'local-action'; actionId: string; payload?: unknown | undefined }
  | { type: 'action'; actionId: string; payload?: Record<string, unknown> | undefined };

/** 涉及某个地址的意图。 */
export type FieldIntent = Exclude<SurfaceIntent, { type: 'local-action' | 'action' }>;

export interface RendererContext {
  /** 本节点的获准状态：卡片级标量与自己的数据切片，深只读。 */
  readonly state: RendererState;
  /**
   * 发出意图：外壳按当前卡片状态与本节点声明复核后才交给控制器，并原样返回控制器的结果。
   * 只读回退拿到的是一律拒绝的版本。
   */
  emit(intent: SurfaceIntent): unknown;
  readonly mode: ViewMode;
  /** 生效中的主题：默认变量叠加宿主覆盖之后的值。 */
  readonly theme: Theme;
  /** 稳定的 ID 前缀，同一卡片内每个组件唯一；用来拼 input 的 id 与 aria 引用。 */
  readonly idPrefix: string;
  /** 所属卡片的标识：渲染器按卡暂存自己的临时状态，例如被控制器拒收、仍留在控件里的输入。 */
  readonly surfaceId: string;
  /** 写入 aria-live 区域，供读屏器播报。 */
  announce(message: string): void;
}

export interface RendererDefinition {
  type: ComponentType;
  version: string;
  /** 渲染器自己的附加属性校验：在外壳的协议固定属性基线之后、调用 render 之前运行，抛错按不通过处理。 */
  validateProps(props: Readonly<Component>): boolean;
  render(props: Readonly<Component>, ctx: RendererContext): ReactNode;
  /** 只读回退：组件声明本人不可写（writable 为 none 或 ai）时改调它。 */
  readonlyFallback?(props: Readonly<Component>, ctx: RendererContext): ReactNode;
}

const renderers = new Map<ComponentType, RendererDefinition>();

/** 同一 type 只允许一个渲染器；后登记的不能悄悄覆盖前一个。 */
export function registerRenderer(def: RendererDefinition): void {
  if (def === null || typeof def !== 'object') {
    throw new TypeError('渲染器定义必须是对象');
  }
  if (!COMPONENT_TYPES.includes(def.type)) {
    throw new RangeError(`渲染器类型不在组件目录内：${String(def.type)}`);
  }
  if (typeof def.version !== 'string' || def.version.trim() === '') {
    throw new TypeError(`渲染器 ${def.type} 的版本必须是非空字符串`);
  }
  if (typeof def.validateProps !== 'function') {
    throw new TypeError(`渲染器 ${def.type} 的 validateProps 必须是函数`);
  }
  if (typeof def.render !== 'function') {
    throw new TypeError(`渲染器 ${def.type} 的 render 必须是函数`);
  }
  if (renderers.has(def.type)) {
    throw new Error(`渲染器重复登记：${def.type}`);
  }
  renderers.set(def.type, def);
}

/** 该组件类型是否已有渲染器；图鉴据此区分已实现与未实现。 */
export function hasRenderer(type: ComponentType): boolean {
  return renderers.has(type);
}

/** 外壳或只读回退拒绝意图时的返回值，形状与控制器自己的只读拒绝一致，调用方不必分支。 */
export function refusedIntent(intent: SurfaceIntent): unknown {
  const refused: EditResult = { ok: false, changed: false, reason: 'read-only' };
  return intent.type === 'edit' || intent.type === 'reset' || intent.type === 'composition-end' ? refused : undefined;
}

/**
 * 卡片当前的人工保护路径：宿主保存的与本人待发的修改都算，由外壳每轮渲染发放。
 * 字段控件据此显示已改标记与还原入口，单项还原、全量还原与远端撤掉保护因此都能即时反映。
 */
export const HumanTouchedContext = createContext<readonly string[] | undefined>(undefined);

// ---------- 被拒收的输入 ----------

/** 控制器拒收、仍留在控件里的输入：原文与拒收说明。 */
export interface RefusedInput {
  readonly text: string;
  readonly message: string;
}

/** 按卡、按地址暂存的被拒输入；只留在内存里，不进控制器，也不随视图切换丢失。 */
const refusedInputs = new Map<string, Map<string, RefusedInput>>();
const refusedListeners = new Set<() => void>();

const notifyRefused = (): void => {
  for (const listener of refusedListeners) {
    listener();
  }
};

/** 一张卡某个地址上被拒收的输入；没有时为 undefined。 */
export function refusedInput(surfaceId: string, path: string): RefusedInput | undefined {
  return refusedInputs.get(surfaceId)?.get(path);
}

/** 记下或清除一张卡一个地址上的被拒输入。 */
export function setRefusedInput(surfaceId: string, path: string, input: RefusedInput | undefined): void {
  if (input === undefined) {
    const card = refusedInputs.get(surfaceId);
    if (card === undefined) {
      return;
    }
    card.delete(path);
    if (card.size === 0) {
      refusedInputs.delete(surfaceId);
    }
  } else {
    const card = refusedInputs.get(surfaceId);
    if (card === undefined) {
      refusedInputs.set(surfaceId, new Map([[path, input]]));
    } else {
      card.set(path, input);
    }
  }
  notifyRefused();
}

/** 一张卡上被拒输入的个数：大于零时不能拿已保存的旧值去预检或提交。 */
export function refusedCount(surfaceId: string): number {
  return refusedInputs.get(surfaceId)?.size ?? 0;
}

/** 清空一张卡的全部被拒输入：撤权时由外壳调用，卡片不留任何私有内容。 */
export function forgetRefusedInputs(surfaceId: string): void {
  if (refusedInputs.delete(surfaceId)) {
    notifyRefused();
  }
}

/** 订阅被拒输入的变化；返回退订函数。 */
export function subscribeRefusedInputs(listener: () => void): () => void {
  refusedListeners.add(listener);
  return () => {
    refusedListeners.delete(listener);
  };
}

const WRITABLE_SCOPES: readonly Writable[] = ['none', 'user', 'ai', 'both'];
const USER_WRITABLE: readonly Writable[] = ['user', 'both'];
/** 协议只允许可绑定组件声明写权限。 */
const WRITABLE_TYPES: readonly ComponentType[] = ['Choice', 'TextInput', 'NumberInput', 'DateInput', 'Form'];
/** 绑定路径本身就是可写字段的简单输入。 */
const FIELD_INPUTS: readonly ComponentType[] = ['Choice', 'TextInput', 'NumberInput', 'DateInput'];
/** 协议禁止出现在数据键里的原型链字段名。 */
const FORBIDDEN_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const isText = (value: unknown): value is string => typeof value === 'string';
const isName = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isArrayIndex = (segment: string): boolean => /^(0|[1-9][0-9]*)$/.test(segment);

/** 普通对象：原型是 Object.prototype 或 null；内置渲染器经公共出口共用这一处判定。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

/** 协议的受限 JSON Pointer：以斜杠开头，每一段非空、不含波浪号、不是原型链字段名。 */
function isRestrictedPointer(value: unknown): value is string {
  return (
    isText(value) &&
    value.startsWith('/') &&
    value
      .slice(1)
      .split('/')
      .every((segment) => segment.length > 0 && !segment.includes('~') && !FORBIDDEN_KEYS.includes(segment))
  );
}

function isOption(value: unknown): boolean {
  return isPlainObject(value) && isText(value['value']) && isText(value['label']);
}

function isFieldMeta(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return false;
  }
  const { group, origin, materialized } = value;
  return (
    isRestrictedPointer(value['path']) &&
    isName(value['label']) &&
    WRITABLE_SCOPES.some((scope) => scope === value['writable']) &&
    (group === undefined || isText(group)) &&
    (origin === undefined || isText(origin)) &&
    (materialized === undefined || typeof materialized === 'boolean')
  );
}

/**
 * 协议固定属性的渲染安全网，不替代宿主校验，也不能据此声称权限。
 * schema 与 uiSchema 对任何组件都只查外层：给了就得是普通对象，原样留给渲染器，不派生字段或权限；
 * fieldMeta 只有表单能带，并且逐项合法。
 */
export function isComponent(value: unknown): value is Component {
  if (!isPlainObject(value)) {
    return false;
  }
  const type = value['type'];
  if (!isName(value['id']) || !isName(type) || Object.keys(value).some((key) => FORBIDDEN_KEYS.includes(key))) {
    return false;
  }
  const children = value['children'];
  const options = value['options'];
  const writable = value['writable'];
  const fieldMeta = value['fieldMeta'];
  const isPlainObjectOrAbsent = (field: unknown): boolean => field === undefined || isPlainObject(field);
  return (
    (children === undefined || (Array.isArray(children) && children.every(isName))) &&
    ['label', 'bind', 'actionId'].every((key) => value[key] === undefined || isText(value[key])) &&
    (options === undefined || (Array.isArray(options) && options.every(isOption))) &&
    (writable === undefined ||
      (WRITABLE_SCOPES.some((scope) => scope === writable) && WRITABLE_TYPES.some((candidate) => candidate === type))) &&
    (fieldMeta === undefined || (type === 'Form' && Array.isArray(fieldMeta) && fieldMeta.every(isFieldMeta))) &&
    isPlainObjectOrAbsent(value['schema']) &&
    isPlainObjectOrAbsent(value['uiSchema'])
  );
}

/** 协议里写权限缺省是 user：没有声明 writable 的组件本人可写，none 与 ai 只读。 */
export function isUserWritable(component: Component): boolean {
  return component.writable === undefined || USER_WRITABLE.some((scope) => scope === component.writable);
}

// ---------- 获准数据切片 ----------

const writableByView = new WeakMap<View, ReadonlySet<string>>();

/** 全视图本人可写清单，取自协议；同一份视图只解析一次。 */
function userWritable(view: View): ReadonlySet<string> {
  let writable = writableByView.get(view);
  if (writable === undefined) {
    try {
      writable = new Set(userWritablePaths(view));
    } catch {
      // 视图不合协议时按没有任何可写地址处理：宁可不给写，也不替宿主猜权限。
      writable = new Set();
    }
    writableByView.set(view, writable);
  }
  return writable;
}

/** 按受限指针取值：只走自有属性与数组下标，不碰原型链。 */
function resolvePointer(data: unknown, pointer: string): { found: boolean; value: unknown } {
  let current = data;
  for (const segment of pointer.slice(1).split('/')) {
    if (Array.isArray(current)) {
      if (!isArrayIndex(segment)) {
        return { found: false, value: undefined };
      }
      const row = Number(segment);
      if (row >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[row];
    } else if (isPlainObject(current) && hasOwn(current, segment)) {
      current = current[segment];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

function defineFields(target: Record<string, DeepReadonly>, source: Record<string, unknown>, keys: readonly string[]): void {
  // 用属性定义而不是赋值：数据里即便混进 __proto__ 这样的键也改不了副本的原型。
  for (const key of keys) {
    if (hasOwn(source, key)) {
      Object.defineProperty(target, key, { value: isolated(source[key]), enumerable: true });
    }
  }
  Object.freeze(target);
}

/** 值的深冻结副本：与控制器内部对象隔离；不是 JSON 数据的对象不当成数据交出。 */
function isolated(value: unknown): DeepReadonly {
  if (Array.isArray(value)) {
    return Object.freeze(value.map(isolated));
  }
  if (isPlainObject(value)) {
    const copy: Record<string, DeepReadonly> = {};
    defineFields(copy, value, Object.keys(value));
    return copy;
  }
  return value !== null && typeof value === 'object' ? undefined : (value as DeepReadonly);
}

function addressSlice(path: string, data: Readonly<Record<string, unknown>>, writable: boolean): AddressSlice {
  const found = resolvePointer(data, path);
  return Object.freeze({
    path,
    exists: found.found,
    value: found.found ? isolated(found.value) : undefined,
    writable,
  });
}

/** Schema 节点的容器类型：显式 type 优先；没有 type 时只有 properties 才是对象、只有 items 才是数组。 */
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

/** 沿地址段在 Schema 里定位节点：数组节点进入 items，段是规范下标才消费；对象节点只读自有属性。 */
function schemaNodeAt(schema: unknown, segments: readonly string[]): unknown {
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
  const bind = component.bind ?? '';
  if (path === bind) {
    return component.schema;
  }
  if (bind !== '' && !path.startsWith(`${bind}/`)) {
    return undefined;
  }
  return schemaNodeAt(component.schema, path.slice(bind.length + 1).split('/'));
}

/**
 * 地址里的行号是否已对当前数据不成立：某一段是数组上的行号，且下标越界或数组为空，才算过期。
 * 当前数据里没有容器时按本表单的 Schema 声明走，声明也确定不了就保守认为地址仍成立。
 */
function isStaleRowAddress(data: unknown, path: string, component: Component): boolean {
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
      const declared = containerKindOf(schemaNodeAtAddress(component, container));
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

interface FormRecord {
  readonly path: string;
  readonly kind: 'field' | 'collection' | 'missingCollection';
}

/**
 * 一张表单按声明与当前数据展开的具体叶地址，口径与协议的逐表单字段收集一致：
 * Schema 按声明顺序枚举，数组按真实行展开；元数据条目并入同一条记录，行号已越界的条目丢弃。
 * 指向非空集合的元数据（filledCollection）只是协议里的精确地址，不进入这里的叶地址：
 * 交出整个集合会带出未声明的列。能不能写另算：地址还要落在全视图本人可写清单里。
 */
function formRecords(component: Component, data: Readonly<Record<string, unknown>>): FormRecord[] {
  const records: FormRecord[] = [];
  const bind = component.bind ?? '';
  const rootValue = bind === '' ? data : resolvePointer(data, bind).value;
  const walk = (schema: unknown, address: string, value: unknown): void => {
    if (!isPlainObject(schema)) {
      return;
    }
    if (containerKindOf(schema) === 'array' || Array.isArray(value)) {
      const items = schema.items;
      if (!isPlainObject(items) || !isPlainObject(items.properties)) {
        if (address !== '') {
          records.push({ path: address, kind: 'field' });
        }
        return;
      }
      if (!Array.isArray(value)) {
        // 现值缺失或不是数组：没有行可遍历，也不造行。
        if (address !== '') {
          records.push({ path: address, kind: 'missingCollection' });
        }
        return;
      }
      if (value.length === 0) {
        records.push({ path: address, kind: 'collection' });
        return;
      }
      for (let index = 0; index < value.length; index += 1) {
        walk(items, `${address}/${index}`, value[index]);
      }
      return;
    }
    const properties = schema.properties;
    if (!isPlainObject(properties)) {
      if (address !== '') {
        records.push({ path: address, kind: 'field' });
      }
      return;
    }
    for (const [key, sub] of Object.entries(properties)) {
      const childValue = isPlainObject(value) && hasOwn(value, key) ? value[key] : undefined;
      walk(sub, `${address}/${key}`, childValue);
    }
  };
  walk(component.schema, bind, rootValue);

  // 只有元数据的字段也是真声明；与 Schema 同路径时并入已有记录；过期条目不进入清单。
  const byPath = new Map(records.map((record) => [record.path, record]));
  for (const meta of component.fieldMeta ?? []) {
    const existing = byPath.get(meta.path);
    if (existing === undefined) {
      if (isStaleRowAddress(data, meta.path, component)) {
        continue;
      }
      const current = resolvePointer(data, meta.path);
      // 指向当前有行的集合：协议把它记作精确地址，但整个集合不交给渲染器，这里直接跳过。
      if (current.found && Array.isArray(current.value) && current.value.length > 0) {
        continue;
      }
      // 物化条目只在实际枚举结果里才算数；对不上当前数据的不交出。
      if (meta.materialized === true) {
        continue;
      }
      records.push({ path: meta.path, kind: 'field' });
    }
  }
  return records;
}

/**
 * 表格切片只有声明列，行恒为空：组件自己的 page、pageSize 与绑定指向的字典都不能证明哪些行是宿主
 * 交付的当前可信页，从字典里自行选页等于自授权。可信页的来源由后续的分页任务定义，这里不替它定协议。
 */
function tableSlice(component: Component, bind: string): NodeData {
  const columns = Object.freeze(Array.isArray(component.columns) ? component.columns.filter(isName) : []);
  return Object.freeze({ kind: 'table', path: bind, columns, rows: Object.freeze([]) });
}

const NONE: NodeData = Object.freeze({ kind: 'none' });

function sliceOf(component: Component, data: Readonly<Record<string, unknown>>, writable: ReadonlySet<string>): NodeData {
  if (component.type === 'Form') {
    // 表单从绑定处开始遍历；绑定缺省或为空串表示整份数据。
    const bind = component.bind;
    if (bind !== undefined && bind !== '' && !isRestrictedPointer(bind)) {
      return NONE;
    }
    const addresses = formRecords(component, data).map((record) => addressSlice(record.path, data, writable.has(record.path)));
    return Object.freeze({ kind: 'form', addresses: Object.freeze(addresses) });
  }
  const bind = component.bind;
  if (bind === undefined || !isRestrictedPointer(bind)) {
    return NONE;
  }
  if (component.type === 'Table') {
    return tableSlice(component, bind);
  }
  const mayWrite = FIELD_INPUTS.some((type) => type === component.type) && isUserWritable(component) && writable.has(bind);
  return Object.freeze({ kind: 'value', address: addressSlice(bind, data, mayWrite) });
}

/** 按视图与数据为组件取获准切片。 */
export type Slicer = (component: Component) => NodeData;

/** 为每个组件生成本节点的获准切片；视图与数据不变时，同一个组件只算一次。 */
export function createSlicer(view: View, data: Readonly<Record<string, unknown>>): Slicer {
  const writable = userWritable(view);
  const cache = new Map<Component, NodeData>();
  return (component) => {
    let slice = cache.get(component);
    if (slice === undefined) {
      slice = sliceOf(component, data, writable);
      cache.set(component, slice);
    }
    return slice;
  };
}

/**
 * 节点当前可写的地址集合，发送意图时按当前声明与当前数据现算：
 * 简单输入只有自己的精确绑定；表单只有本表展开出的有效叶地址与全视图本人可写清单的交集；其余组件为空。
 */
export function writableAddresses(component: Component, view: View, data: Readonly<Record<string, unknown>>): ReadonlySet<string> {
  const writable = userWritable(view);
  if (component.type === 'Form') {
    return new Set(formRecords(component, data).filter((record) => writable.has(record.path)).map((record) => record.path));
  }
  const bind = component.bind;
  if (bind === undefined || !isRestrictedPointer(bind) || !FIELD_INPUTS.some((type) => type === component.type)) {
    return new Set();
  }
  return isUserWritable(component) && writable.has(bind) ? new Set([bind]) : new Set();
}

const prints = new WeakMap<object, string>();

/** 声明内容的指纹：按对象缓存，同一份声明不重复序列化；序列化不了的对象每次都算新声明。 */
function printOf(value: unknown): string {
  if (typeof value !== 'object' || value === null) {
    return JSON.stringify(value ?? null) ?? 'null';
  }
  let print = prints.get(value);
  if (print === undefined) {
    try {
      print = JSON.stringify(value);
    } catch {
      return `无法序列化:${Math.random()}`;
    }
    prints.set(value, print);
  }
  return print;
}

/**
 * 节点的授权相关声明：标识、绑定、写权限、动作，加上表单与表格自己的声明内容（Schema、字段元数据、声明列）。
 * 按内容比较：声明没变的新快照对象不算换声明。
 */
export function declarationOf(component: Component): string {
  const own =
    component.type === 'Form'
      ? [component.schema, component.fieldMeta]
      : component.type === 'Table'
        ? [component.columns]
        : [];
  return JSON.stringify([
    component.id,
    component.type,
    component.bind ?? null,
    component.writable ?? null,
    component.actionId ?? null,
    ...own.map(printOf),
  ]);
}

// ---------- 安全回退 ----------

interface UnknownProps {
  label?: string | undefined;
  text: string;
  type?: string | undefined;
}

/** 安全文本回退：只有文字，不带任何来自数据的标记。 */
export function Unknown({ label, text, type }: UnknownProps): ReactElement {
  return (
    <span className="iui-unknown" data-iui-type={type}>
      {label === undefined ? text : `${label}：${text}`}
    </span>
  );
}

interface BoundaryProps {
  /** 组件数据本身：同一份数据只失败一次，新快照到达后复位，让渲染器重新尝试。 */
  resetKey: Component;
  fallback: ReactNode;
  children: ReactNode;
}

interface BoundaryState {
  resetKey: Component;
  failed: boolean;
}

/** 把单个渲染器的异常挡在组件以内，其余卡片照常显示。 */
class RendererBoundary extends ReactComponent<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { resetKey: this.props.resetKey, failed: false };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): Partial<BoundaryState> | null {
    return state.resetKey === props.resetKey ? null : { resetKey: props.resetKey, failed: false };
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

type Render = RendererDefinition['render'];

/**
 * 在自己的渲染阶段调用渲染器：渲染器的异常因此抛在边界以内的子树上，才会被边界接住；
 * 若由父组件直接调用再传入结果，异常会越过边界，让整张卡白屏。
 */
function RendererSlot({ render, component, ctx }: { render: Render; component: Component; ctx: RendererContext }): ReactNode {
  return render(component, ctx);
}

/** 渲染器自己的属性校验；抛错与返回假值同样算不通过。 */
function acceptedProps(definition: RendererDefinition, component: Component): boolean {
  try {
    return definition.validateProps(component);
  } catch {
    return false;
  }
}

/**
 * 渲染一个通过了协议固定属性基线的组件：editable 决定走 render 还是只读回退；
 * 渲染器的属性校验不通过或渲染抛错时落成安全文本，不输出任何控件。
 */
export function renderComponent(component: Component, ctx: RendererContext, editable: boolean): ReactNode {
  const definition = renderers.get(component.type);
  if (definition === undefined) {
    return <Unknown label={component.label} text="暂不支持的内容" type={component.type} />;
  }
  if (!acceptedProps(definition, component)) {
    return <Unknown text="无法显示的内容" />;
  }
  const fallback = <Unknown label={component.label} text="此内容暂时无法显示" />;
  const slot = (render: Render): ReactNode => (
    <RendererBoundary resetKey={component} fallback={fallback}>
      <RendererSlot render={render} component={component} ctx={ctx} />
    </RendererBoundary>
  );
  if (editable) {
    return slot(definition.render);
  }
  const { readonlyFallback } = definition;
  return readonlyFallback === undefined ? <Unknown label={component.label} text="只读内容" /> : slot(readonlyFallback);
}
