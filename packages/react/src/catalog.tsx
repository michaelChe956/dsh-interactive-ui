/**
 * 渲染器登记与安全回退。
 *
 * 每个组件类型最多一个渲染器，外壳按类型取到定义后才调用。未登记、本人不可写、渲染抛错，
 * 都落成安全文本：不执行、不向外抛。渲染器只拿到 RendererContext 的只读能力，
 * 拿不到网络、凭据、全局状态或原始端口。
 */
import { Component as ReactComponent, type ErrorInfo, type ReactElement, type ReactNode } from 'react';
import { COMPONENT_TYPES, type Component, type ComponentType, type ViewMode, type Writable } from '@iui/protocol';
import type { SurfaceController } from '@iui/core';
import type { Theme } from './theme.js';

/** 渲染器每次渲染拿到的上下文。 */
export interface RendererContext {
  /** 只读视图模型与事件端口。 */
  controller: SurfaceController;
  mode: ViewMode;
  /** 生效中的主题：默认变量叠加宿主覆盖之后的值。 */
  theme: Theme;
  /** 稳定的 ID 前缀，同一卡片内每个组件唯一；用来拼 input 的 id 与 aria 引用。 */
  idPrefix: string;
  /** 写入 aria-live 区域，供读屏器播报。 */
  announce(message: string): void;
  /** 本地意图；白名单与派发由后续任务接入。 */
  emitLocal(actionId: string, payload?: unknown): void;
  /**
   * 本组件是否允许输出可编辑控件。
   * 预留标记：同一时刻只挂载一个可编辑表单实例的约束由后续任务接到这里，非活动实例拿到 false。
   */
  readonly editable: boolean;
}

export interface RendererDefinition {
  type: ComponentType;
  version: string;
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

const WRITABLE_SCOPES: readonly Writable[] = ['none', 'user', 'ai', 'both'];
const USER_WRITABLE: readonly Writable[] = ['user', 'both'];

const isText = (value: unknown): value is string => typeof value === 'string';
const isName = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function isOption(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  // 已确认是对象；选项的两个字段在下面逐一校验。
  const option: Record<string, unknown> = value as Record<string, unknown>;
  return isText(option['value']) && isText(option['label']);
}

/**
 * 组件的固定字段形状合法：id、type 是非空字符串，可选字段类型正确。
 * 附加属性由渲染器自己解释，这里不管。
 */
export function isComponent(value: unknown): value is Component {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  // 已确认是非空对象；各字段在下面逐一校验。
  const component: Record<string, unknown> = value as Record<string, unknown>;
  const children = component['children'];
  const options = component['options'];
  const writable = component['writable'];
  return (
    isName(component['id']) &&
    isName(component['type']) &&
    (children === undefined || (Array.isArray(children) && children.every(isName))) &&
    [component['label'], component['bind'], component['actionId']].every(
      (field) => field === undefined || isText(field),
    ) &&
    (options === undefined || (Array.isArray(options) && options.every(isOption))) &&
    (writable === undefined || WRITABLE_SCOPES.some((scope) => scope === writable)) &&
    (component['fieldMeta'] === undefined || Array.isArray(component['fieldMeta']))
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

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    // 生产构建里 React 不代为记录被捕获的异常；只带组件类型与 ID，不带字段值。
    console.error(`[iui] 渲染器抛错：${this.props.resetKey.type}#${this.props.resetKey.id}`, error, info.componentStack);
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

/** 渲染一个形状合法的组件：按 ctx.editable 决定走 render 还是只读回退，抛错时落成安全文本。 */
export function renderComponent(component: Component, ctx: RendererContext): ReactNode {
  const definition = renderers.get(component.type);
  if (definition === undefined) {
    return <Unknown label={component.label} text="暂不支持的内容" type={component.type} />;
  }
  const fallback = <Unknown label={component.label} text="此内容暂时无法显示" />;
  const slot = (render: Render): ReactNode => (
    <RendererBoundary resetKey={component} fallback={fallback}>
      <RendererSlot render={render} component={component} ctx={ctx} />
    </RendererBoundary>
  );
  if (ctx.editable) {
    return slot(definition.render);
  }
  const { readonlyFallback } = definition;
  return readonlyFallback === undefined ? <Unknown label={component.label} text="只读内容" /> : slot(readonlyFallback);
}
