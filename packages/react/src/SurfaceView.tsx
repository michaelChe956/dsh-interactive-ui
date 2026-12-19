/**
 * 交互卡片外壳。
 *
 * 外壳是唯一持有控制器的地方：它订阅控制器、把只读状态投影和意图入口交给渲染器、按唯一根渲染组件树、
 * 把状态变化播报给读屏器。已撤权或状态非 open 时收成安全摘要，不渲染任何可编辑控件。
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';
import type { SurfaceController } from '@iui/core';
import type { Component, SurfaceSnapshot, SurfaceStatus, View, ViewMode } from '@iui/protocol';
import {
  Unknown,
  isComponent,
  isUserWritable,
  isWriteIntent,
  projectState,
  refusedIntent,
  renderComponent,
  type RendererContext,
  type SurfaceIntent,
} from './catalog.js';
import { Overlay } from './Overlay.js';
import { defaultTheme, type Theme } from './theme.js';

export interface SurfaceViewProps {
  controller: SurfaceController;
  mode: ViewMode;
  theme?: Theme;
  /** 本地动作意图的出口；宿主未提供时意图无处可去，直接丢弃。 */
  onLocalIntent?: (actionId: string, payload?: unknown) => unknown;
}

interface ResolvedTheme extends Theme {
  className: string;
  style: CSSProperties;
}

/** 默认变量在下、宿主覆盖在上；根类名带上模式修饰符。 */
function resolveTheme(theme: Theme, extraClass: string): ResolvedTheme {
  const variables = { ...defaultTheme.variables, ...theme.variables };
  return {
    variables,
    className: ['iui-surface', extraClass, theme.className].filter(Boolean).join(' '),
    style: variables as CSSProperties,
  };
}

/** 非 open 状态的对外名称。 */
const STATUS_LABEL: Partial<Record<SurfaceStatus, string>> = {
  submitting: '提交中',
  uncertain: '结果待核对',
  submitted: '已提交',
  partial: '部分生效',
  closed: '已关闭',
  expired: '已过期',
};
const REVOKED_LABEL = '已撤权';

/** 外壳关心的控制器状态。 */
interface SurfaceFlags {
  revoked: boolean;
  status: SurfaceStatus;
  /** 有未获宿主确认的修改。 */
  unsaved: boolean;
  /** 保存请求在途。 */
  saving: boolean;
  conflict: boolean;
  /** 预检不再新鲜。 */
  stale: boolean;
}

function readFlags(controller: SurfaceController, snapshot: SurfaceSnapshot): SurfaceFlags {
  return {
    revoked: controller.revoked,
    status: snapshot.status,
    unsaved: controller.unsaved,
    saving: controller.inFlight !== null,
    conflict: controller.conflict !== null,
    stale: !controller.validationFresh,
  };
}

/** 把意图映射到控制器方法并原样返回结果；渲染器拿不到控制器，只能经这里表达意图。 */
function deliver(
  controller: SurfaceController,
  onLocalIntent: SurfaceViewProps['onLocalIntent'],
  intent: SurfaceIntent,
): unknown {
  switch (intent.type) {
    case 'edit':
      return controller.edit(intent.path, intent.value);
    case 'reset':
      return controller.reset(intent.path);
    case 'composition-start':
      controller.beginComposition(intent.path);
      return undefined;
    case 'composition-update':
      controller.updateComposition(intent.path, intent.text);
      return undefined;
    case 'composition-end':
      return controller.endComposition(intent.path, intent.text);
    case 'blur':
      controller.blur(intent.path);
      return undefined;
    case 'flush':
      return controller.flush();
    case 'reset-all-request':
      return controller.requestResetAll();
    case 'reset-all-confirm':
      return controller.confirmResetAll(intent.request);
    case 'local-action':
      return onLocalIntent?.(intent.actionId, intent.payload);
    case 'close-view':
      controller.closeView();
      return undefined;
  }
}

/** 两次渲染之间新出现的状态转成播报文字；没有新状态时为空串。 */
function describeChange(before: SurfaceFlags, after: SurfaceFlags): string {
  if (after.revoked && !before.revoked) {
    return '访问已撤回，卡片内容不再可用';
  }
  const messages: string[] = [];
  if (after.status !== before.status && after.status !== 'open') {
    messages.push(`卡片${STATUS_LABEL[after.status] ?? after.status}`);
  }
  if (after.conflict !== before.conflict) {
    messages.push(after.conflict ? '检测到版本冲突，请选择重新应用或舍弃本地修改' : '冲突已解决');
  }
  if (after.saving && !before.saving) {
    messages.push('正在保存修改');
  }
  if (after.unsaved !== before.unsaved || (before.saving && !after.saving && after.unsaved)) {
    messages.push(after.unsaved ? '有未保存的修改' : '修改已保存');
  }
  // 预检的提示只在没有待保存修改时才有意义：编辑本身就会让旧预检失效。
  if (!after.unsaved && after.stale && (before.unsaved || !before.stale)) {
    messages.push('预检已过期，提交前需要重新预检');
  } else if (!after.unsaved && !after.stale && before.stale && !before.unsaved) {
    messages.push('预检已更新');
  }
  return messages.join('。');
}

interface Announcement {
  /** 每次播报加一：相同文字再播一次也要换成新节点，读屏器才会重新朗读。 */
  seq: number;
  text: string;
}

/** 播报区的内容与写入入口：控制器状态变化和渲染器的 ctx.announce 都写到这里。 */
function useLiveRegion(flags: SurfaceFlags): readonly [Announcement, (message: string) => void] {
  const [announcement, setAnnouncement] = useState<Announcement>({ seq: 0, text: '' });
  const seen = useRef<SurfaceFlags | null>(null);
  const stateKey = JSON.stringify(flags);
  useEffect(() => {
    const before = seen.current;
    seen.current = flags;
    // 挂载时的初始状态不播报。
    const message = before === null ? '' : describeChange(before, flags);
    if (message !== '') {
      setAnnouncement((last) => ({ seq: last.seq + 1, text: message }));
    }
  }, [stateKey]);
  const announce = useCallback(
    (message: string) => setAnnouncement((last) => ({ seq: last.seq + 1, text: message })),
    [],
  );
  return [announcement, announce];
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
/** 转义分隔符与特殊字符，避免不同的协议 ID 归一成相同的 HTML ID。 */
const idToken = (value: string): string => value.replace(/[^A-Za-z0-9-]/g, (char) => `_${char.charCodeAt(0).toString(16)}_`);
const NO_ANCESTORS: ReadonlySet<string> = new Set();

/** 组件索引：只收通过协议固定属性基线的组件；重复 ID 取第一个，与「唯一根、单父」的校验方向一致。 */
function indexComponents(view: View): Map<string, Component> {
  const index = new Map<string, Component>();
  for (const candidate of view.components ?? []) {
    if (isComponent(candidate) && !index.has(candidate.id)) {
      index.set(candidate.id, candidate);
    }
  }
  return index;
}

interface NodeProps {
  component: Component;
  index: Map<string, Component>;
  /** 从根到本节点的 ID 路径，用来在成环时停下。 */
  ancestors: ReadonlySet<string>;
  base: RendererContext;
  /** 本人不可写的组件拿到的 emit：拒绝写意图。 */
  emitReadOnly: RendererContext['emit'];
}

function ComponentNode({ component, index, ancestors, base, emitReadOnly }: NodeProps): ReactElement {
  const path = new Set(ancestors).add(component.id);
  const editable = isUserWritable(component);
  const ctx: RendererContext = {
    ...base,
    idPrefix: `${base.idPrefix}-${idToken(component.id)}`,
    // 只读回退不能借意图触发保存、还原或释放：它拿到的 emit 拒绝写意图。
    emit: editable ? base.emit : emitReadOnly,
  };
  return (
    <div className="iui-node" data-iui-id={component.id}>
      {renderComponent(component, ctx, editable)}
      {component.children?.map((childId) => {
        const child = index.get(childId);
        // 悬空引用、基线不通过或成环：这个位置落成安全文本，不再下钻。
        return child === undefined || path.has(childId) ? (
          <Unknown key={childId} text="无法显示的内容" />
        ) : (
          <ComponentNode key={child.id} component={child} index={index} ancestors={path} base={base} emitReadOnly={emitReadOnly} />
        );
      })}
    </div>
  );
}

function Tree({ view, base, emitReadOnly }: { view: View; base: RendererContext; emitReadOnly: RendererContext['emit'] }): ReactElement {
  const index = useMemo(() => indexComponents(view), [view]);
  const root = index.get(view.root ?? '');
  if (root === undefined) {
    return <Unknown text="无法显示的内容" />;
  }
  // 根节点也按组件 ID 建立身份：根 ID 换了就是另一张内容，不沿用旧 DOM 与旧控件值。
  return <ComponentNode key={root.id} component={root} index={index} ancestors={NO_ANCESTORS} base={base} emitReadOnly={emitReadOnly} />;
}

/** 安全摘要：只含标题、摘要文字与状态，不含任何组件内容。 */
function Summary({ title, summary, status, titled }: { title: string; summary: string; status: string; titled: boolean }): ReactElement {
  return (
    <div className="iui-surface__summary">
      <div className="iui-surface__summary-head">
        {titled ? <h2 className="iui-surface__summary-title">{title}</h2> : null}
        <span className="iui-surface__status">{status}</span>
      </div>
      {summary === '' ? null : <p className="iui-surface__summary-text">{summary}</p>}
    </div>
  );
}

export function SurfaceView({ controller, mode, theme = defaultTheme, onLocalIntent }: SurfaceViewProps): ReactElement {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const unsubscribe = controller.subscribe(refresh);
    // 追赶首次渲染或换卡后、订阅建立前已发生的更新。每次通知都刷新，亦覆盖仅变动输入法状态的更新。
    refresh();
    return unsubscribe;
  }, [controller]);
  const snapshot = controller.snapshot;
  const flags = readFlags(controller, snapshot);
  const state = useMemo(() => projectState(controller), [controller]);

  const title = textOf(snapshot.title);
  const surfaceId = textOf(snapshot.surfaceId);
  const instanceId = useId();
  const [announcement, announce] = useLiveRegion(flags);
  const requestClose = useCallback(() => controller.closeView(), [controller]);
  const fullscreen = mode === 'fullscreen';
  const resolved = useMemo(
    () => resolveTheme(theme, fullscreen ? 'iui-surface--fullscreen' : 'iui-surface--inline'),
    [theme, fullscreen],
  );
  const emit = useCallback((intent: SurfaceIntent) => deliver(controller, onLocalIntent, intent), [controller, onLocalIntent]);
  const emitReadOnly = useCallback(
    (intent: SurfaceIntent) => (isWriteIntent(intent) ? refusedIntent(intent) : emit(intent)),
    [emit],
  );

  // 已撤权或状态非 open：只留安全摘要，不渲染组件树，也就没有任何可编辑控件。
  const readonly = flags.revoked || flags.status !== 'open';
  const base: RendererContext = {
    state,
    emit,
    mode,
    theme: resolved,
    idPrefix: `iui-${idToken(instanceId)}`,
    announce,
  };
  const content = (
    <>
      <div className="iui-surface__body">
        {readonly ? (
          <Summary
            title={title}
            summary={textOf(snapshot.summary)}
            status={flags.revoked ? REVOKED_LABEL : (STATUS_LABEL[flags.status] ?? '')}
            titled={!fullscreen}
          />
        ) : (
          <Tree view={snapshot.view} base={base} emitReadOnly={emitReadOnly} />
        )}
      </div>
      <div className="iui-surface__live" aria-live="polite">
        <span key={announcement.seq}>{announcement.text}</span>
      </div>
    </>
  );

  if (fullscreen) {
    return (
      <Overlay key={surfaceId} className={resolved.className} style={resolved.style} title={title} onClose={requestClose}>
        {content}
      </Overlay>
    );
  }
  return (
    <div className={resolved.className} style={resolved.style} data-iui-surface={surfaceId}>
      {content}
    </div>
  );
}
