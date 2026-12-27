/**
 * @iui/protocol 公共导出。
 *
 * 类型、校验器、错误码表与来源登记都在这里统一出口，TS 两端与 Go 契约向量共用。
 */
export type { IUIError, IUIErrorCode, Result } from './errors.js';
export { IUI_ERRORS, fromStudioError, toStudioError } from './errors.js';

export { CanonicalizationError, canonicalize, parseStrictJSON } from './canonical.js';

export { sha256Hex } from './sha256.js';

export type {
  ActionDescriptor,
  ActionId,
  ActionKind,
  ActionRequest,
  ActionSource,
  Capabilities,
  Change,
  Component,
  ComponentTreeShape,
  ComponentType,
  Confirmation,
  DataType,
  DispatchIntent,
  FieldDeclaration,
  FieldMeta,
  FileRef,
  HostEvent,
  HostPort,
  InlineView,
  Intent,
  Issue,
  Limits,
  Mutation,
  MutationId,
  OperationId,
  OperationStatus,
  PresentIntent,
  Receipt,
  Scope,
  SourceRef,
  SurfaceId,
  SurfaceSnapshot,
  SurfaceStatus,
  TemplateRef,
  TemplateView,
  ToolIntent,
  UpdateIntent,
  CloseIntent,
  ValidationState,
  View,
  ViewDeclarations,
  ViewMode,
  Writable,
} from './validate.js';

export {
  COMPONENT_TYPES,
  DEFAULT_LIMITS,
  aiWritablePaths,
  userWritablePaths,
  validateChanges,
  validateConfirmation,
  validateIntent,
  validateIntentText,
  validatePresentFormTypes,
  validateSnapshot,
} from './validate.js';

export type {
  ExpandedSource,
  IssueSourceInput,
  ResolveSourceContext,
  SourceRegistry,
  SourceSnapshot,
  TemplateDefinition,
} from './source.js';

export { createSourceRegistry, expand, issueSourceRef, resolveSource } from './source.js';
