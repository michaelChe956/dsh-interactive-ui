/**
 * 渲染器登记与安全回退。
 *
 * 每个组件类型最多一个渲染器，外壳按类型取到定义后才调用。未登记、协议固定属性不合法、渲染器自己的
 * 属性校验不通过、本人不可写、渲染抛错，都落成安全文本：不执行、不向外抛。
 * 渲染器只拿到只读状态投影、意图入口、主题与播报，拿不到控制器、网络、凭据、全局状态或原始端口。
 */
import { Component as ReactComponent, type ReactElement, type ReactNode } from 'react';
import { COMPONENT_TYPES, type Component, type ComponentType, type ViewMode, type Writable } from '@iui/protocol';
import type { EditResult, ResetAllRequest, SaveResult, SurfaceController } from '@iui/core';
import type { Theme } from './theme.js';

/** 渲染器可见的控制器状态：与控制器同名的只读成员，没有任何命令。 */
export type RendererState = Readonly<
  Pick<
    SurfaceController,
    | 'surfaceId'
    | 'snapshot'
    | 'data'
    | 'pending'
    | 'inFlight'
    | 'unsaved'
    | 'generation'
    | 'revoked'
    | 'canSubmit'
    | 'editedCount'
    | 'issues'
    | 'validationFresh'
    | 'conflict'
    | 'composing'
    | 'composingText'
    | 'humanTouched'
  >
>;

/** 渲染器可以发出的意图；由外壳映射到控制器方法，渲染器自己不接触控制器。 */
export type SurfaceIntent =
  | { type: 'edit'; path: string; value: unknown }
  | { type: 'reset'; path: string }
  | { type: 'composition-start'; path: string }
  | { type: 'composition-update'; path: string; text: string }
  | { type: 'composition-end'; path: string; text: string }
  | { type: 'blur'; path: string }
  | { type: 'flush' }
  | { type: 'reset-all-request' }
  | { type: 'reset-all-confirm'; request: ResetAllRequest }
  | { type: 'local-action'; actionId: string; payload?: unknown | undefined }
  | { type: 'close-view' };

/** 渲染器每次渲染拿到的上下文。 */
export interface RendererContext {
  /** 只读状态投影：每次读取都是控制器的当前值。 */
  readonly state: RendererState;
  /**
   * 提交意图并原样返回控制器的结果：edit、reset 等是同步结果，flush 与 reset-all-confirm 是 Promise。
   * 只读回退拿到的是拒绝写意图的版本。
   */
  emit(intent: SurfaceIntent): unknown;
  readonly mode: ViewMode;
  /** 生效中的主题：默认变量叠加宿主覆盖之后的值。 */
  readonly theme: Theme;
  /** 稳定的 ID 前缀，同一卡片内每个组件唯一；用来拼 input 的 id 与 aria 引用。 */
  readonly idPrefix: string;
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

/** 把控制器投影成只读状态：每个成员都是转发到控制器的 getter，投影上没有命令，控制器本身也不外露。 */
export function projectState(controller: SurfaceController): RendererState {
  return {
    get surfaceId() {
      return controller.surfaceId;
    },
    get snapshot() {
      return controller.snapshot;
    },
    get data() {
      return controller.data;
    },
    get pending() {
      return controller.pending;
    },
    get inFlight() {
      return controller.inFlight;
    },
    get unsaved() {
      return controller.unsaved;
    },
    get generation() {
      return controller.generation;
    },
    get revoked() {
      return controller.revoked;
    },
    get canSubmit() {
      return controller.canSubmit;
    },
    get editedCount() {
      return controller.editedCount;
    },
    get issues() {
      return controller.issues;
    },
    get validationFresh() {
      return controller.validationFresh;
    },
    get conflict() {
      return controller.conflict;
    },
    get composing() {
      return controller.composing;
    },
    get composingText() {
      return controller.composingText;
    },
    get humanTouched() {
      return controller.humanTouched;
    },
  };
}

/** 会改动草稿、触发保存或还原的意图；只读回退拿到的 emit 拒绝它们，不会到达控制器。 */
export function isWriteIntent(intent: SurfaceIntent): boolean {
  return intent.type !== 'local-action' && intent.type !== 'close-view';
}

/** 只读上下文拒绝写意图时的返回值，形状与控制器自己的拒绝一致，调用方不必分支。 */
export function refusedIntent(intent: SurfaceIntent): unknown {
  switch (intent.type) {
    case 'edit':
    case 'reset':
    case 'composition-end': {
      const denied: EditResult = { ok: false, changed: false, reason: 'read-only' };
      return denied;
    }
    case 'flush':
    case 'reset-all-confirm': {
      const denied: SaveResult = { ok: false, error: { code: 'ACCESS_DENIED', message: '只读内容不能触发保存或还原' } };
      return Promise.resolve(denied);
    }
    default:
      return undefined;
  }
}

const WRITABLE_SCOPES: readonly Writable[] = ['none', 'user', 'ai', 'both'];
const USER_WRITABLE: readonly Writable[] = ['user', 'both'];
/** 协议只允许可绑定组件声明写权限。 */
const WRITABLE_TYPES: readonly ComponentType[] = ['Choice', 'TextInput', 'NumberInput', 'DateInput', 'Form'];
/** 协议禁止出现在数据键里的原型链字段名。 */
const FORBIDDEN_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const isText = (value: unknown): value is string => typeof value === 'string';
const isName = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 协议的受限 JSON Pointer：以斜杠开头，每一段非空、不含波浪号、不是原型链字段名。 */
function isRestrictedPointer(value: unknown): boolean {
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
 * 协议固定属性的渲染安全网。共享外壳只在 Form 上接受 schema、uiSchema 与 fieldMeta。
 * 它不替代宿主校验，也不能据此声称权限。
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
  const form = type === 'Form';
  return (
    (children === undefined || (Array.isArray(children) && children.every(isName))) &&
    ['label', 'bind', 'actionId'].every((key) => value[key] === undefined || isText(value[key])) &&
    (options === undefined || (Array.isArray(options) && options.every(isOption))) &&
    (writable === undefined ||
      (WRITABLE_SCOPES.some((scope) => scope === writable) && WRITABLE_TYPES.some((candidate) => candidate === type))) &&
    (fieldMeta === undefined || (form && Array.isArray(fieldMeta) && fieldMeta.every(isFieldMeta))) &&
    (value['schema'] === undefined || (form && isPlainObject(value['schema']))) &&
    (value['uiSchema'] === undefined || (form && isPlainObject(value['uiSchema'])))
  );
}

/** 协议里写权限缺省是 user：没有声明 writable 的组件本人可写，none 与 ai 只读。 */
export function isUserWritable(component: Component): boolean {
  return component.writable === undefined || USER_WRITABLE.some((scope) => scope === component.writable);
}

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

/** acceptedProps：渲染器自己的属性校验；抛错与返回假值同样算不通过。 */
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
