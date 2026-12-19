/**
 * @iui/core 公共导出。
 *
 * 草稿控制器与它的纯归约、门禁工具都在这里统一出口；宿主只依赖这一层。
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
  DEFAULT_DEBOUNCE_MS,
  RESET_ALL_TOKEN_TTL_MS,
  canonicalByteLength,
  deepClone,
  effectiveLimits,
  isAncestorPath,
  readPointer,
  valuesDiffer,
  valuesEqual,
  writePointer,
} from './catalog.js';

export {
  applyChanges,
  diffPaths,
  foldProtected,
  mergeChangeList,
  mergeChanges,
  touchedPaths,
} from './reducer.js';

export {
  batchError,
  candidateCheck,
  isValidationFresh,
  overlapError,
  structuralError,
  writableError,
  type FreshnessInput,
} from './validation.js';
