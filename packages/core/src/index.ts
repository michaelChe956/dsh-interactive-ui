/**
 * @iui/core 公共导出。
 *
 * 根出口只发布草稿控制器的固定接口与动作、端口、操作三块的公共接口；
 * 内部归约、门禁与工具不在这里导出，需要的单元测试直接从所属模块导入。
 */
export {
  SurfaceController,
  type ConflictChoice,
  type ConflictState,
  type ControllerOptions,
  type EditReason,
  type EditResult,
  type ResetAllRequest,
  type SaveResult,
} from './controller.js';

export {
  ActionClient,
  identifyHostError,
  type ActionAvailability,
  type ActionClientOptions,
  type ExecuteOptions,
  type UnavailableReason,
} from './action-client.js';

export {
  createProviderRegistry,
  type ActionBinding,
  type ProviderContext,
  type ProviderPort,
  type ProviderRegistry,
  type ProviderResult,
  type SideEffect,
} from './ports.js';

export {
  LOCAL_ACTION_IDS,
  agentProjection,
  buildDispatchIntent,
  isLocalActionAllowed,
} from './actions.js';

export {
  nextOperationStatus,
  nextSurfaceStatus,
  operationKey,
  prepareOperation,
  requestDigest,
  summarizeItems,
  validateExecute,
  warningId,
  type ConfirmationRecord,
  type ExecutionApproval,
  type OperationEvent,
  type PreparedOperation,
  type PrepareOperationArgs,
  type SurfaceEvent,
  type ValidateExecuteArgs,
} from './operations.js';
