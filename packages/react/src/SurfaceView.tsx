/**
 * 交互卡片外壳。
 *
 * 外壳是唯一持有控制器的地方：它订阅控制器、为每个节点生成获准切片并按授权代次发放意图回调、
 * 按唯一根渲染组件树、把状态变化播报给读屏器。已撤权或状态非 open 时收成安全摘要，不渲染任何可编辑控件。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';
import type { ActionClient, SurfaceController } from '@iui/core';
import type { Component, SurfaceSnapshot, SurfaceStatus, View, ViewMode } from '@iui/protocol';
import {
  HumanTouchedContext,
  Unknown,
  createSlicer,
  declarationOf,
  forgetRefusedInputs,
  isComponent,
  isUserWritable,
  refusedIntent,
  renderComponent,
  writableAddresses,
  type CardScalars,
  type FieldIntent,
  type NodeData,
  type RendererContext,
  type RendererState,
  type Slicer,
  type SurfaceIntent,
} from './catalog.js';
import { Overlay } from './Overlay.js';
import { ActionOutletContext, ActionOutletView, useActionOutlet } from './ActionOutlet.js';
import { CompositionOwnershipContext, type CompositionOwnership } from './renderers/shared.js';
import { defaultTheme, type Theme } from './theme.js';

export interface SurfaceViewProps {
  controller: SurfaceController;
  mode: ViewMode;
  theme?: Theme;
  /** 本地动作意图的出口；宿主未提供时意图无处可去，直接丢弃。 */
  onLocalIntent?: (actionId: string, payload?: unknown) => unknown;
  /** agent/tool 动作的统一出口；未注入时动作显示为不可用。 */
  actionClient?: ActionClient;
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

// ---------- 组件索引 ----------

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

/** 按位置在视图上找到仍可达的节点：从根沿 children 逐段核对。 */
function reach(view: View, index: Map<string, Component>, position: readonly string[]): Component | undefined {
  const [rootId, ...below] = position;
  if (rootId === undefined || view.root !== rootId) {
    return undefined;
  }
  let node = index.get(rootId);
  for (const id of below) {
    if (node === undefined || node.children?.includes(id) !== true) {
      return undefined;
    }
    node = index.get(id);
  }
  return node;
}

// ---------- 授权代次 ----------

/**
 * 回调交出时领取的凭据：所属节点位置、当时的声明，以及当时的卡片级与节点级代次。
 * 两级代次都与账本一致才有效。
 */
interface Epoch {
  readonly position: readonly string[];
  readonly key: string;
  /** 交出时该节点的声明。 */
  readonly print: string;
  readonly card: number;
  readonly node: number;
}

interface NodeRecord {
  readonly position: readonly string[];
  key: string;
  print: string;
  epoch: number;
}

/**
 * 授权代次账本：外壳每次真实挂载一本。每个节点位置一个计数，卡片再有一个计数；
 * 任何让旧回调失效的事件都让相应计数加一，计数只增不减，所以旧回调不会在状态恢复后复活。
 */
interface EpochLedger {
  /** 渲染某节点时登记它的声明并领取当前代次；声明与登记不符就换一代。 */
  touch(position: readonly string[], component: Component): Epoch;
  /** 每次控制器通知都核对：卡片是否仍可编辑、已登记的节点是否换了声明或已不可达。 */
  observe(controller: SurfaceController): void;
  valid(epoch: Epoch): boolean;
  /** 让此前交出的全部回调永久作废：全屏关闭、模式切换。 */
  revokeAll(): void;
}

/** 节点已不在树上的声明指纹。 */
const GONE = '\u0000';

function createEpochs(): EpochLedger {
  const records = new Map<string, NodeRecord>();
  let card = 0;
  let editable: boolean | null = null;
  const sync = (record: NodeRecord, print: string): number => {
    if (record.print !== print) {
      record.print = print;
      record.epoch += 1;
    }
    return record.epoch;
  };
  return {
    touch(position, component) {
      const key = position.join('/');
      let record = records.get(key);
      if (record === undefined) {
        record = { position, key, print: GONE, epoch: 0 };
        records.set(key, record);
      }
      const print = declarationOf(component);
      return { position, key, print, card, node: sync(record, print) };
    },
    observe(controller) {
      const snapshot = controller.snapshot;
      const now = snapshot.status === 'open' && !controller.revoked && controller.conflict === null;
      // 离开可编辑状态与重新回到可编辑状态各换一代：离开之前交出的回调不因恢复而复活。
      if (editable === null) {
        editable = now;
      } else if (editable !== now) {
        editable = now;
        card += 1;
      }
      const view = snapshot.view;
      const index = indexComponents(view);
      for (const record of records.values()) {
        const node = reach(view, index, record.position);
        sync(record, node === undefined ? GONE : declarationOf(node));
      }
    },
    valid(epoch) {
      return epoch.card === card && records.get(epoch.key)?.epoch === epoch.node;
    },
    revokeAll() {
      card += 1;
    },
  };
}

// ---------- 意图发送者 ----------

interface Senders {
  /** 复核代次、发送者与意图后，才把意图交给控制器或宿主。 */
  send(epoch: Epoch, intent: SurfaceIntent): unknown;
  setLocal(handler: SurfaceViewProps['onLocalIntent']): void;
  setAction(handler: ((actionId: string, payload?: Record<string, unknown>) => void) | undefined): void;
  /** 挂载效应建立后才开始接受意图；换控制器或卸载后作废，此前交出去的回调一律拒绝。 */
  open(): void;
  close(): void;
}

/** 已确认地址在本节点的可写范围之内：把地址意图交给控制器，结果原样返回。 */
function deliverField(controller: SurfaceController, intent: FieldIntent): unknown {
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
  }
}

/** 一个控制器对应一组发送者：每次挂载单独绑定，交出去的每个 emit 都回到这里复核。 */
function createSenders(controller: SurfaceController, epochs: EpochLedger): Senders {
  let onLocalIntent: SurfaceViewProps['onLocalIntent'];
  let onAction: ((actionId: string, payload?: Record<string, unknown>) => void) | undefined;
  let open = true;
  return {
    send(epoch, intent) {
      if (!open || !epochs.valid(epoch)) {
        return refusedIntent(intent);
      }
      const snapshot = controller.snapshot;
      // 可达节点与声明：位置上的节点仍是回调交出时的那个声明。
      const node = reach(snapshot.view, indexComponents(snapshot.view), epoch.position);
      if (node === undefined || declarationOf(node) !== epoch.print) {
        return refusedIntent(intent);
      }
      // 当前状态：与控制器的编辑门禁同向。组字类意图不在这里拦：控制器靠它们维护组字状态，
      // 外壳拦下 composition-end 会让字段在冲突消失之后仍被当作组字中，之后的编辑全被吞掉；
      // 是否接受这次写入由控制器自己的门禁决定。
      const composing = intent.type === 'composition-start' || intent.type === 'composition-update' || intent.type === 'composition-end';
      if (intent.type === 'action') {
        const effective = snapshot.actions.find((action) => action.id === intent.actionId);
        const requested = Array.isArray(snapshot.view.actions) && snapshot.view.actions.some((action) => action.id === intent.actionId && action.kind === effective?.kind);
        if (node.actionId !== intent.actionId || !requested || effective === undefined || !effective.executable) return refusedIntent(intent);
        if (effective.kind === 'local') {
          if (controller.revoked || snapshot.status !== 'open' || controller.conflict !== null) return refusedIntent(intent);
          return onLocalIntent?.(intent.actionId, intent.payload);
        }
        onAction?.(intent.actionId, intent.payload);
        return undefined;
      }
      if (!composing && (controller.revoked || snapshot.status !== 'open' || controller.conflict !== null)) {
        return refusedIntent(intent);
      }
      if (intent.type === 'local-action') {
        // 只有节点声明的动作，且申请与有效描述符都是 local、可执行，才交给宿主；最终白名单在宿主。
        const requested =
          Array.isArray(snapshot.view.actions) &&
          snapshot.view.actions.some((action) => action.id === intent.actionId && action.kind === 'local');
        const effective = snapshot.actions.some(
          (action) => action.id === intent.actionId && action.kind === 'local' && action.executable,
        );
        return node.actionId !== undefined && intent.actionId === node.actionId && requested && effective
          ? onLocalIntent?.(intent.actionId, intent.payload)
          : undefined;
      }
      // 当前声明、当前数据与当前权限下的可写地址：意图的地址必须落在其中。
      if (!writableAddresses(node, snapshot.view, controller.data).has(intent.path)) {
        return refusedIntent(intent);
      }
      return deliverField(controller, intent);
    },
    setLocal(handler) {
      onLocalIntent = handler;
    },
    setAction(handler) {
      onAction = handler;
    },
    open() {
      open = true;
    },
    close() {
      open = false;
    },
  };
}

// ---------- 组件树 ----------

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
/** 转义分隔符与特殊字符，避免不同的协议 ID 归一成相同的 HTML ID。 */
const idToken = (value: string): string => value.replace(/[^A-Za-z0-9-]/g, (char) => `_${char.charCodeAt(0).toString(16)}_`);
const NO_ANCESTORS: ReadonlySet<string> = new Set();

type Composition = RendererState['composing'];

/** 一次挂载内各节点共享的装配信息。 */
interface Frame {
  mode: ViewMode;
  theme: Theme;
  idPrefix: string;
  announce(message: string): void;
  card: CardScalars;
  /** 卡片上正在输入法组合的地址与文字；只有地址落在自己切片里的节点才拿得到。 */
  composition: Composition;
  /** 卡片标识：渲染器按卡暂存自己的临时状态。 */
  surfaceId: string;
  slicer: Slicer;
  senders: Senders;
  epochs: EpochLedger;
}

/** 输入法文字只属于切片里有这个地址的节点。 */
function sliceHasPath(slice: NodeData, path: string): boolean {
  if (slice.kind === 'value') {
    return slice.address.path === path;
  }
  return slice.kind === 'form' && slice.addresses.some((address) => address.path === path);
}

/** 本节点的状态：卡片级标量、自己的切片，以及自己地址上的输入法文字。 */
function nodeState(slice: NodeData, card: CardScalars, composition: Composition): RendererState {
  return Object.freeze({
    card,
    data: slice,
    composing: composition !== null && sliceHasPath(slice, composition.path) ? composition : null,
  });
}

interface NodeProps {
  component: Component;
  index: Map<string, Component>;
  /** 从根到本节点的 ID 路径，用来在成环时停下。 */
  ancestors: ReadonlySet<string>;
  /** 从根到本节点的位置：发送意图时据此找回当前树上的节点，也是授权代次的键。 */
  position: readonly string[];
  frame: Frame;
}

/** 列宽权重：各列都是正数才生效；不合法的声明不改变默认等宽布局。 */
function gridStyle(component: Component): CSSProperties | undefined {
  if (component.type !== 'Grid') return undefined;
  const widths = component.widths;
  if (!Array.isArray(widths) || widths.length === 0) return undefined;
  if (!widths.every((weight) => typeof weight === 'number' && Number.isFinite(weight) && weight > 0)) return undefined;
  const columns = typeof component.columns === 'number' ? component.columns : widths.length;
  if (widths.length !== columns) return undefined;
  return { gridTemplateColumns: (widths as number[]).map((weight) => `minmax(0, ${weight}fr)`).join(' ') };
}

function ComponentNode({ component, index, ancestors, position, frame }: NodeProps): ReactElement | null {
  // 组件声明了只在别的模式显示的，当前模式下整棵子树都不渲染。
  const showIn = component.showIn;
  if (Array.isArray(showIn) && showIn.length > 0 && !showIn.includes(frame.mode)) {
    return null;
  }
  const path = new Set(ancestors).add(component.id);
  const editable = isUserWritable(component);
  // 本次渲染为这个节点发放的回调绑定当前授权代次；代次一换，之前交出的回调即作废。
  const epoch = frame.epochs.touch(position, component);
  const ctx: RendererContext = {
    state: nodeState(frame.slicer(component), frame.card, frame.composition),
    // 只读回退不能借意图改动任何东西：它拿到的 emit 一律拒绝。
    emit: editable ? (intent) => frame.senders.send(epoch, intent) : refusedIntent,
    mode: frame.mode,
    theme: frame.theme,
    idPrefix: `${frame.idPrefix}-${idToken(component.id)}`,
    surfaceId: frame.surfaceId,
    announce: frame.announce,
  };
  return (
    <div className="iui-node" data-iui-id={component.id} style={gridStyle(component)}>
      {renderComponent(component, ctx, editable)}
      {component.children?.map((childId) => {
        const child = index.get(childId);
        // 悬空引用、基线不通过或成环：这个位置落成安全文本，不再下钻。
        return child === undefined || path.has(childId) ? (
          <Unknown key={childId} text="无法显示的内容" />
        ) : (
          <ComponentNode
            key={child.id}
            component={child}
            index={index}
            ancestors={path}
            position={[...position, child.id]}
            frame={frame}
          />
        );
      })}
    </div>
  );
}

function Tree({ view, frame }: { view: View; frame: Frame }): ReactElement {
  const index = useMemo(() => indexComponents(view), [view]);
  const root = index.get(view.root ?? '');
  if (root === undefined) {
    return <Unknown text="无法显示的内容" />;
  }
  // 根节点也按组件 ID 建立身份：根 ID 换了就是另一张内容，不沿用旧 DOM 与旧控件值。
  return <ComponentNode key={root.id} component={root} index={index} ancestors={NO_ANCESTORS} position={[root.id]} frame={frame} />;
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

export function SurfaceView({ controller, mode, theme = defaultTheme, onLocalIntent, actionClient }: SurfaceViewProps): ReactElement {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  // 授权代次按真实挂载记账；意图发送者再按控制器绑定：换控制器得到新的一组，旧的随之作废。
  const epochs = useMemo(createEpochs, []);
  const senders = useMemo(() => createSenders(controller, epochs), [controller, epochs]);
  const actionOutlet = useActionOutlet(controller, actionClient);
  const seenMode = useRef(mode);
  if (seenMode.current !== mode) {
    // 模式切换等于一次全屏收起或展开：切换前交出的回调作废。
    seenMode.current = mode;
    epochs.revokeAll();
  }

  useLayoutEffect(() => {
    const unsubscribe = controller.subscribe(() => {
      // 每次通知都核对授权与声明：一批同步通知里的往返也被逐次记账，旧回调不会因恢复而复活。
      epochs.observe(controller);
      refresh();
    });
    // 追赶上订阅建立前已发生的变化，并补一次渲染。
    epochs.observe(controller);
    refresh();
    return unsubscribe;
  }, [controller, epochs]);
  useLayoutEffect(() => senders.setLocal(onLocalIntent), [senders, onLocalIntent]);
  useLayoutEffect(() => senders.setAction(actionOutlet.hub.trigger), [senders, actionOutlet.hub.trigger]);
  useLayoutEffect(() => {
    senders.open();
    return () => senders.close();
  }, [senders]);

  const snapshot = controller.snapshot;
  const flags = readFlags(controller, snapshot);
  const title = textOf(snapshot.title);
  const surfaceId = textOf(snapshot.surfaceId);
  const instanceId = useId();
  // 撤权：渲染器按卡暂存的被拒输入一并清空，卡片不留任何私有内容。
  useEffect(() => {
    if (flags.revoked) {
      forgetRefusedInputs(surfaceId);
    }
  }, [flags.revoked, surfaceId]);
  const [announcement, announce] = useLiveRegion(flags);
  const requestClose = useCallback(() => {
    // 全屏关闭：在全屏里交出的回调随之作废。
    epochs.revokeAll();
    controller.closeView();
    // 通知宿主收起为内联视图：fullscreen 模式下外壳只渲染 Overlay，不通知宿主切回 inline 的话，
    // 弹窗消失后整张卡片也会从会话里消失。宿主未接管本地动作时由 Overlay 自己关闭。
    onLocalIntent?.('collapse');
  }, [controller, epochs, onLocalIntent]);
  // 组字归属：这次组字的主人控件。同一地址上可能同时挂着几个控件，
  // 只有主人卸载时才取消这次组字，别处的控件卸载与它无关。
  const owners = useRef(new Map<string, number>());
  const ownership = useMemo<CompositionOwnership>(
    () => ({
      claim(path, owner) {
        owners.current.set(path, owner);
      },
      release(path, owner) {
        if (owners.current.get(path) !== owner) {
          return;
        }
        owners.current.delete(path);
        // 编辑器不在树上就没有 composition-end：取消这次组字，
        // 控制器不再把该地址当作组字中；取消不写入任何文字，已确认的草稿不动。
        controller.cancelComposition(path);
      },
    }),
    [controller],
  );
  const fullscreen = mode === 'fullscreen';
  const resolved = useMemo(
    () => resolveTheme(theme, fullscreen ? 'iui-surface--fullscreen' : 'iui-surface--inline'),
    [theme, fullscreen],
  );

  // 切片按当前视图与当前数据生成；视图或数据换了才重算。
  const data = controller.data;
  const slicer = useMemo(() => createSlicer(snapshot.view, data), [snapshot.view, data]);
  const composingPath = controller.composing;
  const canSubmit = controller.canSubmit;
  // 人工保护路径每轮读取一次：字段控件据此显示已改标记与还原入口。
  const humanTouched = controller.humanTouched;
  const composition: Composition =
    composingPath === null ? null : Object.freeze({ path: composingPath, text: controller.composingText ?? '' });
  const card = useMemo<CardScalars>(
    () =>
      Object.freeze({
        status: flags.status,
        revoked: flags.revoked,
        unsaved: flags.unsaved,
        canSubmit,
        validationFresh: !flags.stale,
      }),
    [flags, canSubmit],
  );

  // 已撤权或状态非 open：只留安全摘要，不渲染组件树，也就没有任何可编辑控件。
  const readonly = flags.revoked || flags.status !== 'open';
  const frame: Frame = { mode, theme: resolved, idPrefix: `iui-${idToken(instanceId)}`, surfaceId, announce, card, composition, slicer, senders, epochs };
  const content = (
    <ActionOutletContext.Provider value={actionOutlet.hub}>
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
            <Tree view={snapshot.view} frame={frame} />
          )}
        </div>
        <ActionOutletView records={actionOutlet.records} hub={actionOutlet.hub} controller={controller} />
        <div className="iui-surface__live" aria-live="polite">
          <span key={announcement.seq}>{announcement.text}</span>
        </div>
      </>
    </ActionOutletContext.Provider>
  );
  const body = (
    <CompositionOwnershipContext.Provider value={ownership}>
      <HumanTouchedContext.Provider value={humanTouched}>{content}</HumanTouchedContext.Provider>
    </CompositionOwnershipContext.Provider>
  );

  if (fullscreen) {
    return (
      <Overlay key={surfaceId} className={resolved.className} style={resolved.style} title={title} onClose={requestClose}>
        {body}
      </Overlay>
    );
  }
  return (
    <div className={resolved.className} style={resolved.style} data-iui-surface={surfaceId}>
      {body}
    </div>
  );
}
