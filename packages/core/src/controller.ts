/**
 * 与宿主无关的草稿控制器。
 *
 * 内嵌与全屏两个视图共用同一份草稿状态：客户端只做本地结构、可编辑性与已知预算预检，
 * 每次保存的最终授权、保护、完整预算与原子落库由宿主负责。
 * 持久化、时间与调度都经注入的端口；这里不碰 DOM、网络与文件系统。
 *
 * 状态模型：一个逻辑批次（owner）在得到明确结论前一直占据写入位置，
 * 每次物理请求有自己的票据与可结清的 Promise，计时器只对自己的队列生效。
 */
import {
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
  randomHex,
  readPointer,
  valuesDiffer,
} from './catalog.js';
import {
  applyChanges,
  applyResetAllPreview,
  diffPaths,
  foldProtected,
  mergeChangeList,
  mergeChanges,
  touchedPaths,
} from './reducer.js';
import {
  buildMutation,
  classifySaveError,
  createBatchOwner,
  createDeferred,
  type BatchOwner,
} from './save-batch.js';
import {
  authoritativeSnapshot,
  isCompleteSnapshot,
  ReceiptLedger,
} from './remote-state.js';
import {
  batchError,
  isValidationFresh,
  overlapError,
  prepareBatch,
  resettablePaths,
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

/** 一次物理写：所属批次、唯一标识与可结清的等待凭据。 */
interface AttemptHandle {
  id: number;
  owner: BatchOwner;
  promise: Promise<SaveResult>;
  resolve: (result: SaveResult) => void;
}

/** 一次保存调度：绑定自己的票据与当时的批次结论。 */
interface SaveTimer {
  token: number;
  ownerId: number | null;
  ownerOutcome: 'none' | 'pending' | 'unknown';
  cancel: () => void;
}

/** 一次回源流程的身份：只有一条流程在跑，旧流程不删后继流程。 */
interface LoadFlow {
  id: number;
}

/** 全量还原的签发记录：凭据只认记录，不认调用方传回的值。 */
interface ResetTokenRecord {
  token: string;
  revision: number;
  generation: number;
  count: number;
  issuedAt: number;
  expiresAt: number;
}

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
  /** 未结清的逻辑批次：同一时刻只有一个。 */
  private owner: BatchOwner | null = null;
  /** 当前物理写：每个 owner 最多一条活跃请求。 */
  private attempt: AttemptHandle | null = null;
  private ownerSeq = 0;
  private attemptSeq = 0;
  private editGeneration = 0;
  private validation: ValidationState | null = null;
  private validationGeneration = 0;
  private knownRevision: number;
  /**
   * 卡片状态版本：卡片状态由操作回执推进，版本取该回执的状态版本。
   *
   * 与操作回执各自独立：卡片版本不变时，工具动作仍会改变卡片状态（提交中、已提交、部分生效）。
   */
  private cardStatusVersion = 0;
  /** 回源流程：同一时刻只有一条，异步期间只抬高目标水位。 */
  private loadFlow: LoadFlow | null = null;
  private loadTarget = 0;
  private loadSeq = 0;
  private conflictState: ConflictState | null = null;
  private compositionPath: string | null = null;
  private compositionText: string | null = null;
  private readonly receipts = new ReceiptLedger();
  private revokedFlag = false;
  /** 存活代号：终止或释放都让它失效，迟到的异步结果据此被丢弃。 */
  private lifeToken = 0;
  private timer: SaveTimer | null = null;
  private timerSeq = 0;
  private unsubscribe: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private disposedFlag = false;
  private readonly resetTokens = new Map<string, ResetTokenRecord>();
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
    this.receipts.mergeAll(snapshot.receipts);
    this.cardStatusVersion = this.receipts.maxStatusVersion();
    this.surfaceId = snapshot.surfaceId;
    this.unsubscribe = port.subscribe((event) => {
      this.onHostEvent(event);
    });
  }

  /** 最近一次宿主确认的快照（只读）：回执按状态版本合并后投影。 */
  get snapshot(): SurfaceSnapshot {
    const snapshot = deepClone(this.savedSnapshot);
    snapshot.receipts = this.receipts.project();
    return snapshot;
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
    if (this.revokedFlag || this.owner === null) {
      return null;
    }
    return deepClone([...this.owner.changes]);
  }

  /** 有未获宿主确认的修改。 */
  get unsaved(): boolean {
    if (this.revokedFlag) {
      return false;
    }
    return this.queue.length > 0 || this.owner !== null;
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
    if (this.owner !== null) {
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
      dirty: this.queue.length > 0 || this.owner !== null,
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
    if (this.compositionPath === path) {
      // 同路径组字期间不做还原：只更新组合文字，不落盘。
      return { ok: true, changed: false, reason: 'composing' };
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
    this.purgeResetTokens();
    const token = randomHex(16);
    const issuedAt = this.now();
    const record: ResetTokenRecord = {
      token,
      revision: this.savedSnapshot.revision,
      generation: this.editGeneration,
      count: this.editedCount,
      issuedAt,
      expiresAt: issuedAt + RESET_ALL_TOKEN_TTL_MS,
    };
    this.resetTokens.set(token, record);
    return {
      token,
      count: record.count,
      revision: record.revision,
      generation: record.generation,
    };
  }

  /** 清理失效凭据：过期、代次变化或版本变化的都不可再用。 */
  private purgeResetTokens(): void {
    const now = this.now();
    for (const [token, record] of [...this.resetTokens]) {
      if (
        now >= record.expiresAt ||
        record.revision !== this.savedSnapshot.revision ||
        record.generation !== this.editGeneration
      ) {
        this.resetTokens.delete(token);
      }
    }
  }

  /** 确认全量还原：只发一笔 resetAll。 */
  async confirmResetAll(request: ResetAllRequest): Promise<SaveResult> {
    if (this.disposedFlag) {
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放') };
    }
    if (this.revokedFlag) {
      return { ok: false, error: this.lockedError() };
    }
    const record = this.resetTokens.get(request.token);
    if (record === undefined) {
      return {
        ok: false,
        error: makeError('CONFIRMATION_STALE', '确认凭据不是本控制器签发的或已被使用'),
      };
    }
    // 凭据一次性：先从可用集合移除，第一次等待之前就占用。
    this.resetTokens.delete(request.token);
    if (this.now() >= record.expiresAt) {
      return { ok: false, error: makeError('CONFIRMATION_STALE', '确认凭据已过期') };
    }
    // 整卡批只能在没有别的在途写者时装上去：等待期间冒出来的新写者
    // 一律交给原有结算语义了结（等待结清，或按结果不明拒绝），
    // 绝不与整卡批并发发出第二笔物理写。
    for (;;) {
      // 结算之前先核对签发版本与编辑代次：已经失效就立即作废，
      // 不去等在途写者结算（否则结果不明会吞掉真正的失效原因）。
      if (
        this.savedSnapshot.revision !== record.revision ||
        this.editGeneration !== record.generation
      ) {
        return {
          ok: false,
          error: makeError('CONFIRMATION_STALE', '卡片版本或编辑代次已变化，需要重新确认'),
        };
      }
      // 已是整卡 writer：同一时刻只允许一笔整卡还原，后来的确认直接作废，
      // 绝不在前一笔确定失败之后补发第二笔整卡还原。
      const active = this.owner;
      if (active !== null && active.kind === 'resetAll' && active.outcome !== 'unknown') {
        return {
          ok: false,
          error: makeError('CONFIRMATION_STALE', '已有一笔整卡还原在进行，需要重新确认'),
        };
      }
      const waiting = await this.awaitOwnerSettled();
      if (waiting !== null) {
        return waiting;
      }
      // 等待之后重读当前状态：期限、版本与代次一律与签发记录比对。
      if (this.now() >= record.expiresAt) {
        return { ok: false, error: makeError('CONFIRMATION_STALE', '确认凭据已过期') };
      }
      if (
        this.savedSnapshot.revision !== record.revision ||
        this.editGeneration !== record.generation
      ) {
        return {
          ok: false,
          error: makeError('CONFIRMATION_STALE', '卡片版本或编辑代次已变化，需要重新确认'),
        };
      }
      if (this.owner !== null) {
        // 等待期间有新的写者抢占：回到结算，绝不在同一时刻并发两笔物理写。
        continue;
      }
      break;
    }
    if (this.conflictState !== null) {
      return { ok: false, error: makeError('REVISION_CONFLICT', '存在未解决的冲突，不能全量还原') };
    }
    if (this.savedSnapshot.status !== 'open') {
      return { ok: false, error: makeError('VALIDATION_BLOCKED', `卡片状态为 ${this.savedSnapshot.status}，不可编辑`) };
    }
    if (this.compositionPath !== null) {
      return { ok: false, error: makeError('VALIDATION_BLOCKED', '输入法组合尚未结束') };
    }
    const prepared = prepareBatch({
      baseline: this.savedSnapshot,
      changes: [{ op: 'resetAll' }],
      initial: this.initial,
      capabilities: this.capabilities,
      kind: 'resetAll',
      receipts: this.knownReceipts(),
    });
    if (!prepared.ok) {
      // 预检失败：旧队列、工作值与保护都不变，零发送。
      return {
        ok: false,
        error: prepared.errors[0] ?? makeError('VALIDATION_BLOCKED', '整卡还原预检未通过'),
      };
    }
    // 装批与发送之间不再让出执行权：此刻 owner 必为空，整卡批是唯一在途写。
    this.cancelTimer();
    const pendingBefore = [...this.queue];
    this.queue = [];
    const owner = createBatchOwner(
      ++this.ownerSeq,
      'resetAll',
      this.savedSnapshot.revision,
      [{ op: 'resetAll' }],
      pendingBefore,
    );
    this.invalidateCache();
    return this.startAttempt(owner);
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
    if (this.disposedFlag || this.revokedFlag) {
      return this.readOnlyResult();
    }
    const clearing = this.compositionPath === path;
    if (clearing) {
      this.compositionPath = null;
      this.compositionText = null;
    }
    const result = this.edit(path, text);
    if (clearing && !result.changed) {
      // 结束组合本身是一次状态变化：即使没有新差量也发布一次清除。
      this.emit();
    }
    return result;
  }

  /**
   * 取消组字：编辑控件已经不在树上时清掉组字状态，不写入任何文字。
   * 半段文字不进保存队列，已经确认的草稿不受影响。
   */
  cancelComposition(path: string): void {
    if (this.disposedFlag) {
      return;
    }
    if (this.compositionPath !== path) {
      return;
    }
    this.compositionPath = null;
    this.compositionText = null;
    this.emit();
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
    const owner = this.owner;
    if (owner !== null) {
      if (owner.outcome === 'unknown') {
        return this.resendFrozen(owner);
      }
      const attempt = this.attempt;
      return attempt !== null
        ? attempt.promise
        : { ok: false, error: makeError('HOST_UNAVAILABLE', '在途批次没有可等待的结果') };
    }
    // 显式 flush 接管本轮待发队列：作废该队列的遗留调度。
    this.cancelTimer();
    return this.sendBatch();
  }

  /** 采用远端快照。 */
  applyRemote(snapshot: SurfaceSnapshot): void {
    this.acceptRemote(snapshot);
  }

  /**
   * 统一入口：事件、冲突回源与迟到补拉都走这里。
   *
   * 不同卡与低于水位的入参不改状态；同版本只合并回执与预检；
   * 更高版本在没有未决与冲突时采纳，否则在锁内更新完整远端。
   */
  private acceptRemote(snapshot: SurfaceSnapshot, expectedGeneration?: number): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    if (snapshot.surfaceId !== this.surfaceId) {
      return;
    }
    if (!isCompleteSnapshot(snapshot, this.surfaceId)) {
      return;
    }
    if (snapshot.revision < this.knownRevision) {
      return;
    }
    this.knownRevision = Math.max(this.knownRevision, snapshot.revision);
    if (snapshot.revision === this.savedSnapshot.revision) {
      this.mergeReceipts(snapshot.receipts);
      this.adoptValidation(snapshot, expectedGeneration);
      this.adoptCardStatus(snapshot);
      this.emit();
      return;
    }
    if (this.owner !== null || this.queue.length > 0 || this.conflictState !== null) {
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
    const waiting = await this.awaitOwnerSettled();
    if (waiting !== null) {
      return waiting;
    }
    if (this.conflictState === null) {
      // 冲突在等待中已经消失：不再执行原来的选择。
      return { ok: true };
    }
    const remoteRevision = this.conflictState.remote?.revision ?? null;
    if (remoteRevision !== (conflict.remote?.revision ?? null)) {
      return {
        ok: false,
        error: makeError('REVISION_CONFLICT', '远端快照在等待中发生变化，请重新选择处理方式'),
      };
    }
    if (choice === 'discard') {
      const remote = this.conflictState.remote;
      if (remote === null) {
        return {
          ok: false,
          error: makeError('REVISION_CONFLICT', '缺少远端快照，不能舍弃本地修改'),
        };
      }
      this.queue = [];
      this.conflictState = null;
      this.editGeneration += 1;
      this.adoptSnapshot(remote);
      this.invalidateCache();
      this.emit();
      return { ok: true };
    }
    const remote = this.conflictState.remote;
    if (remote === null) {
      return { ok: false, error: makeError('REVISION_CONFLICT', '缺少远端快照，不能重新应用') };
    }
    if (remote.status !== 'open') {
      return {
        ok: false,
        error: makeError('ACCESS_DENIED', `远端卡片状态为 ${remote.status}，不可写入`),
      };
    }
    // 对新基线做完整复核：整批结构、逐项精确可写性与已知公开预算。
    const prepared = prepareBatch({
      baseline: remote,
      changes: [...this.queue],
      initial: this.initial,
      capabilities: this.capabilities,
      kind: 'batch',
      receipts: this.knownReceipts(),
    });
    if (!prepared.ok) {
      const current = this.conflictState;
      this.conflictState = {
        remote: current?.remote ?? null,
        paths: current?.paths ?? [],
        errors: prepared.errors,
      };
      this.emit();
      return {
        ok: false,
        error: prepared.errors[0] ?? makeError('VALIDATION_BLOCKED', '重新应用失败'),
      };
    }
    // 全部通过才换基线、新编号、一次发送。
    this.adoptSnapshot(remote);
    this.conflictState = null;
    this.invalidateCache();
    this.emit();
    return this.sendBatch();
  }

  /**
   * 把宿主错误交给控制器生命周期。
   *
   * 终止码走统一撤权；冲突码按远端与冲突流程处理；其他错误不改状态。
   */
  handleHostError(error: unknown): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    const issue = toIUIError(error);
    if (isTerminal(issue)) {
      this.revoke();
      return;
    }
    if (issue.code !== 'REVISION_CONFLICT') {
      return;
    }
    // 进入冲突：错误里没有当前快照就回源，加载失败保持锁定。
    const owner = this.owner;
    if (owner !== null) {
      this.clearOwner(owner);
      const restore = owner.kind === 'resetAll' ? owner.pendingBefore : owner.changes;
      this.queue = mergeChangeList(this.queue, restore);
      this.attempt?.resolve({ ok: false, error: this.safeError(issue) });
    }
    this.cancelTimer();
    this.invalidateCache();
    this.enterConflict(null);
    this.emit();
    this.loadRemoteForConflict(issue);
  }

  /**
   * 按 operationId 合并回执。
   *
   * 状态版本更大才替换；不改变数据、状态与卡片版本，只在合并生效时通知订阅者。
   */
  applyReceipt(receipt: Receipt): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    if (!this.receipts.merge(receipt)) {
      return;
    }
    this.syncCardStatus();
    this.emit();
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
    this.lifeToken += 1;
    this.cancelTimer();
    this.resetTokens.clear();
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

  /**
   * 等待当前批次结清；返回非空表示不能继续。
   *
   * 等待之后重新读当前状态：批次仍未结清就返回结果不明，
   * 绝不因为等待前的判断就另起一笔写。
   */
  private async awaitOwnerSettled(): Promise<SaveResult | null> {
    const owner = this.owner;
    if (owner === null) {
      return null;
    }
    if (owner.outcome === 'unknown') {
      return {
        ok: false,
        error: makeError('OUTCOME_UNKNOWN', '存在结果不明的在途批次，不能开始新的写入'),
      };
    }
    const attempt = this.attempt;
    if (attempt !== null) {
      await attempt.promise;
    }
    if (this.disposedFlag) {
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放') };
    }
    if (this.revokedFlag) {
      return { ok: false, error: this.lockedError() };
    }
    if (this.owner !== null) {
      return {
        ok: false,
        error: makeError('OUTCOME_UNKNOWN', '在途批次未结清，不能开始新的写入'),
      };
    }
    return null;
  }

  /** 工作数据：已保存值叠加在途批与待发队列。 */
  private workingData(): Record<string, unknown> {
    if (this.workingCache !== null) {
      return this.workingCache;
    }
    let data = deepClone(this.savedSnapshot.data);
    const owner = this.owner;
    if (owner !== null) {
      // 工作层按实际顺序折叠：还原批次用它的预览，备份不参与工作层。
      data =
        owner.kind === 'resetAll'
          ? applyResetAllPreview(data, this.initial, this.resetPreviewPaths())
          : applyChanges(data, owner.changes, this.initial);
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
    const owner = this.owner;
    if (owner !== null) {
      if (owner.kind === 'resetAll') {
        paths.push(...this.resetPreviewPaths());
        paths.push(...this.protectedPaths());
      } else {
        paths.push(...touchedPaths(owner.changes));
      }
    }
    paths.push(...touchedPaths(this.queue));
    return [...new Set(paths)];
  }

  /** 折叠后的人工保护路径。 */
  private protectedPaths(): string[] {
    const owner = this.owner;
    const changes = owner === null ? [] : owner.changes;
    return foldProtected(this.protectedBase, [...changes, ...this.queue]);
  }

  /** 整卡还原能确定的获准路径：只读字段不由客户端整体替换。 */
  private resetPreviewPaths(): string[] {
    return resettablePaths(this.view, this.savedSnapshot.data);
  }

  /** 合并保存调度：绑定票据、当时的批次结论与队列。 */
  private scheduleSave(): void {
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    this.cancelTimer();
    const owner = this.owner;
    const ticket: SaveTimer = {
      token: ++this.timerSeq,
      ownerId: owner === null ? null : owner.id,
      ownerOutcome: owner === null ? 'none' : owner.outcome,
      cancel: () => undefined,
    };
    ticket.cancel = this.schedule(() => {
      void this.onTimer(ticket);
    }, this.debounceMs);
    this.timer = ticket;
  }

  /** 队列已有计时就不重排：计时只对自己的队列生效。 */
  private ensureScheduled(): void {
    if (this.queue.length === 0) {
      return;
    }
    if (this.timer !== null) {
      return;
    }
    this.scheduleSave();
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      this.timer.cancel();
      this.timer = null;
    }
  }

  /** 计时到点：先核验自己的票据，再按当前状态决定发批还是核对原包。 */
  private async onTimer(ticket: SaveTimer): Promise<void> {
    if (this.timer === null || this.timer.token !== ticket.token) {
      // 过期计时器：不能清新计时器，也不能发起副作用。
      return;
    }
    this.timer = null;
    if (this.disposedFlag || this.revokedFlag) {
      return;
    }
    if (this.conflictState !== null) {
      return;
    }
    const owner = this.owner;
    if (owner !== null) {
      if (owner.outcome === 'pending') {
        // 物理写在进行：只记后批待处理，不另开写。
        return;
      }
      if (owner.outcome === 'unknown') {
        if (ticket.ownerId !== owner.id || ticket.ownerOutcome !== 'unknown') {
          // 进入结果不明之前排的计时不是新的核对授权。
          return;
        }
        await this.resendFrozen(owner);
      }
      return;
    }
    await this.sendBatch();
  }

  /** 发送一批待发差量。 */
  private sendBatch(): Promise<SaveResult> {
    if (this.disposedFlag || this.revokedFlag) {
      return Promise.resolve({ ok: false, error: this.lockedError() });
    }
    if (this.conflictState !== null) {
      return Promise.resolve({
        ok: false,
        error: makeError('REVISION_CONFLICT', '存在未解决的冲突，不能保存'),
      });
    }
    if (this.savedSnapshot.status !== 'open') {
      return Promise.resolve({
        ok: false,
        error: makeError('ACCESS_DENIED', `卡片状态为 ${this.savedSnapshot.status}，不可保存`),
      });
    }
    const existing = this.owner;
    if (existing !== null) {
      if (existing.outcome === 'unknown') {
        return this.resendFrozen(existing);
      }
      const attempt = this.attempt;
      return attempt !== null
        ? attempt.promise
        : Promise.resolve({
            ok: false,
            error: makeError('HOST_UNAVAILABLE', '在途批次没有可等待的结果'),
          });
    }
    const changes = [...this.queue];
    if (changes.length === 0) {
      return Promise.resolve({ ok: true });
    }
    const prepared = prepareBatch({
      baseline: this.savedSnapshot,
      changes,
      initial: this.initial,
      capabilities: this.capabilities,
      kind: 'batch',
      receipts: this.knownReceipts(),
    });
    if (!prepared.ok) {
      // 准备失败：保留差量，零发送。
      return Promise.resolve({
        ok: false,
        error: prepared.errors[0] ?? makeError('VALIDATION_BLOCKED', '本地预检未通过'),
      });
    }
    const owner = createBatchOwner(
      ++this.ownerSeq,
      'batch',
      this.savedSnapshot.revision,
      changes,
      [],
    );
    this.queue = [];
    this.invalidateCache();
    return this.startAttempt(owner);
  }

  /**
   * 发起一次物理写。
   *
   * 先安装 owner 与可结清的 Promise，再发布在途状态；发布返回后复查身份与存活，
   * 才跨过端口调用边界。订阅回调里重入 flush 只加入同一次等待。
   */
  private startAttempt(owner: BatchOwner): Promise<SaveResult> {
    const deferred = createDeferred<SaveResult>();
    const attempt: AttemptHandle = {
      id: ++this.attemptSeq,
      owner,
      promise: deferred.promise,
      resolve: deferred.resolve,
    };
    this.owner = owner;
    this.attempt = attempt;
    this.invalidateCache();
    this.emit();
    if (this.disposedFlag || this.revokedFlag || this.attempt !== attempt) {
      const failure: SaveResult = {
        ok: false,
        error: makeError('HOST_UNAVAILABLE', '控制器已释放或已撤权'),
      };
      deferred.resolve(failure);
      return deferred.promise;
    }
    void this.performSave(attempt);
    return deferred.promise;
  }

  /** 结果不明的批次用原编号与原请求体核对，不换号、不混入新编辑。 */
  private resendFrozen(owner: BatchOwner): Promise<SaveResult> {
    owner.outcome = 'pending';
    return this.startAttempt(owner);
  }

  /** 已知的公开回执：按状态版本合并后的结果。 */
  private knownReceipts(): Receipt[] {
    return this.receipts.project();
  }

  /** 调用宿主保存。 */
  private async performSave(attempt: AttemptHandle): Promise<void> {
    const mutation: Mutation = buildMutation(attempt.owner);
    const token = this.lifeToken;
    let pending: Promise<SurfaceSnapshot>;
    try {
      pending = this.port.save(this.surfaceId, mutation);
    } catch (cause) {
      // 端口同步抛错按同一条异步结算边界归一：写槽不在首次调用栈里就被清掉，
      // 同 tick 里的后来确认仍能看到这一笔在途写。
      pending = Promise.reject(cause);
    }
    let snapshot: SurfaceSnapshot;
    try {
      snapshot = await pending;
    } catch (cause) {
      if (token !== this.lifeToken) {
        // 终止或释放之后的迟到失败：不再改状态，也不回显私有载荷。
        attempt.resolve(this.lateFailure());
        return;
      }
      attempt.resolve(await this.handleSaveFailure(attempt, toIUIError(cause)));
      return;
    }
    if (token !== this.lifeToken) {
      // 终止或释放之后的迟到成功：不复活私有内容。
      attempt.resolve(this.lateFailure());
      return;
    }
    attempt.resolve(await this.handleSaveSuccess(attempt, snapshot));
  }

  /** 保存成功：只结清本批，其余队列按新基线复核。 */
  private async handleSaveSuccess(
    attempt: AttemptHandle,
    snapshot: SurfaceSnapshot,
  ): Promise<SaveResult> {
    const owner = attempt.owner;
    if (snapshot.surfaceId !== this.surfaceId) {
      // 错卡不是本卡的确认：保留原编号与请求，结果不明。
      return this.freezeUnknown(owner, makeError('HOST_UNAVAILABLE', '宿主返回了其他卡片的快照'));
    }
    if (this.owner !== owner || this.attempt !== attempt) {
      // 过时的尝试不能结清当前批次。
      return { ok: false, error: makeError('HOST_UNAVAILABLE', '本次保存已不是当前在途批次') };
    }
    this.clearOwner(owner);
    if (snapshot.revision < this.knownRevision) {
      // 晚到的旧版本回执：只结清本批，不改已保存值、不清冲突，随后重新拉取。
      this.invalidateCache();
      this.emit();
      this.requestReload(this.knownRevision);
      return { ok: true };
    }
    this.adoptSnapshot(snapshot);
    if (owner.kind === 'resetAll') {
      this.editGeneration += 1;
    }
    this.conflictState = null;
    this.mergeReceipts(snapshot.receipts);
    this.adoptValidation(snapshot);
    this.invalidateCache();
    if (this.queue.length > 0) {
      // 后续队列按新基线重新复核：失效时保留队列，不发后批。
      const prepared = prepareBatch({
        baseline: this.savedSnapshot,
        changes: [...this.queue],
        initial: this.initial,
        capabilities: this.capabilities,
        kind: 'batch',
        receipts: this.knownReceipts(),
      });
      if (!prepared.ok) {
        this.emit();
        return {
          ok: false,
          error: prepared.errors[0] ?? makeError('VALIDATION_BLOCKED', '后续队列复核未通过'),
        };
      }
      this.ensureScheduled();
    }
    this.emit();
    return { ok: true };
  }

  /** 保存失败：按错误性质结清、冻结或恢复差量。 */
  private async handleSaveFailure(
    attempt: AttemptHandle,
    error: IUIError,
  ): Promise<SaveResult> {
    const owner = attempt.owner;
    if (this.disposedFlag) {
      return { ok: false, error };
    }
    if (this.owner !== owner || this.attempt !== attempt) {
      // 过时的尝试：不清批次、不恢复差量、不发请求。
      return { ok: false, error };
    }
    const outcome = classifySaveError(error);
    if (outcome === 'terminal') {
      this.revoke();
      return { ok: false, error: this.safeError(error) };
    }
    if (outcome === 'conflict') {
      // 同一同步转换内结清本批、恢复差量、作废写调度并锁上冲突。
      this.clearOwner(owner);
      const restore = owner.kind === 'resetAll' ? owner.pendingBefore : owner.changes;
      this.queue = mergeChangeList(this.queue, restore);
      this.cancelTimer();
      this.invalidateCache();
      this.enterConflict(null);
      this.emit();
      this.loadRemoteForConflict(error);
      return { ok: false, error };
    }
    if (outcome === 'unknown') {
      // 结果不明：该批保持冻结，不自动重试，也不换编号。
      owner.outcome = 'unknown';
      this.emit();
      return { ok: false, error };
    }
    // 明确拒绝：结清本批，恢复差量，后队列叠在其上。
    this.clearOwner(owner);
    const restore = owner.kind === 'resetAll' ? owner.pendingBefore : owner.changes;
    this.queue = mergeChangeList(this.queue, restore);
    this.invalidateCache();
    this.emit();
    return { ok: false, error };
  }

  /** 把批次冻结为结果不明：保留原编号与请求，不清 owner。 */
  private freezeUnknown(owner: BatchOwner, error: IUIError): SaveResult {
    if (this.owner === owner) {
      owner.outcome = 'unknown';
      this.emit();
    }
    return { ok: false, error };
  }

  private clearOwner(owner: BatchOwner): void {
    if (this.owner === owner) {
      this.owner = null;
      this.attempt = null;
    }
  }

  /**
   * 冲突时取宿主当前快照。
   *
   * 只认宿主明确约定的权威快照；没有就走本卡的回源流程，
   * 取回的版本按水位判定，失败时保持锁定而不把已有远端盖成空。
   */
  private loadRemoteForConflict(error: IUIError): void {
    const remote = authoritativeSnapshot(error, this.surfaceId);
    if (remote !== null) {
      this.acceptConflictRemote(remote);
      this.emit();
      return;
    }
    this.requestReload(this.knownRevision + 1);
  }

  /** 冲突远端：只接受同卡且不低于水位的完整快照。 */
  private acceptConflictRemote(remote: SurfaceSnapshot): void {
    if (remote.revision < this.knownRevision) {
      return;
    }
    this.enterConflict(remote);
  }

  /** 进入冲突：保留全部本地工作值。 */
  private enterConflict(remote: SurfaceSnapshot | null): void {
    const local = this.workingData();
    const previous = this.conflictState?.remote ?? null;
    const kept =
      previous !== null && (remote === null || previous.revision > remote.revision)
        ? previous
        : remote;
    this.conflictState = {
      remote: kept,
      paths:
        kept === null
          ? []
          : diffPaths(local, kept.data, this.pendingPaths()),
      errors: this.conflictState?.errors ?? [],
    };
    if (kept !== null) {
      this.knownRevision = Math.max(this.knownRevision, kept.revision);
    }
  }

  /** 采用一份权威快照。 */
  private adoptSnapshot(snapshot: SurfaceSnapshot): void {
    this.savedSnapshot = deepClone(snapshot);
    this.view = deepClone(snapshot.view);
    this.protectedBase = [...(snapshot.protected ?? [])];
    this.knownRevision = Math.max(this.knownRevision, snapshot.revision);
    this.mergeReceipts(snapshot.receipts);
    this.cardStatusVersion = Math.max(this.cardStatusVersion, this.receipts.maxStatusVersion());
    this.invalidateCache();
    this.adoptValidation(snapshot);
  }

  /**
   * 采信一份预检：与读取预检用同一判据。
   *
   * 先确定最终基线：同版本取当前基线的来源，不采信候选自带的替换来源。
   * 坏候选只丢自己，不挤掉已有的有效结果。
   */
  private adoptValidation(snapshot: SurfaceSnapshot, expectedGeneration?: number): void {
    const candidate = snapshot.validation;
    if (candidate === undefined) {
      return;
    }
    if (expectedGeneration !== undefined && expectedGeneration !== this.editGeneration) {
      // 异步读取期间本地已经变化：不采信这次迟到结果。
      return;
    }
    const baseline =
      snapshot.revision === this.savedSnapshot.revision ? this.savedSnapshot : snapshot;
    const fresh = isValidationFresh({
      validation: candidate,
      saved: baseline,
      validationGeneration: this.editGeneration,
      generation: this.editGeneration,
      dirty: this.queue.length > 0 || this.owner !== null,
      conflict: this.conflictState !== null,
      now: this.now(),
      currentRuleVersion: this.currentRuleVersion,
    });
    if (!fresh) {
      return;
    }
    this.validation = candidate;
    this.validationGeneration = this.editGeneration;
  }

  /** 合并回执：同一操作取状态版本较大者。 */
  private mergeReceipts(receipts: readonly Receipt[] | undefined): void {
    this.receipts.mergeAll(receipts);
  }

  /**
   * 采纳同版本的卡片状态变化。
   *
   * 工具动作会改变卡片状态（提交中、已提交、部分生效）但不推进卡片版本：
   * 回执的状态版本更大才采纳，迟到的旧状态版本不回退已采纳的状态。
   */
  private adoptCardStatus(snapshot: SurfaceSnapshot): void {
    if (snapshot.status === this.savedSnapshot.status) {
      return;
    }
    const version = this.receipts.maxStatusVersion();
    if (version <= this.cardStatusVersion) {
      return;
    }
    this.cardStatusVersion = version;
    this.savedSnapshot = { ...this.savedSnapshot, status: snapshot.status };
  }

  /**
   * 回执推进后卡片状态可能已变：回源一次取最新的卡片状态。
   *
   * 卡片版本没变时事件不会触发回源，只能靠回执自己带动的这一次读取。
   */
  private syncCardStatus(): void {
    if (this.receipts.maxStatusVersion() <= this.cardStatusVersion) {
      return;
    }
    this.requestReload(this.knownRevision);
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
      const known = this.receipts.statusVersion(operationId);
      const statusVersion = event.statusVersion ?? 0;
      if (known !== undefined && known >= statusVersion) {
        return;
      }
      void this.refreshOperation(operationId);
      return;
    }
    if (event.revision <= this.knownRevision) {
      return;
    }
    this.knownRevision = Math.max(this.knownRevision, event.revision);
    this.requestReload(event.revision);
  }

  /** 抬高目标水位并启动回源；已有流程时只抬高目标，不再并发。 */
  private requestReload(targetRevision: number): void {
    if (targetRevision > this.loadTarget) {
      this.loadTarget = targetRevision;
    }
    if (this.loadFlow !== null) {
      return;
    }
    void this.runLoadFlow();
  }

  /**
   * 本卡的回源流程：同一时刻只有一条。
   *
   * 返回的快照与此刻的目标水位比较：落后就补拉，落后且目标不再前进就保留本地状态。
   */
  private async runLoadFlow(): Promise<void> {
    const flow: LoadFlow = { id: ++this.loadSeq };
    this.loadFlow = flow;
    try {
      let attempts = 0;
      let lastTarget = -1;
      for (;;) {
        const loaded = await this.loadOnce(flow);
        if (loaded === null) {
          return;
        }
        const snapshot = loaded.snapshot;
        // 与此刻的水位比较，而不是本次启动时的通知值。
        const target = Math.max(this.loadTarget, this.knownRevision);
        if (target > snapshot.revision) {
          attempts += 1;
          const grew = target > lastTarget;
          lastTarget = target;
          if (attempts >= 4 || (!grew && attempts >= 2)) {
            // 同一目标不得无界空转：保留本地状态与已有冲突。
            return;
          }
          continue;
        }
        this.acceptRemote(snapshot, loaded.generation);
        return;
      }
    } finally {
      if (this.loadFlow === flow) {
        this.loadFlow = null;
      }
    }
  }

  /** 一次读取：只由本流程自己释放位置，后继流程不受影响。 */
  private async loadOnce(
    flow: LoadFlow,
  ): Promise<{ snapshot: SurfaceSnapshot; generation: number } | null> {
    const token = this.lifeToken;
    // 读取携带开始时的基线与代次：期间的本地变化不会被这次迟到结果穿过。
    const generation = this.editGeneration;
    let snapshot: SurfaceSnapshot;
    try {
      snapshot = await this.port.load(this.surfaceId);
    } catch (cause) {
      const issue = toIUIError(cause);
      if (token !== this.lifeToken) {
        return null;
      }
      if (isTerminal(issue)) {
        this.revoke();
      }
      return null;
    }
    if (token !== this.lifeToken || this.loadFlow !== flow) {
      return null;
    }
    return { snapshot, generation };
  }

  /** 拉取操作回执。 */
  private async refreshOperation(operationId: string): Promise<void> {
    const token = this.lifeToken;
    try {
      const receipt = await this.port.getOperation(this.surfaceId, operationId);
      if (token !== this.lifeToken) {
        return;
      }
      if (receipt.operationId !== operationId) {
        // 错号不入表，也不改变卡片版本。
        return;
      }
      this.receipts.merge(receipt);
      this.syncCardStatus();
      this.emit();
    } catch (cause) {
      const issue = toIUIError(cause);
      if (token !== this.lifeToken) {
        return;
      }
      if (isTerminal(issue)) {
        this.revoke();
      }
    }
  }

  /** 撤权或到期：清空私有内容，只留安全摘要。 */
  private revoke(): void {
    if (this.revokedFlag || this.disposedFlag) {
      // 释放之后不得把已释放的实例改成撤权。
      return;
    }
    this.lifeToken += 1;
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
    this.owner = null;
    this.attempt = null;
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

  /** 终止或释放之后才到的失败：只给安全错误，不带任何私有载荷。 */
  private lateFailure(): SaveResult {
    if (this.revokedFlag) {
      return { ok: false, error: makeError('ACCESS_DENIED', '卡片已撤权或到期') };
    }
    return { ok: false, error: makeError('HOST_UNAVAILABLE', '控制器已释放') };
  }

  /** 对外的错误只带协议码、消息与路径，不带宿主可能塞进来的私有载荷。 */
  private safeError(error: IUIError): IUIError {
    const safe: IUIError = { code: error.code, message: error.message };
    if (error.path !== undefined) {
      safe.path = error.path;
    }
    return safe;
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      if (this.disposedFlag) {
        return;
      }
      listener();
    }
  }
}
