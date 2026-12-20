/**
 * 会话正文节点与工具视图（浏览器半侧）。
 *
 * 节点只从载荷里拿卡片 ID、创建调用号与版本号，凭当前会话向 Host 取数；同源事件与更新结果只触发回源。
 * 卡片本身复用 @iui/react 的外壳：本地动作在这里处理（全屏开关、确认后整卡还原），
 * 普通对话动作经 ActionClient 先预览将发送的内容，确认后再执行，并显示回执状态。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { ActionClient, SurfaceController, warningId, type ResetAllRequest } from '@iui/core';
import { SurfaceView } from '@iui/react';
import type { Receipt, ViewMode } from '@iui/protocol';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
import { PortError, createHttpHostPort } from './model.js';
import { IUI_META_MARK } from '../tools.js';

type NodeProps = PropsRuntime<'conversation.chat.node', 'iui-surface'>;
type ToolRowProps = PropsRuntime<'tool.call.toolview'>;
type HostPort = ReturnType<typeof createHttpHostPort>;

const TOOL_LABELS: Readonly<Record<string, string>> = {
  ui_present: '创建交互卡片',
  ui_update: '更新交互卡片',
  ui_close: '关闭交互卡片',
};

const RECEIPT_LABELS: Readonly<Record<Receipt['status'], string>> = {
  pending: '已受理，处理中',
  succeeded: '已完成',
  partial: '部分生效',
  failed: '未成功',
  unknown: '结果待核对',
};

const ROW_STYLE: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', fontSize: 13 };
const BUTTON_STYLE: CSSProperties = { fontSize: 12, padding: '2px 10px', borderRadius: 8, cursor: 'pointer' };

/** 滚动到会话正文里的某张卡片。 */
export function locateSurface(surfaceId: string): boolean {
  const target = document.querySelector(`[data-iui-surface="${CSS.escape(surfaceId)}"]`);
  if (target === null) return false;
  target.scrollIntoView({ block: 'center' });
  return true;
}

/** 工具结果里宿主写入的卡片定位信息；不是结果块、失败结果或形状不对时为 null。 */
function resultMetaOf(block: ToolCallViewProps['block']): { surfaceId: string; kind: string } | null {
  if (block.kind !== 'tool-result' || block.isError || typeof block.meta !== 'object' || block.meta === null) return null;
  const meta = block.meta as { iui?: unknown; surfaceId?: unknown; kind?: unknown };
  if (meta.iui !== IUI_META_MARK || typeof meta.surfaceId !== 'string') return null;
  return { surfaceId: meta.surfaceId, kind: typeof meta.kind === 'string' ? meta.kind : '' };
}

/** 工具行：精简的工具摘要与定位入口；失败结果只显示失败，不提供定位。 */
export function SurfaceToolRow(props: ToolRowProps): ReactNode {
  const label = TOOL_LABELS[props.toolName] ?? '交互卡片';
  if (props.phase !== 'result') {
    return (
      <div data-iui-toolview={props.toolName} data-chat-call-id={props.callId} style={ROW_STYLE}>
        <span>{label}…</span>
      </div>
    );
  }
  const meta = resultMetaOf(props.block);
  const verb = meta?.kind === 'update' ? '已更新' : meta?.kind === 'close' ? '已关闭' : '已创建';
  return (
    <div data-iui-toolview={props.toolName} data-chat-call-id={props.callId} data-iui-result={meta === null ? 'failed' : 'ok'} style={ROW_STYLE}>
      <span>{meta === null ? `${label}：未成功` : `${label}：${verb}`}</span>
      {meta === null ? null : (
        <button type="button" style={BUTTON_STYLE} onClick={() => locateSurface(meta.surfaceId)}>
          定位
        </button>
      )}
    </div>
  );
}

interface Preview {
  readonly actionId: string;
  readonly confirmationRef: string;
  readonly summary: string;
  readonly acknowledgedWarningIds: string[];
}

/** 普通对话与业务动作的操作条：先预览将发送的内容，确认后执行，并显示回执状态。 */
export function ActionBar({ controller, client }: { readonly controller: SurfaceController; readonly client: ActionClient }): ReactNode {
  const store = useRef({ subscribe: (listener: () => void) => controller.subscribe(listener), get: () => controller.snapshot.revision }).current;
  useSyncExternalStore(store.subscribe, store.get);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const actions = client.list().filter((item) => item.available && item.descriptor.kind !== 'local');
  if (actions.length === 0) return null;

  const execute = async (actionId: string, confirmationRef?: string, acknowledgedWarningIds?: string[]): Promise<void> => {
    const result = await client.execute(actionId, {}, {
      operationId: client.newOperationId(),
      ...(confirmationRef === undefined ? {} : { confirmationRef }),
      ...(acknowledgedWarningIds === undefined ? {} : { acknowledgedWarningIds }),
    });
    setNotice(result.ok ? RECEIPT_LABELS[result.value.status] : result.error.message);
  };

  const prepare = async (actionId: string): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await client.prepare(actionId, {});
      if (!result.ok) {
        setNotice(result.error.message);
        return;
      }
      const confirmation = result.value;
      if (confirmation.confirmationRef === null) {
        await execute(actionId);
        return;
      }
      setPreview({
        actionId,
        confirmationRef: confirmation.confirmationRef,
        summary: confirmation.summary,
        acknowledgedWarningIds: confirmation.warnings.map(warningId),
      });
    } finally {
      setBusy(false);
    }
  };

  const confirm = (): void => {
    if (preview === null) return;
    const target = preview;
    setPreview(null);
    setBusy(true);
    void execute(target.actionId, target.confirmationRef, target.acknowledgedWarningIds).finally(() => setBusy(false));
  };

  return (
    <div data-iui-actions="" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 13 }}>
      {actions.map((item) => (
        <button key={item.descriptor.id} type="button" disabled={busy || !controller.canSubmit} style={BUTTON_STYLE} onClick={() => void prepare(item.descriptor.id)}>
          {item.descriptor.label ?? item.descriptor.id}
        </button>
      ))}
      {preview === null ? null : (
        <span data-iui-preview="" style={{ flexBasis: '100%' }}>
          将发送：{preview.summary}
          <button type="button" disabled={busy} style={{ ...BUTTON_STYLE, marginLeft: 8 }} onClick={confirm}>
            确认并发送
          </button>
          <button type="button" disabled={busy} style={{ ...BUTTON_STYLE, marginLeft: 4 }} onClick={() => setPreview(null)}>
            取消
          </button>
        </span>
      )}
      {notice === null ? null : (
        <span role="status" data-iui-notice="" style={{ flexBasis: '100%' }}>
          {notice}
        </span>
      )}
    </div>
  );
}

interface Ready {
  readonly controller: SurfaceController;
  readonly client: ActionClient;
  readonly port: HostPort;
}

type LoadState = { readonly status: 'loading' } | { readonly status: 'ready' } | { readonly status: 'failed'; readonly error: PortError };

const OVERLAY_STYLE: CSSProperties = { position: 'fixed', inset: 0, zIndex: 50, overflow: 'auto', background: 'rgba(20,28,48,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 };
const PANEL_STYLE: CSSProperties = { maxWidth: 960, width: '100%', maxHeight: '90vh', overflow: 'auto', background: '#fff', borderRadius: 12, padding: 16 };

/** 会话正文里的卡片节点。 */
export function SurfaceNodeView({ node, sessionId }: NodeProps): ReactNode {
  const { surfaceId, anchorCallId, refresh } = node.data;
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [ready, setReady] = useState<Ready | null>(null);
  const [mode, setMode] = useState<ViewMode>('inline');
  const [resetRequest, setResetRequest] = useState<ResetAllRequest | null>(null);

  useEffect(() => {
    let disposed = false;
    let created: SurfaceController | null = null;
    // 先按会话与创建调用号取回信封，再用同卡的不可变初值构造控制器
    const port = createHttpHostPort({ sessionId });
    setState({ status: 'loading' });
    setReady(null);
    port
      .envelope(surfaceId, anchorCallId)
      .then((envelope) => {
        if (disposed) return;
        created = new SurfaceController(port, envelope.snapshot, { initialData: envelope.initialData, capabilities: envelope.capabilities });
        setReady({ controller: created, client: new ActionClient({ port, controller: created }), port });
        setState({ status: 'ready' });
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setState({ status: 'failed', error: error instanceof PortError ? error : new PortError({ code: 'HOST_UNAVAILABLE', message: '卡片加载失败' }) });
      });
    return () => {
      disposed = true;
      created?.dispose();
    };
  }, [sessionId, surfaceId, anchorCallId]);

  useEffect(() => {
    // 更新结果到达或窗口重新获得焦点时回源：事件只是通知，不是权威状态
    if (ready === null) return;
    const current = ready;
    const refetch = (): void => {
      current.port.load(surfaceId).then((snapshot) => current.controller.applyRemote(snapshot)).catch(() => undefined);
    };
    refetch();
    window.addEventListener('focus', refetch);
    document.addEventListener('visibilitychange', refetch);
    return () => {
      window.removeEventListener('focus', refetch);
      document.removeEventListener('visibilitychange', refetch);
    };
    // ready 只在控制器建立时变化；refresh 每次更新结果加一
  }, [ready, surfaceId, refresh]);

  const controller = ready?.controller;
  const onLocalIntent = (actionId: string): void => {
    if (actionId === 'expand') setMode('fullscreen');
    else if (actionId === 'collapse') setMode('inline');
    else if (actionId === 'reset' && controller !== undefined) setResetRequest(controller.requestResetAll());
  };

  let body: ReactNode;
  if (state.status !== 'ready' || controller === undefined || ready === null) {
    const failed = state.status === 'failed' ? state.error : null;
    body = (
      <p data-iui-surface-state={state.status} role={failed === null ? undefined : 'status'}>
        {failed === null ? '卡片加载中…' : failed.code === 'ACCESS_DENIED' ? '这张卡片当前不可见。' : `卡片暂时无法显示：${failed.message}`}
      </p>
    );
  } else if (mode === 'fullscreen') {
    body = (
      <div data-iui-overlay="" style={OVERLAY_STYLE} onClick={(event) => { if (event.target === event.currentTarget) setMode('inline'); }}>
        <div role="dialog" aria-modal="true" style={PANEL_STYLE}>
          <SurfaceView controller={controller} mode="fullscreen" onLocalIntent={onLocalIntent} />
          <ActionBar controller={controller} client={ready.client} />
        </div>
      </div>
    );
  } else {
    body = (
      <>
        <SurfaceView controller={controller} mode="inline" onLocalIntent={onLocalIntent} />
        {resetRequest === null ? null : (
          <span data-iui-reset-prompt="" role="status" style={{ fontSize: 13 }}>
            还原 {resetRequest.count} 项修改？
            <button type="button" style={{ ...BUTTON_STYLE, marginLeft: 6 }} onClick={() => { setResetRequest(null); void controller.confirmResetAll(resetRequest); }}>
              还原
            </button>
            <button type="button" style={{ ...BUTTON_STYLE, marginLeft: 4 }} onClick={() => setResetRequest(null)}>
              取消
            </button>
          </span>
        )}
        <ActionBar controller={controller} client={ready.client} />
      </>
    );
  }
  return (
    <div data-iui-surface={surfaceId} data-iui-anchor={anchorCallId} style={{ margin: '10px 0' }}>
      {body}
    </div>
  );
}
