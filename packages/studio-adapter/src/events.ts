/**
 * 会话 SSE 帧到 `HostEvent` 的适配。
 *
 * 卡片按版本去重：同版本的重复通知只回调一次，版本跳跃时只回调最新的一版；
 * 操作按操作编号与状态版本独立去重，与卡片版本无关，缺收回执不会因为卡片版本相同而漏掉。
 * 游标失效、重连与页面聚焦时，宿主用 `replayHistory` 重建可见卡片的锚点并触发回源。
 */
import type { HostEvent } from '@iui/protocol';

/** 会话历史里的卡片事件；与宿主持久化事件同形。 */
export interface StudioHistoryEvent {
  /** 事件种类：`ui_surface` 为可操作卡片，`ui_receipt` 为只读回执。 */
  kind: string;
  /** 事件正文；卡片事件带 `surface_id`、`revision`、`status`、`title`，回执带 `operation_id`。 */
  body?: Record<string, unknown>;
  /** 会话序号。 */
  sequence_no?: number;
}

/** 事件适配器。 */
export interface StudioEventAdapter {
  /** 收到会话 SSE 帧时调用；非卡片事件忽略。 */
  onFrame(event: string, data: unknown): void;
  /** 订阅单张卡片的事件；退订后不再回调。 */
  subscribe(surfaceId: string, listener: (event: HostEvent) => void): () => void;
  /** 订阅全部卡片的事件；工作台用它挂载新卡。 */
  subscribeAll(listener: (event: HostEvent) => void): () => void;
  /** 游标失效或回源后重建可见卡片的锚点，并对每张可见卡片提示一次回源。 */
  replayHistory(events: readonly StudioHistoryEvent[]): void;
  /** 已见到的卡片版本；未见时为 undefined。 */
  revisionOf(surfaceId: string): number | undefined;
  /** 撤权或到期：卡片转只读，后续事件不再投递。 */
  terminate(surfaceId: string): void;
}

/** 事件适配器构造选项。 */
export interface StudioEventAdapterOptions {
  /** 回源提示：宿主收到后按卡片标识重新拉取快照。 */
  onResync?: (surfaceId: string) => void;
}

interface SurfaceState {
  surfaceId: string;
  /** 已见到的最新卡片版本。 */
  revision: number;
  /** 是否已收到关闭通知。 */
  closed: boolean;
  /** 是否已终止：卡片转只读后不再接收任何帧。 */
  terminated: boolean;
  /** 锚点序号。 */
  anchorSeq?: number;
  /** 单卡订阅者。 */
  listeners: Set<(event: HostEvent) => void>;
  /** 本轮回源是否已提示，避免同一张卡重复提示。 */
  resynced: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(source: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value !== '') {
      return value;
    }
  }
  return undefined;
}

function readNumber(source: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

/**
 * 创建事件适配器。
 *
 * 适配器自身不持有卡片内容：只记版本、关闭标记与操作状态版本，正文一律由宿主按标识回源。
 */
export function createStudioEventAdapter(
  options: StudioEventAdapterOptions = {},
): StudioEventAdapter {
  const surfaces = new Map<string, SurfaceState>();
  const operations = new Map<string, number>();
  const globalListeners = new Set<(event: HostEvent) => void>();

  function ensure(surfaceId: string): SurfaceState {
    const existing = surfaces.get(surfaceId);
    if (existing !== undefined) {
      return existing;
    }
    const created: SurfaceState = {
      surfaceId,
      revision: 0,
      closed: false,
      terminated: false,
      listeners: new Set(),
      resynced: false,
    };
    surfaces.set(surfaceId, created);
    return created;
  }

  /** 派发给单卡订阅者与全局订阅者。 */
  function dispatch(surfaceId: string, event: HostEvent): void {
    const state = surfaces.get(surfaceId);
    if (state !== undefined) {
      for (const listener of [...state.listeners]) {
        listener(event);
      }
    }
    for (const listener of [...globalListeners]) {
      listener(event);
    }
  }

  /**
   * 操作去重：同一张卡片的同一操作编号只接受更大的状态版本。
   *
   * 去重键含卡片标识，与服务端的主键 `(tenant_id, surface_id, operation_id)` 一致：
   * 不同卡片的同编号操作互不覆盖。
   */
  function acceptOperation(surfaceId: string, operationId: string, statusVersion: number): boolean {
    const key = `${surfaceId}\n${operationId}`;
    const seen = operations.get(key);
    if (seen !== undefined && statusVersion <= seen) {
      return false;
    }
    operations.set(key, statusVersion);
    return true;
  }

  function onFrame(event: string, data: unknown): void {
    const payload = isPlainObject(data) ? data : {};
    const surfaceId = readString(payload, 'surface_id', 'surfaceId');
    if (surfaceId === undefined) {
      return;
    }
    const state = ensure(surfaceId);
    if (state.terminated) {
      // 卡片已转只读：后续帧一律不再投递。
      return;
    }

    if (event === 'ui_operation') {
      const operationId = readString(payload, 'operation_id', 'operationId');
      if (operationId === undefined) {
        return;
      }
      const statusVersion = readNumber(payload, 'status_version', 'statusVersion') ?? 0;
      if (!acceptOperation(surfaceId, operationId, statusVersion)) {
        return;
      }
      const revision = readNumber(payload, 'revision') ?? 0;
      dispatch(surfaceId, { type: 'ui_operation', surfaceId, revision, operationId, statusVersion });
      return;
    }

    if (event !== 'ui_created' && event !== 'ui_updated' && event !== 'ui_closed') {
      return;
    }

    const revision = readNumber(payload, 'revision');
    const anchorSeq = readNumber(payload, 'anchor_seq', 'anchorSeq');
    if (anchorSeq !== undefined && state.anchorSeq === undefined) {
      state.anchorSeq = anchorSeq;
    }

    if (event === 'ui_closed') {
      if (state.closed) {
        return;
      }
      state.closed = true;
      if (revision !== undefined && revision > state.revision) {
        state.revision = revision;
      }
      dispatch(surfaceId, { type: 'ui_closed', surfaceId, revision: state.revision });
      return;
    }

    if (revision === undefined || revision <= state.revision) {
      // 同版本重复通知或乱序到达的旧版本：不再回调。
      return;
    }
    state.revision = revision;
    const hostEvent: HostEvent = {
      type: event === 'ui_created' ? 'ui_created' : 'ui_updated',
      surfaceId,
      revision,
    };
    if (state.anchorSeq !== undefined) {
      hostEvent.anchorSeq = state.anchorSeq;
    }
    dispatch(surfaceId, hostEvent);
  }

  function subscribe(surfaceId: string, listener: (event: HostEvent) => void): () => void {
    const state = ensure(surfaceId);
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
    };
  }

  function subscribeAll(listener: (event: HostEvent) => void): () => void {
    globalListeners.add(listener);
    return () => {
      globalListeners.delete(listener);
    };
  }

  function replayHistory(events: readonly StudioHistoryEvent[]): void {
    for (const state of surfaces.values()) {
      state.resynced = false;
    }
    for (const event of events) {
      const body = isPlainObject(event.body) ? event.body : {};
      if (event.kind === 'ui_surface') {
        const surfaceId = readString(body, 'surface_id', 'surfaceId');
        if (surfaceId === undefined) {
          continue;
        }
        const state = ensure(surfaceId);
        const revision = readNumber(body, 'revision');
        if (revision !== undefined && revision > state.revision) {
          state.revision = revision;
        }
        const status = readString(body, 'status');
        if (status === 'closed' || status === 'expired') {
          state.closed = true;
        }
        if (state.resynced || (state.listeners.size === 0 && globalListeners.size === 0)) {
          continue;
        }
        state.resynced = true;
        dispatch(surfaceId, { type: 'ui_updated', surfaceId, revision: state.revision });
        options.onResync?.(surfaceId);
        continue;
      }
      if (event.kind === 'ui_receipt') {
        const surfaceId = readString(body, 'surface_id', 'surfaceId');
        const operationId = readString(body, 'operation_id', 'operationId');
        if (surfaceId === undefined || operationId === undefined) {
          continue;
        }
        const statusVersion = readNumber(body, 'status_version', 'statusVersion') ?? 0;
        if (!acceptOperation(surfaceId, operationId, statusVersion)) {
          continue;
        }
        dispatch(surfaceId, {
          type: 'ui_operation',
          surfaceId,
          revision: readNumber(body, 'revision') ?? 0,
          operationId,
          statusVersion,
        });
      }
    }
  }

  function revisionOf(surfaceId: string): number | undefined {
    const state = surfaces.get(surfaceId);
    return state === undefined ? undefined : state.revision;
  }

  function terminate(surfaceId: string): void {
    const state = ensure(surfaceId);
    state.closed = true;
    state.terminated = true;
    state.listeners.clear();
  }

  return { onFrame, subscribe, subscribeAll, replayHistory, revisionOf, terminate };
}