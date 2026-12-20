/**
 * `HostPort` 的 Studio 装配。
 *
 * 把共享渲染器需要的读、写、派发、查询与订阅能力映射到 Studio 的 REST 与 SSE 契约：
 * `load → GET S`、`save → PATCH S`、`dispatch(prepare) → POST S/prepare`、
 * `dispatch(execute) → POST S/actions`、`getOperation → GET S/operations/{id}`、
 * `subscribe → 事件适配器`、`pickFile/openFile → 材料接口`。
 *
 * 适配层不缓存整张卡片，也不持有任何令牌：鉴权与凭据始终在调用方注入的传输里。
 */
import type {
  Confirmation,
  DispatchIntent,
  FileRef,
  HostEvent,
  HostPort,
  Mutation,
  Receipt,
  SurfaceSnapshot,
} from '@iui/protocol';
import {
  createStudioSurfaceClient,
  StudioRequestError,
  type StudioSurfaceClient,
  type StudioTransport,
} from './client.js';
import {
  createStudioEventAdapter,
  type StudioEventAdapter,
  type StudioHistoryEvent,
} from './events.js';

/** 实时帧来源：宿主把自己的 SSE 客户端接进来。 */
export type StudioFrameSubscriber = (
  handler: (event: string, data: unknown) => void,
) => () => void;

/** 材料接口：宿主可注入自己的附件选择与下载实现。 */
export interface StudioMaterialsPort {
  /** 打开附件选择；返回宿主文件引用。 */
  pick(): Promise<FileRef[]>;
  /** 打开宿主文件引用。 */
  open(ref: FileRef): Promise<void>;
}

/** 装配选项。 */
export interface StudioHostPortOptions {
  /** 已鉴权的传输实现。 */
  transport: StudioTransport;
  /** 服务根地址。 */
  baseUrl: string;
  /** 会话标识。 */
  conversationId: string;
  /** 实时帧来源；缺省时订阅不投递任何事件。 */
  subscribeFrames?: StudioFrameSubscriber;
  /** 材料接口；缺省时走会话材料接口的 REST 实现。 */
  materials?: StudioMaterialsPort;
  /** 幂等键生成器。 */
  generateId?: (prefix: string) => string;
}

/** 装配出的宿主端口；`dispose` 用于会话切换时释放实时帧订阅。 */
export interface StudioHostPort extends HostPort {
  /** 释放实时帧订阅。 */
  dispose(): void;
  /** 游标失效、重连或页面聚焦后重建可见卡片锚点，并对每张可见卡片提示一次回源。 */
  replayHistory(events: readonly StudioHistoryEvent[]): void;
}

/**
 * 装配 Studio 宿主端口。
 *
 * 写请求一律不自动重发：收到失败即按原编号回源核对。
 */
export function createStudioHostPort(options: StudioHostPortOptions): StudioHostPort {
  const client: StudioSurfaceClient = createStudioSurfaceClient({
    transport: options.transport,
    baseUrl: options.baseUrl,
    conversationId: options.conversationId,
    ...(options.generateId !== undefined ? { generateId: options.generateId } : {}),
  });
  const adapter: StudioEventAdapter = createStudioEventAdapter();
  const unsubscribeFrames =
    options.subscribeFrames?.((event: string, data: unknown) => {
      adapter.onFrame(event, data);
    }) ?? null;

  const root = options.baseUrl.replace(/\/+$/, '');
  const convSegment = encodeURIComponent(options.conversationId);
  const materialsUrl = `${root}/api/v1/conversations/${convSegment}/materials`;

  /**
   * 统一的失败处理：撤权、到期、停写与待办统一终止，卡片转只读并停止事件投递。
   */
  async function guard<T>(surfaceId: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (
        error instanceof StudioRequestError &&
        (error.code === 'ACCESS_DENIED' ||
          error.code === 'SURFACE_EXPIRED' ||
          error.code === 'SURFACE_READONLY' ||
          error.code === 'OPERATION_PENDING')
      ) {
        adapter.terminate(surfaceId);
      }
      throw error;
    }
  }

  const defaultMaterials: StudioMaterialsPort = {
    async pick(): Promise<FileRef[]> {
      // 只传会话材料接口本身，不带连接器名、工具名或任何业务标识。
      const response = await options.transport({
        method: 'POST',
        url: materialsUrl,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text === '' ? undefined : JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const data =
        typeof parsed === 'object' && parsed !== null
          ? (parsed as Record<string, unknown>)['data']
          : undefined;
      const items =
        Array.isArray(data) ? data : (data as Record<string, unknown> | undefined)?.['items'];
      if (!Array.isArray(items)) {
        return [];
      }
      const refs: FileRef[] = [];
      for (const item of items) {
        if (typeof item !== 'object' || item === null) {
          continue;
        }
        const record = item as Record<string, unknown>;
        const id = record['id'];
        const name = record['name'];
        if (typeof id !== 'string' || typeof name !== 'string') {
          continue;
        }
        const ref: FileRef = { id, name };
        const mimeType = record['mime_type'] ?? record['mimeType'];
        if (typeof mimeType === 'string') {
          ref.mimeType = mimeType;
        }
        const size = record['size'];
        if (typeof size === 'number') {
          ref.size = size;
        }
        refs.push(ref);
      }
      return refs;
    },
    async open(ref: FileRef): Promise<void> {
      await options.transport({
        method: 'GET',
        url: `${materialsUrl}/${encodeURIComponent(ref.id)}/download`,
        headers: { Accept: '*/*' },
      });
    },
  };
  const materials = options.materials ?? defaultMaterials;

  async function load(id: string): Promise<SurfaceSnapshot> {
    return guard(id, async () => client.getSurface(id));
  }

  async function save(id: string, mutation: Mutation): Promise<SurfaceSnapshot> {
    return guard(id, async () => client.patchSurface(id, mutation));
  }

  async function dispatch(id: string, intent: DispatchIntent): Promise<Confirmation | Receipt> {
    return guard(id, async () => {
      if (intent.phase === 'prepare') {
        return client.prepare(id, intent);
      }
      return client.submitAction(id, intent);
    });
  }

  async function getOperation(id: string, operationId: string): Promise<Receipt> {
    return guard(id, async () => client.getOperation(id, operationId));
  }

  return {
    load,
    save,
    dispatch,
    getOperation,
    subscribe: (listener: (event: HostEvent) => void) => adapter.subscribeAll(listener),
    pickFile: () => materials.pick(),
    openFile: (ref: FileRef) => materials.open(ref),
    dispose: () => {
      unsubscribeFrames?.();
    },
    replayHistory: (events: readonly StudioHistoryEvent[]) => {
      adapter.replayHistory(events);
    },
  };
}