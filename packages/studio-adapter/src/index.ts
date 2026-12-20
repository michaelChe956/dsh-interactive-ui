/**
 * @iui/studio-adapter 公共导出。
 *
 * Harness Studio 宿主端口适配：错误映射、REST 客户端、事件适配与 HostPort 装配。
 */
export {
  isAuthFailure,
  isTerminalFailure,
  parseStudioEnvelope,
  toIUIError,
  type StudioApiError,
  type StudioEnvelope,
  type StudioFailureData,
  type StudioFailureEnvelope,
  type StudioSuccessEnvelope,
} from './errors.js';

export {
  createStudioSurfaceClient,
  readSnapshot,
  StudioRequestError,
  type StudioSurfaceClient,
  type StudioSurfaceClientOptions,
  type StudioTransport,
  type StudioTransportRequest,
  type StudioTransportResponse,
} from './client.js';

export {
  createStudioEventAdapter,
  type StudioEventAdapter,
  type StudioEventAdapterOptions,
  type StudioHistoryEvent,
} from './events.js';

export {
  createStudioHostPort,
  type StudioFrameSubscriber,
  type StudioHostPort,
  type StudioHostPortOptions,
  type StudioMaterialsPort,
} from './host-port.js';
