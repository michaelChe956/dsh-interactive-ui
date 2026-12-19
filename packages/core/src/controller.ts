/**
 * 与宿主无关的草稿控制器。
 *
 * 内嵌与全屏两个视图共用同一份草稿状态：客户端只做本地结构、可编辑性与已知预算预检，
 * 每次保存的最终授权、保护、完整预算与原子落库由宿主负责。
 * 持久化、时间与调度都经注入的端口；这里不碰 DOM、网络与文件系统。
 */
import {
  IUI_ERRORS,
  userWritablePaths,
  type Capabilities,
  type Change,
  type HostEvent,
  type HostPort,
  type IUIError,
  type IUIErrorCode,
  type Issue,
  type Mutation,
  type Receipt,
  type SurfaceId,
  type SurfaceSnapshot,
  type ValidationState,
  type View,
} from '@iui/protocol';

import {
  DEFAULT_DEBOUNCE_MS,
  RESET_ALL_TOKEN_TTL_MS,
  deepClone,
  generateMutationId,
  randomHex,
  readPointer,
  valuesDiffer,
} from './catalog.js';
import {
  applyChanges,
  diffPaths,
  foldProtected,
  mergeChangeList,
  mergeChanges,
  touchedPaths,
} from './reducer.js';
import {
  batchError,
  candidateCheck,
  isValidationFresh,
  overlapError,
  structuralError,
  writableError,
} from './validation.js';

/** 控制器构造选项。 */
export interface ControllerOptions {
  /** 必填：同卡获准的不可变初值。 */
  initialData: Record<string, unknown>;
  /** 可选：宿主给的受信能力；有它时发批前复验完整快照与规范字节预算。 */
  capabilities?: Capabilities;
  /** 可选：宿主当前规则版本，用于预检新鲜度比对。 */
  currentRuleVersion?: string;
  /** 可选：时钟，默认 Date.now。 */
  now?: () => number;
  /** 可选：调度器，返回取消函数；默认 setTimeout / clearTimeout。 */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** 可选：合并保存窗口，默认 500 毫秒。 */
  debounceMs?: number;
}

/** 编辑被拒的原因。 */
export type EditReason = 'read-only' | 'invalid' | 'composing' | 'conflict';

/** 编辑结果。 */
export interface EditResult {
  ok: boolean;
  changed: boolean;
  reason?: EditReason;
  error?: IUIError;
}

/** 保存结果。 */
export interface SaveResult {
  ok: boolean;
  error?: IUIError;
}

/** 全量还原的确认凭据。 */
export interface ResetAllRequest {
  token: string;
  count: number;
  revision: number;
  generation: number;
}

/** 冲突状态。 */
export interface ConflictState {
  /** 远端权威快照；拉取失败时为 null。 */
  remote: SurfaceSnapshot | null;
  /** 两侧取值不同的路径。 */
  paths: Array<{ path: string; local: unknown; remote: unknown }>;
  /** 重新应用时的逐条错误。 */
  errors: IUIError[];
}

/** 冲突处理方式。 */
export type ConflictChoice = 'reapply' | 'discard';

/** 一批在途差量。 */
interface InFlightBatch {
  kind: 'batch' | 'resetAll';
  baseRevision: number;
  mutationId: string;
  changes: Change[];
  /** 全量还原发起时的旧差量：确认成功前不删除，失败时恢复。 */
  pendingBefore: Change[];
  outcome: 'pending' | 'unknown';
  promise: Promise<SaveResult>;
}

/** 结果不明的错误码：批保持冻结，不自动重试。 */
const UNKNOWN_OUTCOME_CODES: Record<string, true> = {
  HOST_UNAVAILABLE: true,
  TIMEOUT: true,
  OUTCOME_UNKNOWN: true,
};

function makeError(code: IUIErrorCode, message: string, path?: string): IUIError {
  const error: IUIError = { code, message };
  if (path !== undefined) {
    error.path = path;
  }
  return error;
}

function isIUIError(value: unknown): value is IUIError {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<IUIError>;
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

/** 把宿主抛出的原因归一成协议错误；不认识的原因按结果不明处理。 */
function toIUIError(cause: unknown): IUIError {
  if (isIUIError(cause)) {
    return cause;
  }
  return makeError(
    'HOST_UNAVAILABLE',
    cause instanceof Error ? cause.message : '宿主调用失败，结果不明',
  );
}

function isTerminal(error: IUIError): boolean {
  return error.code === 'ACCESS_DENIED' || error.code === 'SURFACE_EXPIRED';
}

function isUnknownOutcome(error: IUIError): boolean {
  if (UNKNOWN_OUTCOME_CODES[error.code] === true) {
    return true;
  }
  return !(error.code in IUI_ERRORS);
}

/** 冲突错误里可能带宿主当前快照；带了就直接用，省一次回源。 */
function snapshotFromError(error: IUIError): SurfaceSnapshot | null {
  const data = error.data;
  if (data === undefined) {
    return null;
  }
  for (const key of ['snapshot', 'remote', 'current']) {
    const value = data[key];
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as SurfaceSnapshot).surfaceId === 'string' &&
      typeof (value as SurfaceSnapshot).revision === 'number'
    ) {
      return value as SurfaceSnapshot;
    }
  }
  return null;
}

/** 宿主无关的草稿控制器。 */
export class SurfaceController {
  /** 本卡标识。 */
  readonly surfaceId: SurfaceId;

  private readonly port: HostPort;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  private readonly debounceMs: number;
  private readonly capabilities: Capabilities | undefined;
  private readonly currentRuleVersion: string | undefined;

  private initial: Record<string, unknown>;
  private savedSnapshot: SurfaceSnapshot;
  private view: View;
  private protectedBase: string[];
  private queue: Change[] = [];
  private inFlightBatch: InFlightBatch | null = null;
  private editGeneration = 0;
  private validation: ValidationState | null = null;
  private validationGeneration = 0;
  private knownRevision: number;
  private conflictState: ConflictState | null = null;
  private compositionPath: string | null = null;
  private compositionText: string | null = null;
  private readonly receipts = new Map<string, Receipt>();
  private revokedFlag = false;
  private timer: (() => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private disposedFlag = false;
  private readonly resetTokens = new Map<string, number>();
  private workingCache: Record<string, unknown> | null = null;

  constructor(port: HostPort, snapshot: SurfaceSnapshot, options: ControllerOptions) {
    if (options === undefined || options === null || options.initialData === undefined) {
      throw new Error('SurfaceController 必须注入同卡获准的不可变初值 initialData');
    }
    this.port = port;
    this.now = options.now ?? Date.now;
    this.schedule =
      options.schedule ??
      ((fn: () => void, ms: number) => {
        const handle = setTimeout(fn, ms);
        return () => {
          clearTimeout(handle);
        };
      });
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.capabilities = options.capabilities;
    this.currentRuleVersion = options.currentRuleVersion;
    this.initial = deepClone(options.initialData);
    this.savedSnapshot = deepClone(snapshot);
    this.view = deepClone(snapshot.view);
    this.protectedBase = [...(snapshot.protected ?? [])];
    this.knownRevision = snapshot.revision;
    this.validation = snapshot.validation ?? null;
    this.validationGeneration = 0;
    for (const receipt of snapshot.receipts ?? []) {
      this.mergeReceipt(receipt);
    }
    this.surfaceId = snapshot.surfaceId;
    this.unsubscribe = port.subscribe((event) => {
      this.onHostEvent(event);
    });
  }

  /** 最近一次宿主确认的快照（只读）。 */
  get snapshot(): SurfaceSnapshot {
    return deepClone(this.savedSnapshot);
  }

  /** 工作数据：已保存值叠加在途批与待发队列。 */
  get data(): Readonly<Record<string, unknown>> {
    if (this.revokedFlag) {
      return {};
    }
    return deepClone(this.workingData());
  }

  /** 尚未发送的差量。 */
  get pending(): readonly Change[] {
    if (this.revokedFlag) {
      return [];
    }
    return deepClone(this.queue);
  }

  /** 已发送、未结清的一批。 */
  get inFlight(): Change[] | null {
    if (this.revokedFlag || this.inFlightBatch === null) {
      return null;
    }
    return deepClone(this.inFlightBatch.changes);
  }

  /** 有未获宿主确认的修改。 */
  get unsaved(): boolean {
    if (this.revokedFlag) {
      return false;
    }
    return this.queue.length > 0 || this.inFlightBatch !== null;
  }

  /** 本地编辑代次，每次本地变化加一。 */
  get generation(): number {
    return this.editGeneration;
  }

  /** 已撤权或到期，私有内容已清空。 */
  get revoked(): boolean {
    return this.revokedFlag;
  }

  /** 是否可以提交。 */
  get canSubmit(): boolean {
    if (this.revokedFlag) {
      return false;
    }
    if (this.savedSnapshot.status !== 'open') {
      return false;
    }
    if (this.unsaved) {
      return false;
    }
    if (this.inFlightBatch !== null) {
      return false;
    }
    if (this.queue.length > 0) {
      return false;
    }
    if (this.conflictState !== null) {
      return false;
    }
    if (this.compositionPath !== null) {
      return false;
    }
    if (!this.validationFresh) {
      return false;
    }
    return this.issues.every((issue) => issue.severity !== 'error');
  }

  /** 已修改计数：按工作值与初值的类型化差异现算。 */
  get editedCount(): number {
    if (this.revokedFlag) {
      return 0;
    }
    const working = this.workingData();
    const candidates = new Set<string>([
      ...this.writablePaths(),
      ...this.pendingPaths(),
      ...this.protectedPaths(),
    ]);
    const counted: string[] = [];
    for (const path of candidates) {
      const current = readPointer(working, path).value;
      const original = readPointer(this.initial, path).value;
      if (valuesDiffer(current, original)) {
        counted.push(path);
      }
    }
    // 父容器与子字段不重复计数：去掉是其他计入路径祖先的那些。
    return counted.filter(
      (path) =>
        !counted.some((other) => other !== path && other.startsWith(`${path}/`)),
    ).length;
  }

  /** 当前有效预检的问题；没有有效预检时为空。 */
  get issues(): readonly Issue[] {
    if (!this.validationFresh) {
      return [];
    }
    return deepClone(this.validation?.issues ?? []);
  }

  /** 预检是否仍然新鲜。 */
  get validationFresh(): boolean {
    return isValidationFresh({
      validation: this.validation,
      saved: this.savedSnapshot,
      validationGeneration: this.validationGeneration,
      generation: this.editGeneration,
      dirty: this.queue.length > 0 || this.inFlightBatch !== null,
      conflict: this.conflictState !== null,
      now: this.now(),
      currentRuleVersion: this.currentRuleVersion,
    });
  }

  /** 未解决的冲突。 */
  get conflict(): ConflictState | null {
    if (this.revokedFlag) {
      return null;
    }
    return this.cloneConflict(this.conflictState);
  }

  /** 正在组合的路径。 */
  get composing(): string | null {
    return this.compositionPath;
  }

  /** 组合中的半段文字。 */
  get composingText(): string | null {
    return this.compositionText;
  }

  /** 人工修改保护路径。 */
  get humanTouched(): readonly string[] {
    if (this.revokedFlag) {
      return [];
    }
    return [...this.protectedPaths()];
  }

  /** 编辑一个字段。 */
  edit(path: string, value: unknown): EditResult {
    const gate = this.editGate(path);
    if (gate !== null) {
      return gate;
    }
    if (this.compositionPath === path) {
      if (typeof value === 'string') {
        this.updateComposition(path, value);
      }
      return { ok: true, changed: false, reason: 'composing' };
    }
    const change: Change = { op: 'set', path, value: deepClone(value) };
    const structural = structuralError(change, this.savedSnapshot, this.view, this.workingData());
    if (structural !== null) {
      return this.invalidResult(structural);
    }
    // 父子重叠与队列的既有差量冲突，不做静默折叠。
    const overlap = overlapError(path, this.queue);
    if (overlap !== null) {
      return this.invalidResult(overlap);
    }
    const writable = writableError(path, this.view);
    if (writable !== null) {
      return this.invalidResult(writable);
    }
    const batch = mergeChanges(this.queue, change);
    const batchIssue = batchError(batch, this.savedSnapshot);
    if (batchIssue !== null) {
      return this.invalidResult(batchIssue);
    }
    const current = readPointer(this.workingData(), path).value;
    if (!valuesDiffer(current, value)) {
      return { ok: true, changed: false };
    }
    this.queue = batch;
    this.editGeneration += 1;
    this.invalidateCache();
    this.scheduleSave();
    this.emit();
    return { ok: true, changed: true };
  }

  /** 还原一个字段到初值。 */
  reset(path: string): EditResult {
    const gate = this.editGate(path);
    if (gate !== null) {
      return gate;
    }
    const change: Change = { op: 'reset', path };
    const structural = structuralError(change, this.savedSnapshot, this.view, this.workingData());
    if (structural !== null) {
      return this.invalidResult(structural);
    }
    const overlap = overlapError(path, this.queue);
    if (overlap !== null) {
      return this.invalidResult(overlap);
    }
    const writable = writableError(path, this.view);
    if (writable !== null) {
      return this.invalidResult(writable);
    }
    const current = readPointer(this.workingData(), path).value;
    const original = readPointer(this.initial, path).value;
    const differs = valuesDiffer(current, original);
    const protectedPaths = this.protectedPaths();
    if (!differs && !protectedPaths.includes(path)) {
      return { ok: true, changed: false };
    }
    const batch = mergeChanges(this.queue, change);
    const batchIssue = batchError(batch, this.savedSnapshot);
    if (batchIssue !== null) {
      return this.invalidResult(batchIssue);
    }
    this.queue = batch;
    this.editGeneration += 1;
    this.invalidateCache();
    this.scheduleSave();
    this.emit();
    return { ok: true, changed: true };
  }

  /** 申请全量还原：只给凭据与影响条数，不写宿主。 */
  requestResetAll(): ResetAllRequest {
    const token = randomHex(16);
    this.resetTokens.set(token, this.now());
    return {
      token,
      count: this.editedCount,
      revision: this.savedSnapshot.revision,
      generation: this.editGeneration,
    };
  }

  /** 确认全量还原：只发一笔 resetAll。 */
  async confirmResetAll(request: ResetAllRequest): Promise<SaveResult> {
    if (this.disposedFlag) {
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放') };
    }
    if (this.revokedFlag) {
      return { ok: false, error: this.lockedError() };
    }
    const issuedAt = this.resetTokens.get(request.token);
    if (issuedAt === undefined) {
      return {
        ok: false,
        error: makeError('CONFIRMATION_STALE', '确认凭据不是本控制器签发的或已被使用'),
      };
    }
    if (this.now() - issuedAt >= RESET_ALL_TOKEN_TTL_MS) {
      this.resetTokens.delete(request.token);
      return { ok: false, error: makeError('CONFIRMATION_STALE', '确认凭据已过期') };
    }
    // 凭据一次性：后续任何拒绝都不再复用。
    this.resetTokens.delete(request.token);
    if (this.inFlightBatch !== null) {
      await this.inFlightBatch.promise;
    }
    if (this.disposedFlag) {
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放') };
    }
    if (this.revokedFlag) {
      return { ok: false, error: this.lockedError() };
    }
    if (this.savedSnapshot.revision !== request.revision || this.editGeneration !== request.generation) {
      return {
        ok: false,
        error: makeError('CONFIRMATION_STALE', '卡片版本或编辑代次已变化，需要重新确认'),
      };
    }
    if (this.conflictState !== null) {
      return { ok: false, error: makeError('REVISION_CONFLICT', '存在未解决的冲突，不能全量还原') };
    }
    if (this.savedSnapshot.status !== 'open') {
      return {
        ok: false,
        error: makeError('VALIDATION_BLOCKED', `卡片状态为 ${this.savedSnapshot.status}，不可编辑`),
      };
    }
    if (this.compositionPath !== null) {
      return { ok: false, error: makeError('VALIDATION_BLOCKED', '输入法组合尚未结束') };
    }
    this.cancelTimer();
    const pendingBefore = [...this.queue];
    this.queue = [];
    const batch: InFlightBatch = {
      kind: 'resetAll',
      baseRevision: this.savedSnapshot.revision,
      mutationId: generateMutationId(),
      changes: [{ op: 'resetAll' }],
      pendingBefore,
      outcome: 'pending',
      promise: Promise.resolve({ ok: true }),
    };
    this.inFlightBatch = batch;
    this.invalidateCache();
    batch.promise = this.performSave(batch);
    this.emit();
    return batch.promise;
  }

  /** 开始输入法组合。 */
  beginComposition(path: string): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    this.compositionPath = path;
    this.compositionText = null;
    this.emit();
  }

  /** 更新组合中的半段文字：不入队、不排保存。 */
  updateComposition(path: string, text: string): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    if (this.compositionPath !== path) {
      return;
    }
    this.compositionText = text;
    this.emit();
  }

  /** 结束组合：按一次普通编辑处理。 */
  endComposition(path: string, text: string): EditResult {
    if (this.compositionPath === path) {
      this.compositionPath = null;
      this.compositionText = null;
    }
    return this.edit(path, text);
  }

  /** 失焦：该路径没有待发差量时什么都不做，有差量时也不改变合并节奏。 */
  blur(path: string): void {
    void path;
    if (this.disposedFlag) {
      return;
    }
  }

  /** 立即发送待发差量。 */
  async flush(): Promise<SaveResult> {
    if (this.disposedFlag) {
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放') };
    }
    if (this.revokedFlag) {
      return { ok: false, error: this.lockedError() };
    }
    if (this.conflictState !== null) {
      return { ok: false, error: makeError('REVISION_CONFLICT', '存在未解决的冲突，不能保存') };
    }
    if (this.savedSnapshot.status !== 'open') {
      return {
        ok: false,
        error: makeError('ACCESS_DENIED', `卡片状态为 ${this.savedSnapshot.status}，不可保存`),
      };
    }
    const existing = this.inFlightBatch;
    if (existing !== null) {
      if (existing.outcome === 'unknown') {
        return this.resendFrozen(existing);
      }
      return existing.promise;
    }
    return this.sendBatch();
  }

  /** 采用远端快照。 */
  applyRemote(snapshot: SurfaceSnapshot): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    if (snapshot.surfaceId !== this.surfaceId) {
      return;
    }
    if (snapshot.revision < this.knownRevision) {
      return;
    }
    this.knownRevision = Math.max(this.knownRevision, snapshot.revision);
    if (snapshot.revision === this.savedSnapshot.revision) {
      this.mergeReceipts(snapshot.receipts);
      this.adoptValidation(snapshot, true);
      this.emit();
      return;
    }
    if (this.inFlightBatch !== null || this.queue.length > 0) {
      this.mergeReceipts(snapshot.receipts);
      this.enterConflict(snapshot);
      this.emit();
      return;
    }
    this.adoptSnapshot(snapshot);
    this.emit();
  }

  /** 处理冲突。 */
  async resolveConflict(choice: ConflictChoice): Promise<SaveResult> {
    if (this.disposedFlag) {
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放') };
    }
    if (this.revokedFlag) {
      return { ok: false, error: this.lockedError() };
    }
    const conflict = this.conflictState;
    if (conflict === null) {
      return { ok: false, error: makeError('VALIDATION_BLOCKED', '当前没有待解决的冲突') };
    }
    if (choice === 'discard') {
      this.queue = [];
      this.inFlightBatch = null;
      this.conflictState = null;
      if (conflict.remote !== null) {
        this.adoptSnapshot(conflict.remote);
      }
      this.editGeneration += 1;
      this.invalidateCache();
      this.emit();
      return { ok: true };
    }
    if (this.inFlightBatch !== null) {
      if (this.inFlightBatch.outcome === 'unknown') {
        return {
          ok: false,
          error: makeError('OUTCOME_UNKNOWN', '存在结果不明的在途批次，不能重新应用'),
        };
      }
      await this.inFlightBatch.promise;
      if (this.disposedFlag) {
        return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放') };
      }
      if (this.revokedFlag) {
        return { ok: false, error: this.lockedError() };
      }
      if (this.conflictState === null) {
        return { ok: true };
      }
    }
    const remote = this.conflictState?.remote ?? null;
    if (remote === null) {
      return { ok: false, error: makeError('REVISION_CONFLICT', '缺少远端快照，不能重新应用') };
    }
    const changes = [...this.queue];
    const errors: IUIError[] = [];
    for (const change of changes) {
      const issue = batchError([change], remote);
      if (issue !== null) {
        errors.push(issue);
      }
    }
    if (errors.length === 0) {
      const whole = batchError(changes, remote);
      if (whole !== null) {
        errors.push(whole);
      }
    }
    if (errors.length > 0) {
      const current = this.conflictState;
      this.conflictState = {
        remote: current?.remote ?? null,
        paths: current?.paths ?? [],
        errors,
      };
      this.emit();
      return { ok: false, error: errors[0] ?? makeError('VALIDATION_BLOCKED', '重新应用失败') };
    }
    // 以远端为新基线，保留本地差量，用新编号保存。
    this.adoptSnapshot(remote);
    this.conflictState = null;
    this.invalidateCache();
    this.emit();
    return this.sendBatch();
  }

  /** 收起视图：不改状态、不丢差量、不清组合状态、不写宿主。 */
  closeView(): void {
    if (this.disposedFlag) {
      return;
    }
    this.emit();
  }

  /** 订阅状态变化。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 释放控制器：取消定时器与订阅，之后不再产生副作用。 */
  dispose(): void {
    if (this.disposedFlag) {
      return;
    }
    this.disposedFlag = true;
    this.cancelTimer();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.listeners.clear();
  }

  /** 编辑前的公共门禁。 */
  private editGate(path: string): EditResult | null {
    void path;
    if (this.disposedFlag || this.revokedFlag) {
      return this.readOnlyResult();
    }
    if (this.savedSnapshot.status !== 'open') {
      return this.readOnlyResult();
    }
    if (this.conflictState !== null) {
      return {
        ok: false,
        changed: false,
        reason: 'conflict',
        error: makeError('REVISION_CONFLICT', '存在未解决的冲突，不能编辑'),
      };
    }
    return null;
  }

  private readOnlyResult(): EditResult {
    return {
      ok: false,
      changed: false,
      reason: 'read-only',
      error: this.lockedError(),
    };
  }

  private invalidResult(error: IUIError): EditResult {
    return { ok: false, changed: false, reason: 'invalid', error };
  }

  private lockedError(): IUIError {
    if (this.revokedFlag) {
      return makeError('ACCESS_DENIED', '卡片已撤权或到期');
    }
    return makeError('ACCESS_DENIED', `卡片状态为 ${this.savedSnapshot.status}，只读`);
  }

  /** 工作数据：已保存值叠加在途批与待发队列。 */
  private workingData(): Record<string, unknown> {
    if (this.workingCache !== null) {
      return this.workingCache;
    }
    let data = deepClone(this.savedSnapshot.data);
    const batch = this.inFlightBatch;
    if (batch !== null) {
      data = applyChanges(data, batch.kind === 'batch' ? batch.changes : batch.pendingBefore, this.initial);
    }
    data = applyChanges(data, this.queue, this.initial);
    this.workingCache = data;
    return data;
  }

  private invalidateCache(): void {
    this.workingCache = null;
  }

  /** 冲突的对外副本：远端、差异取值与错误都不与内部共享引用。 */
  private cloneConflict(state: ConflictState | null): ConflictState | null {
    if (state === null) {
      return null;
    }
    return {
      remote: state.remote === null ? null : deepClone(state.remote),
      paths: state.paths.map((entry) => ({
        path: entry.path,
        local: deepClone(entry.local),
        remote: deepClone(entry.remote),
      })),
      errors: deepClone(state.errors),
    };
  }

  /** 人工可写路径。 */
  private writablePaths(): string[] {
    return userWritablePaths(this.view);
  }

  /** 待发差量触及的路径。 */
  private pendingPaths(): string[] {
    const paths: string[] = [];
    const batch = this.inFlightBatch;
    if (batch !== null) {
      paths.push(...touchedPaths(batch.kind === 'batch' ? batch.changes : batch.pendingBefore));
    }
    paths.push(...touchedPaths(this.queue));
    const hasResetAll =
      (batch !== null && batch.kind === 'resetAll') || this.queue.some((c) => c.op === 'resetAll');
    if (hasResetAll) {
      for (const path of this.writablePaths()) {
        paths.push(path);
      }
      for (const path of this.protectedPaths()) {
        paths.push(path);
      }
    }
    return [...new Set(paths)];
  }

  /** 折叠后的人工保护路径。 */
  private protectedPaths(): string[] {
    const batch = this.inFlightBatch;
    const changes = batch === null ? [] : batch.kind === 'batch' ? batch.changes : batch.pendingBefore;
    return foldProtected(this.protectedBase, [...changes, ...this.queue]);
  }

  /** 合并保存调度。 */
  private scheduleSave(): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    this.cancelTimer();
    this.timer = this.schedule(() => {
      this.timer = null;
      void this.sendBatch().catch(() => undefined);
    }, this.debounceMs);
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      this.timer();
      this.timer = null;
    }
  }

  /** 发送一批待发差量。 */
  private async sendBatch(): Promise<SaveResult> {
    if (this.disposedFlag || this.revokedFlag) {
      return { ok: false, error: this.lockedError() };
    }
    if (this.conflictState !== null) {
      return { ok: false, error: makeError('REVISION_CONFLICT', '存在未解决的冲突，不能保存') };
    }
    if (this.savedSnapshot.status !== 'open') {
      return {
        ok: false,
        error: makeError('ACCESS_DENIED', `卡片状态为 ${this.savedSnapshot.status}，不可保存`),
      };
    }
    const existing = this.inFlightBatch;
    if (existing !== null) {
      if (existing.outcome === 'unknown') {
        return this.resendFrozen(existing);
      }
      return existing.promise;
    }
    const changes = [...this.queue];
    if (changes.length === 0) {
      return { ok: true };
    }
    const issue = batchError(changes, this.savedSnapshot);
    if (issue !== null) {
      return { ok: false, error: issue };
    }
    if (this.capabilities !== undefined) {
      const checked = candidateCheck(this.buildCandidate(changes), this.capabilities);
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
      this.view = checked.value.view;
      this.protectedBase = [...(checked.value.protected ?? [])];
    }
    const batch: InFlightBatch = {
      kind: 'batch',
      baseRevision: this.savedSnapshot.revision,
      mutationId: generateMutationId(),
      changes,
      pendingBefore: [],
      outcome: 'pending',
      promise: Promise.resolve({ ok: true }),
    };
    this.inFlightBatch = batch;
    this.queue = [];
    this.invalidateCache();
    this.emit();
    batch.promise = this.performSave(batch);
    return batch.promise;
  }

  /** 结果不明的批次用原编号与原请求体重发。 */
  private resendFrozen(batch: InFlightBatch): Promise<SaveResult> {
    batch.outcome = 'pending';
    batch.promise = this.performSave(batch);
    return batch.promise;
  }

  /** 组装候选快照：应用差量后的完整视图。 */
  private buildCandidate(changes: readonly Change[]): SurfaceSnapshot {
    const data = applyChanges(this.savedSnapshot.data, changes, this.initial);
    const candidate: SurfaceSnapshot = {
      ...this.savedSnapshot,
      revision: this.savedSnapshot.revision + 1,
      data,
      protected: foldProtected(this.protectedBase, changes),
    };
    delete candidate.validation;
    return candidate;
  }

  /** 调用宿主保存。 */
  private async performSave(batch: InFlightBatch): Promise<SaveResult> {
    const mutation: Mutation = {
      baseRevision: batch.baseRevision,
      mutationId: batch.mutationId,
      changes: deepClone(batch.changes),
    };
    let snapshot: SurfaceSnapshot;
    try {
      snapshot = await this.port.save(this.surfaceId, mutation);
    } catch (cause) {
      return this.handleSaveFailure(batch, toIUIError(cause));
    }
    if (this.disposedFlag || this.revokedFlag) {
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放或已撤权') };
    }
    return this.handleSaveSuccess(batch, snapshot);
  }

  /** 保存成功：只结清本批，其余队列按新基线复核。 */
  private handleSaveSuccess(batch: InFlightBatch, snapshot: SurfaceSnapshot): SaveResult {
    if (this.inFlightBatch === batch) {
      this.inFlightBatch = null;
    }
    if (snapshot.surfaceId !== this.surfaceId) {
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '宿主返回了其他卡片的快照') };
    }
    if (snapshot.revision < this.knownRevision) {
      // 晚到的旧版本回执：只结清本批，不改已保存值、不清冲突，随后重新拉取。
      this.invalidateCache();
      this.emit();
      void this.reloadFromHost(this.knownRevision);
      return { ok: true };
    }
    this.adoptSnapshot(snapshot);
    if (batch.kind === 'resetAll') {
      this.editGeneration += 1;
    }
    this.conflictState = null;
    this.mergeReceipts(snapshot.receipts);
    this.adoptValidation(snapshot, false);
    this.invalidateCache();
    if (this.queue.length > 0) {
      const issue = batchError(this.queue, this.savedSnapshot);
      if (issue !== null) {
        this.emit();
        return { ok: false, error: issue };
      }
      this.scheduleSave();
    }
    this.emit();
    return { ok: true };
  }

  /** 保存失败：按错误性质结清、冻结或恢复差量。 */
  private async handleSaveFailure(batch: InFlightBatch, error: IUIError): Promise<SaveResult> {
    if (this.disposedFlag) {
      return { ok: false, error };
    }
    if (isTerminal(error)) {
      this.revoke();
      return { ok: false, error };
    }
    if (error.code === 'REVISION_CONFLICT') {
      if (this.inFlightBatch === batch) {
        this.inFlightBatch = null;
      }
      const restore = batch.kind === 'resetAll' ? batch.pendingBefore : batch.changes;
      this.queue = mergeChangeList(this.queue, restore);
      this.invalidateCache();
      await this.loadRemoteForConflict(error);
      return { ok: false, error };
    }
    if (isUnknownOutcome(error)) {
      // 结果不明：该批保持冻结，不自动重试，也不换编号。
      batch.outcome = 'unknown';
      this.emit();
      return { ok: false, error };
    }
    if (this.inFlightBatch === batch) {
      this.inFlightBatch = null;
    }
    const restore = batch.kind === 'resetAll' ? batch.pendingBefore : batch.changes;
    this.queue = mergeChangeList(this.queue, restore);
    this.invalidateCache();
    this.emit();
    return { ok: false, error };
  }

  /** 冲突时取宿主当前快照：错误里带了就用，否则回源拉取。 */
  private async loadRemoteForConflict(error: IUIError): Promise<void> {
    let remote: SurfaceSnapshot | null = snapshotFromError(error);
    if (remote === null) {
      try {
        remote = await this.port.load(this.surfaceId);
      } catch (cause) {
        const issue = toIUIError(cause);
        if (isTerminal(issue)) {
          this.revoke();
          return;
        }
        remote = null;
      }
    }
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    if (remote === null) {
      this.enterConflict(null);
      this.emit();
      return;
    }
    if (remote.surfaceId !== this.surfaceId) {
      this.enterConflict(null);
      this.emit();
      return;
    }
    this.enterConflict(remote);
    this.emit();
    void error;
  }

  /** 进入冲突：保留全部本地工作值。 */
  private enterConflict(remote: SurfaceSnapshot | null): void {
    const local = this.workingData();
    const paths =
      remote === null
        ? []
        : diffPaths(local, remote.data, this.pendingPaths());
    this.conflictState = { remote, paths, errors: [] };
    if (remote !== null) {
      this.knownRevision = Math.max(this.knownRevision, remote.revision);
    }
  }

  /** 采用一份权威快照。 */
  private adoptSnapshot(snapshot: SurfaceSnapshot): void {
    this.savedSnapshot = deepClone(snapshot);
    this.view = deepClone(snapshot.view);
    this.protectedBase = [...(snapshot.protected ?? [])];
    this.knownRevision = Math.max(this.knownRevision, snapshot.revision);
    this.mergeReceipts(snapshot.receipts);
    this.invalidateCache();
    this.adoptValidation(snapshot, true);
  }

  /** 采用快照自带的预检：版本对得上才采用，脏状态不复活旧结果。 */
  private adoptValidation(snapshot: SurfaceSnapshot, requireClean: boolean): void {
    const validation = snapshot.validation;
    if (validation === undefined) {
      return;
    }
    if (
      requireClean &&
      (this.queue.length > 0 || this.inFlightBatch !== null || this.conflictState !== null)
    ) {
      return;
    }
    if (validation.dataRevision !== snapshot.revision) {
      return;
    }
    const origin = snapshot.origin;
    if (
      validation.templateFingerprint === '' ||
      origin?.templateFingerprint === undefined ||
      validation.templateFingerprint !== origin.templateFingerprint
    ) {
      return;
    }
    if (
      validation.sourceVersion === '' ||
      origin?.sourceVersion === undefined ||
      validation.sourceVersion !== origin.sourceVersion
    ) {
      return;
    }
    this.validation = validation;
    this.validationGeneration = this.editGeneration;
  }

  /** 合并回执：同一操作取状态版本较大者。 */
  private mergeReceipts(receipts: readonly Receipt[] | undefined): void {
    for (const receipt of receipts ?? []) {
      this.mergeReceipt(receipt);
    }
  }

  private mergeReceipt(receipt: Receipt): void {
    const known = this.receipts.get(receipt.operationId);
    if (known !== undefined && known.statusVersion >= receipt.statusVersion) {
      return;
    }
    this.receipts.set(receipt.operationId, deepClone(receipt));
  }

  /** 宿主事件：只是通知，不改数据。 */
  private onHostEvent(event: HostEvent): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    if (event.surfaceId !== this.surfaceId) {
      return;
    }
    if (event.type === 'ui_operation') {
      const operationId = event.operationId;
      if (operationId === undefined) {
        return;
      }
      const known = this.receipts.get(operationId);
      const statusVersion = event.statusVersion ?? 0;
      if (known !== undefined && known.statusVersion >= statusVersion) {
        return;
      }
      void this.refreshOperation(operationId);
      return;
    }
    if (event.revision <= this.knownRevision) {
      return;
    }
    this.knownRevision = Math.max(this.knownRevision, event.revision);
    void this.reloadFromHost(event.revision);
  }

  /** 拉取宿主快照；落后于通知版本时再拉一次。 */
  private async reloadFromHost(notifiedRevision: number): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let snapshot: SurfaceSnapshot;
      try {
        snapshot = await this.port.load(this.surfaceId);
      } catch (cause) {
        const issue = toIUIError(cause);
        if (isTerminal(issue)) {
          this.revoke();
        }
        return;
      }
      if (this.disposedFlag || this.revokedFlag) {
        return;
      }
      if (snapshot.revision < notifiedRevision && attempt < 2) {
        continue;
      }
      this.applyRemote(snapshot);
      return;
    }
  }

  /** 拉取操作回执。 */
  private async refreshOperation(operationId: string): Promise<void> {
    try {
      const receipt = await this.port.getOperation(this.surfaceId, operationId);
      if (this.disposedFlag || this.revokedFlag) {
        return;
      }
      this.mergeReceipt(receipt);
      this.emit();
    } catch (cause) {
      const issue = toIUIError(cause);
      if (isTerminal(issue)) {
        this.revoke();
      }
    }
  }

  /** 撤权或到期：清空私有内容，只留安全摘要。 */
  private revoke(): void {
    if (this.revokedFlag) {
      return;
    }
    const safe: SurfaceSnapshot = {
      protocol: 'iui/1.0',
      catalog: 'base/1',
      surfaceId: this.surfaceId,
      revision: this.savedSnapshot.revision,
      status: this.savedSnapshot.status,
      title: this.savedSnapshot.title,
      summary: this.savedSnapshot.summary,
      view: { modes: [], root: '', components: [], actions: [] },
      data: {},
      actions: [],
    };
    this.revokedFlag = true;
    this.initial = {};
    this.savedSnapshot = safe;
    this.view = safe.view;
    this.protectedBase = [];
    this.queue = [];
    this.inFlightBatch = null;
    this.validation = null;
    this.validationGeneration = this.editGeneration;
    this.receipts.clear();
    this.conflictState = null;
    this.compositionPath = null;
    this.compositionText = null;
    this.resetTokens.clear();
    this.cancelTimer();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.invalidateCache();
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}