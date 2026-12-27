/**
 * 原生宿主的卡片领域服务（P04）：建卡、更新、关闭、读取、保存、准备与受理。
 *
 * 只依赖操作存储与注入的提供方、时钟和通知出口，不含 HTTP 与 DSH：
 * - 工具命令与浏览器请求都经这里；身份与会话一律取自调用方给出的可信上下文，
 *   模型不能指定身份、路径或权限；
 * - 每次写入都按期望版本条件更新并增加一次版本；变更按编号去重，同号不同内容按冲突拒绝；
 * - 受理在事务里固定输入与操作号并消费确认；外部调用与消息投递在事务之外按操作键执行（见 lifecycle.ts）；
 * - 创建命令先落库为待核对，匹配到已提交的成功 tool/result 后才对外可见。
 *
 * 原生 v1 是单人私有 profile：租户是 profile 标识，主体是 profile 的所有者。
 */
import { createHash } from 'node:crypto';
import {
  CanonicalizationError,
  aiWritablePaths,
  canonicalize,
  userWritablePaths,
  type ActionDescriptor,
  type Capabilities,
  type Confirmation,
  type DispatchIntent,
  type HostEvent,
  type Issue,
  type Limits,
  type Mutation,
  type PresentIntent,
  type Receipt,
  type Result,
  type Scope,
  type SurfaceSnapshot,
  type ValidationState,
  validateChanges,
  COMPONENT_TYPES,
  DEFAULT_LIMITS,
  validateIntent,
  validateSnapshot,
} from '@iui/protocol';
import {
  buildDispatchIntent,
  nextSurfaceStatus,
  prepareOperation,
  requestDigest,
  validateExecute,
  type ActionBinding,
} from '@iui/core';
import { PRESENT_TOOL, type CommandContext, type CommandReceipt } from '../tools.js';
import {
  applyChanges,
  changedPaths,
  clone,
  digestOf,
  inlineVersions,
  makeValidation,
  mutationDigest,
  narrowActions,
  newPrepareId,
  newSurfaceId,
  overlaps,
  stripTransient,
  withStatus,
} from './card-material.js';
import { AGENT_BINDING_VERSION, DRAFT_TTL_MS, NATIVE_ACTOR, NATIVE_TENANT } from './constants.js';
import { HostError, hostError, toHostError } from './error.js';
import {
  isPlainObject,
  prepareRecordFrom,
  toConfirmationRecord,
  type AnchorRecord,
  type OperationRecord,
  type OperationStore,
  type PrepareRecord,
  type SurfaceRecord,
  type ValidationRecord,
} from './operations.js';
import type { ProviderHost } from './provider.js';

/**
 * 投影（JCS）、确认摘要与模型侧动作文本各自的 UTF-8 上限：等于上限接受，多 1 字节拒绝。
 * 超限在创建或取代确认、写操作账与入待办之前判定，不签发确认引用。
 */
const MAX_PROJECTION_BYTES = 65_536;
const MAX_SUMMARY_BYTES = 65_536;
const MAX_ACTION_TEXT_BYTES = 65_536;

/** 模型侧动作文本的固定 ASCII 前缀；文本 = 前缀 + 一个 LF + 五键对象的规范 JSON。 */
export const AGENT_ACTION_TEXT_PREFIX = 'IUI_AGENT_ACTION/1';

/** 带版本摘要：`jcs-v1:` 加 43 个 Base64URL 字符，恰编码 32 字节。 */
const VERSIONED_DIGEST_PREFIX = 'jcs-v1:';
const VERSIONED_DIGEST_PATTERN = /^jcs-v1:([A-Za-z0-9_-]{43})$/;

/** 浏览器读取卡片的信封：公开快照、不可变初值、宿主能力与当前规则版本。 */
export interface SurfaceEnvelope {
  readonly snapshot: SurfaceSnapshot;
  readonly initialData: Record<string, unknown>;
  readonly capabilities: Capabilities;
  readonly ruleVersion: string;
}

/** 浏览器提交的动作执行请求。 */
export interface ActionCommand {
  operationId: string;
  actionId: string;
  baseRevision: number;
  input: Record<string, unknown>;
  confirmationRef?: string;
  acknowledgedWarningIds?: string[];
}

/** agent 动作投递出去的普通用户消息；受理时冻结，恢复时原样重用。 */
export interface DeliveryMessage {
  id: string;
  role: 'user';
  source: { kind: 'user' };
  content: [{ type: 'text'; text: string }];
}

/** 卡片所属会话的投递目标：一个活着的 Agent。 */
export interface DeliveryTarget {
  /** 这条消息是否还在收件箱里等着被领取。 */
  inboxHas(messageId: string): boolean;
  /** 这条消息是否已经进入会话日志（已被领取并开启轮次）。 */
  logHasMessage(messageId: string): boolean;
  /** 排队一条普通的下一轮提示词并唤醒驱动器；排队成功只表示已接收。 */
  deliver(message: DeliveryMessage): void;
}

/** 领域服务与操作生命周期共用的宿主依赖。 */
export interface HostContext {
  readonly store: OperationStore;
  readonly providers: ProviderHost;
  readonly now: () => number;
  readonly capabilities: Capabilities;
  readonly limits: Partial<Limits> | undefined;
  /** 卡片变更的通知出口；通知带所属会话，只带版本与标识，不带数据。 */
  readonly notify: (notice: HostNotice) => void;
  /** 找到卡片所属会话的活 Agent；找不到时投递被拒绝，要求先恢复会话。 */
  readonly deliveryTarget: ((sessionId: string) => DeliveryTarget | undefined) | undefined;
}

/** 一条卡片变更通知：所属会话加宿主事件。 */
export interface HostNotice {
  readonly sessionId: string;
  readonly event: HostEvent;
}

export interface SurfaceServiceOptions {
  store: OperationStore;
  providers: ProviderHost;
  now?: () => number;
  capabilities?: Capabilities;
  limits?: Partial<Limits>;
  notify?: (notice: HostNotice) => void;
  deliveryTarget?: (sessionId: string) => DeliveryTarget | undefined;
}

/** 私有 profile 的范围：租户是 profile 标识，主体是所有者，会话来自可信上下文。 */
export function scopeOf(sessionId: string): Scope {
  return { tenantId: NATIVE_TENANT, actorId: NATIVE_ACTOR, sessionId };
}

/** 从操作号确定性推导的消息 ID：同一操作重投递时沿用同一个 ID，接收方据此去重。 */
export function deliveryMessageId(operationId: string): string {
  const hex = createHash('sha256').update(`iui-delivery:${operationId}`).digest('hex');
  const variant = ((parseInt(hex[16] ?? '8', 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 带版本 Agent 摘要的唯一判据：`jcs-v1:` 加 43 个 Base64URL 字符，严格解码恰为 32 字节，
 * 且解码后重编码与原文逐字相同（非法尾部比特因此不合格）。
 * 受理写入、outbox 领取、恢复与对账的门控都只用这一个函数。
 */
export function isVersionedAgentDigest(text: string): boolean {
  const match = VERSIONED_DIGEST_PATTERN.exec(text);
  if (match === null) return false;
  const body = match[1] ?? '';
  const decoded = Buffer.from(body, 'base64url');
  return decoded.length === 32 && decoded.toString('base64url') === body;
}

/** 旧算法的摘要材料：不加 phase、可选项缺省省略、警告排序；只用于旧行重放与既有非 agent 动作。 */
function legacyDigest(command: ActionCommand): string {
  return digestOf({
    operationId: command.operationId,
    actionId: command.actionId,
    baseRevision: command.baseRevision,
    input: command.input,
    ...(command.confirmationRef === undefined ? {} : { confirmationRef: command.confirmationRef }),
    ...(command.acknowledgedWarningIds === undefined
      ? {}
      : { acknowledgedWarningIds: [...command.acknowledgedWarningIds].sort() }),
  });
}

/**
 * 新版摘要：材料只从校验过的请求装配固定键集合（`phase:"execute"`、动作、版本、操作号、输入，
 * 有值才含确认引用与警告确认），警告保持请求顺序，不含 surfaceId 与任何未声明字段；
 * `requestDigest` 的十六进制转回 32 字节再做无填充 Base64URL。
 */
function versionedDigest(command: ActionCommand): string {
  const material: DispatchIntent = {
    phase: 'execute',
    actionId: command.actionId,
    baseRevision: command.baseRevision,
    operationId: command.operationId,
    input: command.input,
  };
  if (command.confirmationRef !== undefined) material.confirmationRef = command.confirmationRef;
  if (command.acknowledgedWarningIds !== undefined) material.acknowledgedWarningIds = [...command.acknowledgedWarningIds];
  return `${VERSIONED_DIGEST_PREFIX}${Buffer.from(requestDigest(material), 'hex').toString('base64url')}`;
}

/** 规范化失败只捕获 P1a 的 typed error 并映射 INVALID_FIELD（不泄露原值）；其他错误原样抛出，不做 blanket catch。 */
function canonicalResult<T>(compute: () => T): T {
  try {
    return compute();
  } catch (cause) {
    if (cause instanceof CanonicalizationError) throw hostError('INVALID_FIELD', '请求不是可规范化的 JSON');
    throw cause;
  }
}

/** 参数快照里的字段投影；存量记录缺少或损坏时按 INVALID_FIELD 拒绝，不用当前草稿补齐。 */
function fieldsOf(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const fields = params.fields;
  if (!isPlainObject(fields)) throw hostError('INVALID_FIELD', '存量参数快照缺少字段投影', { path: '/params/fields' });
  return fields;
}

/**
 * 模型侧动作文本的材料：严格五键——定位原卡的标识、基线与投影。
 * 与摘要材料是不同类型、不同函数：没有 input、确认凭据、警告或任何可执行指令。
 */
interface AgentActionText {
  actionId: string;
  baseRevision: number;
  operationId: string;
  projection: Record<string, unknown>;
  surfaceId: string;
}

/** 模型侧动作文本：固定前缀、一个 LF 与五键对象的规范 JSON，无额外说明。 */
function agentActionText(input: AgentActionText): string {
  return `${AGENT_ACTION_TEXT_PREFIX}\n${canonicalize(input)}`;
}

/** agent 动作一律按 prepare=required 处理：描述符声明 none 不免除预览确认，新 agent 操作必须明确确认且一次消费。 */
function effectiveDescriptor(descriptor: ActionDescriptor): ActionDescriptor {
  return descriptor.kind === 'agent' && descriptor.prepare !== 'required' ? { ...descriptor, prepare: 'required' } : descriptor;
}

/** 投影逐项的展示行：完整 JSON Pointer、JSON 类型与值；对象与数组完整展开为 JSON 文本。 */
function fieldLines(fields: Record<string, unknown>): string[] {
  return Object.entries(fields).map(([pointer, value]) => {
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    return `${pointer}（${type}）= ${JSON.stringify(value)}`;
  });
}

/** 操作记录的公开回执；回执正文只含宿主认可的脱敏字段。 */
export function receiptOf(operation: OperationRecord): Receipt {
  const receipt: Receipt = {
    operationId: operation.operationId,
    actionId: operation.actionId,
    status: operation.status,
    statusVersion: operation.statusVersion,
    revision: operation.baseRevision,
  };
  if (operation.receipt !== null) receipt.receipt = clone(operation.receipt);
  return receipt;
}

/** 预检记录里进入公开快照的部分。 */
function validationStateOf(record: ValidationRecord): ValidationState {
  return {
    dataRevision: record.dataRevision,
    templateFingerprint: record.templateFingerprint,
    sourceVersion: record.sourceVersion,
    ruleVersion: record.ruleVersion,
    issues: clone(record.issues),
    expiresAt: record.expiresAt,
  };
}

/** 规范化一个结果值：失败时抛协议错误。 */
function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new HostError(result.error);
  return result.value;
}

/** 卡片不在 open 状态时的统一口径：已关闭或到期是 SURFACE_EXPIRED，其余是 ACTION_UNAVAILABLE。 */
export function openProblem(snapshot: SurfaceSnapshot): HostError | null {
  if (snapshot.status === 'open') return null;
  const detail = `当前状态 ${snapshot.status}`;
  return snapshot.status === 'closed' || snapshot.status === 'expired'
    ? hostError('SURFACE_EXPIRED', '卡片已关闭或到期', { detail })
    : hostError('ACTION_UNAVAILABLE', '卡片当前不受理操作', { detail });
}

export class SurfaceService {
  readonly context: HostContext;

  constructor(options: SurfaceServiceOptions) {
    this.context = {
      store: options.store,
      providers: options.providers,
      now: options.now ?? Date.now,
      // 宿主声明目录里的全部组件；与渲染端实际登记的渲染器取交集由客户端完成
      capabilities: options.capabilities ?? {
        protocolMajors: ['1'],
        catalogVersions: ['base/1'],
        components: [...COMPONENT_TYPES],
        layouts: ['inline', 'fullscreen'],
        actions: [],
      },
      limits: options.limits,
      notify: options.notify ?? (() => undefined),
      deliveryTarget: options.deliveryTarget,
    };
  }

  private get store(): OperationStore {
    return this.context.store;
  }

  private now(): number {
    return this.context.now();
  }

  private emit(sessionId: string, event: HostEvent): void {
    try {
      this.context.notify({ sessionId, event });
    } catch {
      // 通知失败不影响已提交的写入
    }
  }

  private notFound(): HostError {
    return hostError('ACCESS_DENIED', '卡片不存在或不可见', { detail: 'not_found' });
  }

  private revisionConflict(record: SurfaceRecord): HostError {
    return hostError('REVISION_CONFLICT', '卡片版本落后，需刷新后重试', {
      detail: 'revision_conflict',
      data: { currentRevision: record.revision },
    });
  }

  /** 工具命令只能由根会话发起：有会话，且不是子代理会话。 */
  private requireRootSession(context: CommandContext): string {
    if (context.sessionId === undefined || context.sessionId.length === 0 || context.sessionIsSubagent) {
      throw hostError('ROOT_CALL_REQUIRED', '只能在根会话里使用交互卡片工具');
    }
    return context.sessionId;
  }

  //#region 工具命令：建卡、更新、关闭

  /** ui_present：创建独立锚点；同一创建调用重放只返回第一次保存的回执，内容不同则冲突。 */
  async present(context: CommandContext, args: Record<string, unknown>): Promise<CommandReceipt> {
    const sessionId = this.requireRootSession(context);
    const scope = scopeOf(sessionId);
    let requestDigest: string;
    let text: string;
    try {
      text = JSON.stringify(args) ?? '';
      requestDigest = digestOf(args);
    } catch {
      throw hostError('INVALID_FIELD', '工具参数不是可规范化的 JSON', { path: `/${PRESENT_TOOL}` });
    }
    const replayed = await this.replayedPresent(scope, context.callId, requestDigest);
    if (replayed !== null) return replayed;

    // 模型给的参数不带类别；内联描述先按 UTF-8 字节数过上限，再按展示意图校验
    if (Buffer.byteLength(text, 'utf8') > (this.context.limits?.inlineBytes ?? DEFAULT_LIMITS.inlineBytes)) {
      throw hostError('LIMIT_EXCEEDED', '内联描述超过上限', { data: { limit: 'inlineBytes' } });
    }
    const intent = unwrap(
      validateIntent({ ...args, kind: 'present' }, this.context.capabilities, this.context.limits),
    );
    if (intent.kind !== 'present') throw hostError('INVALID_FIELD', '意图类别不对', { path: '/kind' });
    const material = this.materialOf(scope, intent);
    const now = this.now();
    const surfaceId = newSurfaceId();
    const validated = unwrap(
      validateSnapshot(
        {
          protocol: 'iui/1.0',
          catalog: 'base/1',
          surfaceId,
          revision: 1,
          status: 'open',
          title: intent.title,
          summary: intent.summary,
          view: material.view,
          data: material.data,
          actions: material.actions,
          origin: material.versions,
        },
        this.context.capabilities,
        this.context.limits,
      ),
    );
    const snapshot = stripTransient(validated);
    const record: SurfaceRecord = {
      scope,
      surfaceId,
      createCallId: context.callId,
      createToolName: PRESENT_TOOL,
      templateRef: material.templateRef,
      revision: 1,
      status: 'open',
      publication: 'pending',
      snapshot,
      initialData: clone(snapshot.data),
      protectedPaths: [...(validated.protected ?? [])],
      createdAt: now,
      updatedAt: now,
      expiresAt: now + (this.context.limits?.draftTtlMs ?? DRAFT_TTL_MS),
    };
    const anchor: AnchorRecord = {
      scope,
      createCallId: context.callId,
      surfaceId,
      createToolName: PRESENT_TOOL,
      publication: 'pending',
      requestDigest,
      resultSeq: null,
      createdAt: now,
      updatedAt: now,
    };
    const validation = makeValidation(record, 1, snapshot.data, material.versions, material.issues, this.context.providers, now);
    try {
      await this.store.transaction(async (tx) => {
        tx.putSurface(record);
        tx.putAnchor(anchor);
        tx.putValidation(validation);
      });
    } catch (cause) {
      // 并发重放同一创建调用：另一个请求已先落库，回到重放判定
      const raced = await this.replayedPresent(scope, context.callId, requestDigest);
      if (raced !== null) return raced;
      throw toHostError(cause);
    }
    return { surfaceId, revision: 1, anchorCallId: context.callId };
  }

  /**
   * 已有同一创建调用的锚点时返回第一次保存的回执；内容不同按冲突拒绝。
   * 重放不新建第二张卡：待核对的创建照旧返回原回执，发布与否只取决于原调用的结果。
   */
  private async replayedPresent(scope: Scope, callId: string, requestDigest: string): Promise<CommandReceipt | null> {
    const anchor = await this.store.getAnchorByCall(scope, callId);
    if (anchor === null) return null;
    if (anchor.requestDigest !== requestDigest) {
      throw hostError('DUPLICATE_CONFLICT', '同一创建调用号带了不同的内容', { detail: 'create_call_mismatch' });
    }
    if (anchor.publication === 'failed') {
      throw hostError('OUTCOME_UNKNOWN', '这次创建没有成功发布，请重新发起', { detail: 'publication_failed' });
    }
    const record = await this.store.getSurface(scope, anchor.surfaceId);
    if (record === null) return null;
    return { surfaceId: record.surfaceId, revision: record.revision, anchorCallId: callId };
  }

  /** 内联卡直接采用模型给出的视图；模板卡经来源引用展开，业务动作按登记的提供方收窄。 */
  private materialOf(scope: Scope, intent: PresentIntent) {
    if (intent.view.template === undefined) {
      const versions = inlineVersions(intent.view);
      return {
        view: intent.view,
        data: clone(intent.data ?? {}),
        actions: narrowActions(intent.view.actions, {
          templateCard: false,
          agentDelivery: this.context.deliveryTarget !== undefined,
          providers: this.context.providers,
        }),
        versions,
        issues: [],
        templateRef: null as string | null,
      };
    }
    const expanded = this.context.providers.expandSource(
      scope,
      intent.view.template,
      intent.sourceRef ?? '',
      this.now(),
    );
    if (!expanded.ok) throw new HostError(expanded.error);
    const card = expanded.value;
    return {
      view: card.view,
      data: clone(card.data),
      actions: card.actions.map((descriptor) =>
        descriptor.kind === 'tool' && !this.context.providers.isExecutableTool(descriptor)
          ? { ...descriptor, executable: false }
          : descriptor,
      ),
      // 模板卡里的业务动作来自获准的模板：快照必须标明来源，协议才会放行 tool 动作
      versions: { templateFingerprint: card.templateFingerprint, sourceVersion: card.sourceVersion, actionSource: 'template' },
      issues: [...card.issues],
      templateRef: intent.view.template as string | null,
    };
  }

  /** ui_update：只改本会话开放卡片里允许 AI 写的值；人工保护值、动作、权限一律不动，整批原子。 */
  async update(context: CommandContext, args: Record<string, unknown>): Promise<CommandReceipt> {
    const sessionId = this.requireRootSession(context);
    const scope = scopeOf(sessionId);
    const intent = unwrap(validateIntent({ ...args, kind: 'update' }, this.context.capabilities, this.context.limits));
    if (intent.kind !== 'update') throw hostError('INVALID_FIELD', '意图类别不对', { path: '/kind' });
    const record = await this.publishedRecord(scope, intent.surfaceId);
    const snapshot = await this.snapshotOf(record);
    const blocked = openProblem(snapshot);
    if (blocked !== null) throw blocked;
    if (intent.baseRevision !== record.revision) throw this.revisionConflict(record);
    const changes = unwrap(validateChanges(intent.changes, snapshot, this.context.limits));
    const aiWritable = new Set(aiWritablePaths(snapshot.view));
    for (const path of changedPaths(changes)) {
      if (!aiWritable.has(path)) {
        throw hostError('INVALID_FIELD', `路径不允许 AI 写入：${path}`, { path, detail: 'not_ai_writable' });
      }
      if (record.protectedPaths.some((protectedPath) => overlaps(path, protectedPath))) {
        throw hostError('ACCESS_DENIED', '路径已被用户修改，AI 不能覆盖', { path, detail: 'human_protected' });
      }
    }
    if (changes.some((change) => change.op === 'resetAll') && record.protectedPaths.length > 0) {
      throw hostError('ACCESS_DENIED', '卡片上有用户修改，AI 不能整卡还原', {
        path: '/changes/0',
        detail: 'human_protected',
      });
    }
    // 整批原子：任一路径不合法都在上面抛出，这里才开始改数据；AI 更新不改人工保护
    const updated = await this.commitChanges(record, snapshot, applyChanges(record, changes, 'ai'));
    return { surfaceId: record.surfaceId, revision: updated.revision, anchorCallId: record.createCallId };
  }

  /** ui_close：只关闭允许模型关闭、且没有人工未提交变更的展示卡；无法撤销业务操作。 */
  async close(context: CommandContext, args: Record<string, unknown>): Promise<CommandReceipt> {
    const sessionId = this.requireRootSession(context);
    const scope = scopeOf(sessionId);
    const intent = unwrap(validateIntent({ ...args, kind: 'close' }, this.context.capabilities, this.context.limits));
    if (intent.kind !== 'close') throw hostError('INVALID_FIELD', '意图类别不对', { path: '/kind' });
    const record = await this.publishedRecord(scope, intent.surfaceId);
    const snapshot = await this.snapshotOf(record);
    const blocked = openProblem(snapshot);
    if (blocked !== null) throw blocked;
    if (intent.baseRevision !== record.revision) throw this.revisionConflict(record);
    if (record.protectedPaths.length > 0) {
      throw hostError('HUMAN_CHANGES_PENDING', '卡片上有用户尚未提交的修改，模型不能关闭', {
        detail: 'human_changes_pending',
      });
    }
    const updated = await this.commitStatus(record, unwrap(nextSurfaceStatus(record.status, 'close')));
    this.emit(record.scope.sessionId, { type: 'ui_closed', surfaceId: record.surfaceId, revision: updated.revision });
    return { surfaceId: record.surfaceId, revision: updated.revision, anchorCallId: record.createCallId };
  }

  //#endregion

  //#region 读取、保存、准备与受理

  /** 经授权的最新快照、初值与能力；不可见的卡片按不存在处理，不泄露它是否存在。 */
  async load(sessionId: string, surfaceId: string, createCallId?: string): Promise<SurfaceEnvelope> {
    const record = await this.visibleRecord(scopeOf(sessionId), surfaceId, createCallId);
    return this.envelopeOf(record);
  }

  /** 按字段的类型化变更保存；保存按期望版本条件更新并增加一次版本，变更按编号去重。 */
  async save(sessionId: string, surfaceId: string, mutation: Mutation): Promise<SurfaceEnvelope> {
    const scope = scopeOf(sessionId);
    let digest: string;
    try {
      digest = mutationDigest(mutation);
    } catch {
      throw hostError('INVALID_FIELD', '变更不是可规范化的 JSON', { path: '/changes' });
    }
    const record = await this.visibleRecord(scope, surfaceId);
    const replayed = await this.replayedMutation(record, mutation.mutationId, digest);
    if (replayed !== null) return replayed;
    const snapshot = await this.snapshotOf(record);
    const blocked = openProblem(snapshot);
    if (blocked !== null) throw blocked;
    if (mutation.baseRevision !== record.revision) throw this.revisionConflict(record);
    const changes = unwrap(validateChanges(mutation.changes, snapshot, this.context.limits));
    // 受保护是防 AI 的，不是锁本人的：用户可以继续改或还原受保护路径
    const userWritable = new Set(userWritablePaths(snapshot.view));
    for (const path of changedPaths(changes)) {
      if (!userWritable.has(path)) {
        throw hostError('ACCESS_DENIED', `路径不允许用户写入：${path}`, { path });
      }
    }
    const applied = applyChanges(record, changes, 'user');
    const updated = await this.commitChanges(record, snapshot, applied, { mutation, digest });
    return this.envelopeOf(updated);
  }

  /** 重试同一变更返回原结果；同一编号不同内容按冲突拒绝。 */
  private async replayedMutation(record: SurfaceRecord, mutationId: string, digest: string): Promise<SurfaceEnvelope | null> {
    const existing = await this.store.getMutation(record.scope, record.surfaceId, mutationId);
    if (existing === null) return null;
    if (existing.requestDigest !== digest) {
      throw hostError('DUPLICATE_CONFLICT', '同一变更编号带了不同的内容', { detail: 'mutation_mismatch' });
    }
    return {
      snapshot: clone(existing.result),
      initialData: clone(record.initialData),
      capabilities: this.context.capabilities,
      ruleVersion: existing.result.validation?.ruleVersion ?? '',
    };
  }

  /** 提交前的确认：宿主生成操作摘要、必需警告与短期一次性确认引用；不改卡片数据和版本。 */
  async prepare(
    sessionId: string,
    surfaceId: string,
    request: { actionId: string; baseRevision: number; input: Record<string, unknown> },
  ): Promise<Confirmation> {
    const scope = scopeOf(sessionId);
    const record = await this.visibleRecord(scope, surfaceId);
    const snapshot = await this.snapshotOf(record);
    const blocked = openProblem(snapshot);
    if (blocked !== null) throw blocked;
    const descriptor = this.descriptorOf(snapshot, request.actionId);
    const binding = this.bindingOf(descriptor);
    if (binding === null) throw this.actionUnavailable(request.actionId);
    if (request.baseRevision !== snapshot.revision) throw this.revisionConflict(record);
    const prepared = prepareOperation({
      scope,
      snapshot,
      binding,
      descriptor,
      input: request.input,
      validation: snapshot.validation,
      now: this.now(),
    });
    if (!prepared.ok) throw new HostError(prepared.error);
    const prepareId = newPrepareId();
    const warnings = (snapshot.validation?.issues ?? []).filter((issue) => issue.severity === 'warning');
    // 字节与路径项上限在创建或取代确认之前判定：超限不签发确认引用，此前有效确认不被取代
    const fields = fieldsOf(prepared.value.params);
    const fieldLimit = this.context.limits?.fields ?? DEFAULT_LIMITS.fields;
    if (Object.keys(fields).length > fieldLimit) {
      throw hostError('LIMIT_EXCEEDED', `投影路径项超过上限 ${fieldLimit}`, { data: { limit: 'fields' } });
    }
    const projectionBytes = canonicalResult(() => Buffer.byteLength(canonicalize(fields), 'utf8'));
    if (projectionBytes > MAX_PROJECTION_BYTES) {
      throw hostError('LIMIT_EXCEEDED', `投影超过 ${MAX_PROJECTION_BYTES} 字节`, { data: { limit: 'projectionBytes' } });
    }
    const summary = this.confirmSummary(binding, fields, warnings);
    if (Buffer.byteLength(summary, 'utf8') > MAX_SUMMARY_BYTES) {
      throw hostError('LIMIT_EXCEEDED', `确认摘要超过 ${MAX_SUMMARY_BYTES} 字节`, { data: { limit: 'summaryBytes' } });
    }
    await this.store.transaction(async (tx) => {
      // 重复准备使本动作旧的确认引用失效
      tx.supersedePrepares(scope, surfaceId, request.actionId, prepareId);
      tx.putPrepare(
        prepareRecordFrom(prepared.value, {
          prepareId,
          frozenInput: clone(request.input),
          issues: [],
          warnings,
          createdAt: this.now(),
        }),
      );
    });
    return {
      actionId: request.actionId,
      revision: prepared.value.revision,
      summary,
      issues: [],
      warnings,
      confirmationRef: prepared.value.confirmationRef,
      confirmationExpiresAt: prepared.value.confirmationExpiresAt,
    };
  }

  /**
   * 确认文案：agent 动作逐项显示将发回同一 Agent 的字段投影（与准备记录冻结的字段同源），
   * 另列动作与警告，空投影明确显示“无字段”；业务动作只显示将执行的操作。
   */
  private confirmSummary(binding: ActionBinding, fields: Record<string, unknown>, warnings: readonly Issue[]): string {
    const action = binding.kind === 'agent' ? '继续对话并发送' : `执行 ${binding.providerId} · ${binding.operation}`;
    if (binding.kind !== 'agent') return action;
    const lines = fieldLines(fields);
    const acknowledged = warnings.map((warning) => warning.message).join('；');
    return [
      '以下字段将发回同一 Agent 并进入会话记录：',
      ...(lines.length > 0 ? lines : ['无字段']),
      `动作：${action}`,
      ...(acknowledged.length > 0 ? [`警告：${acknowledged}`] : []),
    ].join('\n');
  }

  /**
   * 受理一次操作：先按操作号查去重记录，命中时只由已存摘要前缀选算法比对并回放；
   * 未命中才装配摘要并过当前动作、绑定、版本与确认门禁，通过后在事务里消费确认、写操作账并登记执行任务。
   * 同一操作号重试返回同一操作，带了不同内容则冲突。外部调用在事务之外按操作号执行。
   */
  async accept(sessionId: string, surfaceId: string, command: ActionCommand): Promise<Receipt> {
    const scope = scopeOf(sessionId);
    const record = await this.visibleRecord(scope, surfaceId);
    // 查重先于一切当前动作、绑定、版本与确认检查：旧回执照常回放，不另做一次执行授权
    const existing = await this.store.getOperation(scope, surfaceId, command.operationId);
    if (existing !== null) return this.sameOperation(existing, command);

    const snapshot = await this.snapshotOf(record);
    const descriptor = this.descriptorOf(snapshot, command.actionId);
    // 新 agent 操作写带版本摘要，既有 tool/local 沿用旧摘要契约；不可规范化的请求在任何写入之前拒绝
    const digest = this.requestDigestOf(command, descriptor.kind === 'agent');
    const binding = this.bindingOf(descriptor);
    if (binding === null) throw this.actionUnavailable(command.actionId);
    // 请求版本、当前版本与准备版本三者一致；不以待当前版本覆盖请求版本
    if (command.baseRevision !== snapshot.revision) throw this.revisionConflict(record);
    const intent = unwrap(
      buildDispatchIntent('execute', snapshot, command.actionId, command.input, {
        operationId: command.operationId,
        ...(command.confirmationRef === undefined ? {} : { confirmationRef: command.confirmationRef }),
        ...(command.acknowledgedWarningIds === undefined
          ? {}
          : { acknowledgedWarningIds: [...command.acknowledgedWarningIds] }),
      }),
    );
    const prepared = await this.prepareRecordFor(record, descriptor, command);
    const approval = validateExecute({
      scope,
      snapshot,
      binding,
      descriptor,
      prepared: toConfirmationRecord(prepared),
      request: intent,
      validation: snapshot.validation,
      now: this.now(),
    });
    if (!approval.ok) throw new HostError(approval.error);
    const delivery =
      descriptor.kind === 'agent' ? this.deliveryFor(snapshot, approval.value.params, command) : null;

    const now = this.now();
    const operation: OperationRecord = {
      scope,
      surfaceId,
      operationId: command.operationId,
      actionId: command.actionId,
      kind: descriptor.kind,
      baseRevision: snapshot.revision,
      requestDigest: digest,
      frozenInput: clone(command.input),
      params: { ...approval.value.params },
      paramsDigest: prepared.paramsDigest,
      requiredWarningIds: [...approval.value.requiredWarningIds],
      acknowledgedWarningIds: [...(intent.acknowledgedWarningIds ?? [])],
      delivery,
      prepareId: prepared.prepareId,
      status: 'pending',
      statusVersion: 1,
      downstreamRequestId: command.operationId,
      receipt: null,
      items: [],
      errorCode: null,
      createdAt: now,
      updatedAt: now,
    };
    const task = {
      kind: 'execute' as const,
      scope,
      surfaceId,
      operationId: command.operationId,
      payload: {},
      claimEpoch: 0,
      attempt: 0,
      claimUntil: null,
      createdAt: now,
      completedAt: null,
    };
    const raced = await this.store.transaction(async (tx) => {
      const concurrent = tx.getOperation(scope, surfaceId, command.operationId);
      if (concurrent !== null) return concurrent;
      if (!tx.consumePrepare(scope, surfaceId, prepared.prepareId)) {
        throw hostError('CONFIRMATION_STALE', '确认已被使用，请重新确认', { path: '/confirmationRef' });
      }
      tx.putOperation(operation);
      tx.enqueueOutbox(task);
      if (binding.terminal) {
        // 终结型写操作受理后锁定卡片，等待下游结果
        const submitting = unwrap(nextSurfaceStatus(record.status, 'submit'));
        if (!tx.updateSurface(scope, surfaceId, record.revision, withStatus(record, submitting, now))) {
          const current = tx.getSurface(scope, surfaceId);
          throw current === null ? this.notFound() : this.revisionConflict(current);
        }
      }
      return null;
    });
    if (raced !== null) return this.sameOperation(raced, command);
    this.emit(scope.sessionId, {
      type: 'ui_operation',
      surfaceId,
      revision: snapshot.revision,
      operationId: command.operationId,
      statusVersion: 1,
    });
    return receiptOf(operation);
  }

  /** 请求摘要：versioned 为真按新版规则，否则按旧算法；规范化失败只捕获 typed error 并映射 INVALID_FIELD。 */
  private requestDigestOf(command: ActionCommand, versioned: boolean): string {
    return canonicalResult(() => (versioned ? versionedDigest(command) : legacyDigest(command)));
  }

  /** 同键匹配只回放原回执：算法由已存摘要前缀唯一选定，`jcs-v1:` 不回退旧算法，旧行不用新算法重算。 */
  private sameOperation(existing: OperationRecord, command: ActionCommand): Receipt {
    if (existing.requestDigest !== this.requestDigestOf(command, isVersionedAgentDigest(existing.requestDigest))) {
      throw hostError('DUPLICATE_CONFLICT', '同一操作号带了不同的内容', { detail: 'operation_mismatch' });
    }
    return receiptOf(existing);
  }

  /**
   * 操作查询：返回处理中或终态；未知不表示失败。
   * 先核同作用域的卡片存在且已发布：卡片与操作账没有外键，旧回执不得脱离卡片读出。
   */
  async operation(sessionId: string, surfaceId: string, operationId: string): Promise<Receipt> {
    const scope = scopeOf(sessionId);
    await this.publishedSurface(scope, surfaceId);
    const operation = await this.store.getOperation(scope, surfaceId, operationId);
    if (operation === null) throw this.notFound();
    return receiptOf(operation);
  }

  //#endregion

  //#region 共用：可见性、快照与提交

  /** 调用归属：路径里的卡片必须属于该会话；给了创建调用号时还必须与锚点一致。 */
  async visibleRecord(scope: Scope, surfaceId: string, createCallId?: string): Promise<SurfaceRecord> {
    return this.expireIfNeeded(await this.publishedSurface(scope, surfaceId, createCallId));
  }

  /**
   * 可见性判定的基础部分：卡片必须存在于该作用域、属于该会话且已发布。
   * 不续期也不推进卡片版本：纯查询不改卡片状态，到期只在续期路径落一次。
   */
  private async publishedSurface(scope: Scope, surfaceId: string, createCallId?: string): Promise<SurfaceRecord> {
    const record = await this.store.getSurface(scope, surfaceId);
    if (record === null || (createCallId !== undefined && record.createCallId !== createCallId)) {
      throw this.notFound();
    }
    if (record.publication !== 'published') {
      throw hostError('ACCESS_DENIED', '卡片不可见', { detail: 'unpublished' });
    }
    return record;
  }

  /** 工具命令只能作用于已发布的卡片：待核对的创建不接受后续命令。 */
  private async publishedRecord(scope: Scope, surfaceId: string): Promise<SurfaceRecord> {
    return this.visibleRecord(scope, surfaceId);
  }

  /** 读不续期：到期只在这里落一次状态，不改动到期时刻。 */
  private async expireIfNeeded(record: SurfaceRecord): Promise<SurfaceRecord> {
    if (record.status !== 'open' || record.expiresAt === null || this.now() < record.expiresAt) return record;
    return this.commitStatus(record, unwrap(nextSurfaceStatus('open', 'expire')));
  }

  /** 只改状态的条件更新：版本加一，通知订阅者卡片已变。 */
  private async commitStatus(record: SurfaceRecord, status: SurfaceRecord['status']): Promise<SurfaceRecord> {
    const updated = withStatus(record, status, this.now());
    await this.store.transaction(async (tx) => {
      if (!tx.updateSurface(record.scope, record.surfaceId, record.revision, updated)) {
        const current = tx.getSurface(record.scope, record.surfaceId);
        throw current === null ? this.notFound() : this.revisionConflict(current);
      }
    });
    return updated;
  }

  /** 保存与 AI 更新的共用提交：复核候选快照、记录预检、条件更新，保存时登记变更去重。 */
  private async commitChanges(
    record: SurfaceRecord,
    snapshot: SurfaceSnapshot,
    applied: { data: Record<string, unknown>; protectedPaths: string[] },
    mutation?: { mutation: Mutation; digest: string },
  ): Promise<SurfaceRecord> {
    const { scope, surfaceId } = record;
    const validated = unwrap(
      validateSnapshot(
        { ...stripTransient(snapshot), data: applied.data, revision: record.revision + 1, protected: applied.protectedPaths },
        this.context.capabilities,
        this.context.limits,
      ),
    );
    const now = this.now();
    const updated: SurfaceRecord = {
      ...record,
      revision: record.revision + 1,
      snapshot: stripTransient(validated),
      protectedPaths: validated.protected ?? applied.protectedPaths,
      updatedAt: now,
    };
    const origin = record.snapshot.origin;
    const validation = makeValidation(
      record,
      updated.revision,
      updated.snapshot.data,
      {
        templateFingerprint: origin?.templateFingerprint ?? '',
        sourceVersion: origin?.sourceVersion ?? '',
      },
      [],
      this.context.providers,
      now,
    );
    const committed = await this.store.transaction(async (tx) => {
      if (mutation !== undefined) {
        const existing = tx.getMutation(scope, surfaceId, mutation.mutation.mutationId);
        if (existing !== null) return existing;
      }
      if (!tx.updateSurface(scope, surfaceId, record.revision, updated)) {
        const current = tx.getSurface(scope, surfaceId);
        throw current === null ? this.notFound() : this.revisionConflict(current);
      }
      tx.putValidation(validation);
      if (mutation !== undefined) {
        tx.putMutation({
          scope,
          surfaceId,
          mutationId: mutation.mutation.mutationId,
          baseRevision: mutation.mutation.baseRevision,
          requestDigest: mutation.digest,
          resultRevision: updated.revision,
          result: { ...clone(updated.snapshot), revision: updated.revision, status: updated.status, validation },
          createdAt: now,
        });
      }
      return null;
    });
    if (committed !== null) {
      if (committed.requestDigest !== mutation?.digest) {
        throw hostError('DUPLICATE_CONFLICT', '同一变更编号带了不同的内容', { detail: 'mutation_mismatch' });
      }
      return { ...record, revision: committed.resultRevision };
    }
    this.emit(record.scope.sessionId, { type: 'ui_updated', surfaceId, revision: updated.revision });
    return updated;
  }

  /**
   * 当前公开快照：落库的视图与数据，加上仍然有效的预检和已知回执；
   * agent 动作一律按 prepare=required 给出，准备、受理与浏览器看到同一份有效描述符。
   */
  async snapshotOf(record: SurfaceRecord): Promise<SurfaceSnapshot> {
    const validation = await this.freshValidation(record);
    const operations = await this.store.listOperations(record.scope, record.surfaceId);
    const snapshot: SurfaceSnapshot = {
      ...clone(record.snapshot),
      revision: record.revision,
      status: record.status,
      protected: [...record.protectedPaths],
      actions: record.snapshot.actions.map(effectiveDescriptor),
    };
    // 升级前落库的模板卡没有来源标记：按模板引用在读取结果里补上，下次写入随快照落库；这里不做迁移
    if (record.templateRef !== null && snapshot.origin?.actionSource === undefined) {
      snapshot.origin = { ...snapshot.origin, actionSource: 'template' };
    }
    if (validation !== null) snapshot.validation = validationStateOf(validation);
    if (operations.length > 0) snapshot.receipts = operations.map(receiptOf);
    return snapshot;
  }

  /** 当前版本仍然有效的预检；开放卡片没有或已过期时重新预检并记录（不改变版本）。 */
  private async freshValidation(record: SurfaceRecord): Promise<ValidationRecord | null> {
    const latest = await this.store.latestValidation(record.scope, record.surfaceId);
    if (latest !== null && latest.dataRevision === record.revision && Date.parse(latest.expiresAt) > this.now()) {
      return latest;
    }
    if (record.status !== 'open') return latest !== null && latest.dataRevision === record.revision ? latest : null;
    const origin = record.snapshot.origin;
    const made = makeValidation(
      record,
      record.revision,
      record.snapshot.data,
      { templateFingerprint: origin?.templateFingerprint ?? '', sourceVersion: origin?.sourceVersion ?? '' },
      [],
      this.context.providers,
      this.now(),
    );
    await this.store.transaction(async (tx) => {
      tx.putValidation(made);
    });
    return made;
  }

  private envelopeOf(record: SurfaceRecord): Promise<SurfaceEnvelope> {
    return this.snapshotOf(record).then((snapshot) => ({
      snapshot,
      initialData: clone(record.initialData),
      capabilities: this.context.capabilities,
      ruleVersion: snapshot.validation?.ruleVersion ?? '',
    }));
  }

  private descriptorOf(snapshot: SurfaceSnapshot, actionId: string): ActionDescriptor {
    const descriptor = snapshot.actions.find((action) => action.id === actionId);
    if (descriptor === undefined) throw this.actionUnavailable(actionId);
    return descriptor;
  }

  private actionUnavailable(actionId: string): HostError {
    return hostError('ACTION_UNAVAILABLE', `动作当前不可用：${actionId}`, { path: `/actions/${actionId}` });
  }

  /** 动作绑定：普通对话动作按描述符动态生成；业务动作只认已登记的 tool 绑定；本地动作不经宿主。 */
  bindingOf(descriptor: ActionDescriptor): ActionBinding | null {
    if (!descriptor.executable) return null;
    if (descriptor.kind === 'agent') {
      return {
        actionId: descriptor.id,
        kind: 'agent',
        providerId: '',
        operation: '',
        readPaths: [...(descriptor.read ?? [])],
        sideEffect: 'none',
        terminal: false,
        prepare: 'required',
        idempotent: false,
        reconcilable: false,
        bindingVersion: AGENT_BINDING_VERSION,
      };
    }
    if (descriptor.kind === 'tool') {
      const binding = this.context.providers.bindingFor(descriptor.id);
      return binding !== undefined && binding.kind === 'tool' ? binding : null;
    }
    return null;
  }

  /** 执行所需的准备记录：要求确认的按确认引用找；无需确认的取同动作最新的一条。 */
  private async prepareRecordFor(
    record: SurfaceRecord,
    descriptor: ActionDescriptor,
    command: ActionCommand,
  ): Promise<PrepareRecord> {
    const stale = (): HostError =>
      hostError('CONFIRMATION_STALE', '确认缺失或已失效，请重新确认', { path: '/confirmationRef' });
    const { scope, surfaceId } = record;
    if (descriptor.prepare === 'required') {
      const ref = command.confirmationRef;
      if (ref === undefined) throw stale();
      const found = await this.store.transaction((tx) =>
        Promise.resolve(tx.getPrepareByConfirmation(scope, surfaceId, ref)),
      );
      // 确认是对准备时的版本签发的：卡片版本已前进就不能再用，也不拿当前草稿补齐
      if (
        found === null ||
        found.actionId !== command.actionId ||
        found.consumed ||
        found.superseded ||
        found.revision !== record.revision
      ) {
        throw stale();
      }
      return found;
    }
    const latest = await this.store.transaction((tx) =>
      Promise.resolve(tx.latestPrepare(scope, surfaceId, command.actionId)),
    );
    if (latest === null || latest.superseded || latest.revision !== record.revision) throw stale();
    return latest;
  }

  /**
   * 受理时冻结 agent 投递的消息：模型侧动作文本只用执行门禁通过的冻结字段投影（不重读草稿），
   * 消息 ID 由操作号确定；整段文本（含前缀与 LF）超过字节上限在写操作账与入待办之前拒绝，不截断。
   */
  private deliveryFor(
    snapshot: SurfaceSnapshot,
    params: Readonly<Record<string, unknown>>,
    command: Pick<ActionCommand, 'operationId' | 'actionId'>,
  ): Record<string, unknown> {
    const text = canonicalResult(() =>
      agentActionText({
        actionId: command.actionId,
        baseRevision: snapshot.revision,
        operationId: command.operationId,
        projection: fieldsOf(params),
        surfaceId: snapshot.surfaceId,
      }),
    );
    if (Buffer.byteLength(text, 'utf8') > MAX_ACTION_TEXT_BYTES) {
      throw hostError('LIMIT_EXCEEDED', `动作文本超过 ${MAX_ACTION_TEXT_BYTES} 字节`, {
        data: { limit: 'actionTextBytes' },
      });
    }
    const message: DeliveryMessage = {
      id: deliveryMessageId(command.operationId),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    };
    return { message };
  }
}
