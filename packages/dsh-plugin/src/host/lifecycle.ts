/**
 * 操作生命周期（P04）：发布对账、outbox 执行、崩溃恢复对账与到期清理。
 *
 * 与领域服务共用同一份宿主依赖。外部调用与消息投递永远在数据库事务之外按操作号执行；
 * 每次结果都在事务里与 outbox 任务一并落库，崩溃后只按原快照与原操作号补做或对账：
 * 结果未知时不重发；能证明从未执行过的才补做，曾被领取过的一律只按原操作号对账。
 */
import { nextOperationStatus, nextSurfaceStatus, summarizeItems, type OperationEvent, type ProviderResult, type SurfaceEvent } from '@iui/core';
import type { HostEvent, IUIErrorCode, OperationStatus } from '@iui/protocol';
import { canonicalize, IUI_ERRORS } from '@iui/protocol';
import { withStatus } from './card-material.js';
import { OUTBOX_BATCH, PENDING_PUBLISH_TIMEOUT_MS } from './constants.js';
import { isPlainObject, type OperationRecord, type OutboxTask } from './operations.js';
import type { SurfaceRecord } from './operations.js';
import { isVersionedAgentDigest, scopeOf, type DeliveryMessage, type HostContext, type HostNotice } from './service.js';

/** 一条已提交的 tool/result，作为发布或刷新卡片的证据。 */
export interface ResultEvidence {
  sessionId: string;
  seq: number;
  callId: string;
  toolName: string;
  isError: boolean;
}

/** 操作结果对应的卡片事件：终结型写操作由它驱动卡片从提交中走向终态或回到开放。 */
const SURFACE_EVENT_BY_STATUS: Readonly<Record<OperationStatus, SurfaceEvent>> = {
  succeeded: 'confirmed',
  partial: 'reconcile_partial',
  failed: 'rejected',
  unknown: 'uncertain',
  pending: 'submit',
};

/** 对账结果对应的事件：操作与卡片在 unknown / 待核对上都只接受这三条对账边。 */
const RECONCILE_EVENT_BY_STATUS: Partial<Record<OperationStatus, OperationEvent & SurfaceEvent>> = {
  succeeded: 'reconcile_ok',
  partial: 'reconcile_partial',
  failed: 'reconcile_none',
};

/**
 * 生命周期的宿主可选依赖。
 *
 * 会话复核是可选能力：宿主没有它时行为与从前完全一致；给了就在首次执行或首次投递前复验一次。
 */
export interface LifecycleOptions {
  /**
   * 会话当前是否仍可见（授权复核）。失权或复核不可用都不再向该会话发送；
   * 已在途的结果未知记录仍按原操作号对账，不受复核影响。
   */
  sessionVisible?: (sessionId: string) => Promise<boolean>;
}

export class OperationLifecycle {
  private readonly context: HostContext;
  private readonly options: LifecycleOptions;
  private running: Promise<void> | null = null;

  constructor(context: HostContext, options: LifecycleOptions = {}) {
    this.context = context;
    this.options = options;
  }

  private get store() {
    return this.context.store;
  }

  private emit(sessionId: string, event: HostEvent): void {
    try {
      this.context.notify({ sessionId, event } satisfies HostNotice);
    } catch {
      // 通知失败不影响已提交的写入
    }
  }

  /**
   * 发布对账：只有匹配会话、工具名与调用 ID 的已提交成功 tool/result 才把待核对的创建发布成卡片。
   * 失败的结果不提升：待核对的创建连同数据一起删除，锚点记为失败；已发布的卡片不因后续结果回退。
   */
  async publishResult(evidence: ResultEvidence): Promise<void> {
    const scope = scopeOf(evidence.sessionId);
    const anchor = await this.store.getAnchorByCall(scope, evidence.callId);
    if (anchor === null || anchor.createToolName !== evidence.toolName || anchor.publication !== 'pending') return;
    const now = this.context.now();
    if (evidence.isError) {
      await this.store.transaction(async (tx) => {
        tx.deleteSurface(scope, anchor.surfaceId);
        tx.updateAnchor(scope, anchor.createCallId, 'pending', { ...anchor, publication: 'failed', updatedAt: now });
      });
      return;
    }
    await this.store.transaction(async (tx) => {
      const record = tx.getSurface(scope, anchor.surfaceId);
      if (record === null) return;
      tx.updateSurface(scope, anchor.surfaceId, record.revision, { ...record, publication: 'published', updatedAt: now });
      tx.updateAnchor(scope, anchor.createCallId, 'pending', {
        ...anchor,
        publication: 'published',
        resultSeq: evidence.seq,
        updatedAt: now,
      });
    });
    this.emit(evidence.sessionId, { type: 'ui_created', surfaceId: anchor.surfaceId, revision: 1 });
  }

  /**
   * 会话在本进程里变活跃时，用它已加载的日志给该会话的待核对创建对账；没有证据的保持待核对。
   * 同时核对本会话里结果未知的 agent 投递：日志里出现受理时冻结的那条 user/message，
   * 就是投递已经发生的证据，命中即按成功结算；核对不到就保持待核。
   * 这条路径只读日志、只结算不投递，也不跨会话、不碰业务动作。
   */
  async reconcileSession(session: { id: string; events(): readonly { seq: number; type: string; data: unknown }[] }): Promise<void> {
    const pending = (await this.store.transaction((tx) => Promise.resolve(tx.listAnchors('pending')))).filter(
      (anchor) => anchor.scope.sessionId === session.id,
    );
    // 结果未知的 agent 投递：只有受理时冻结了投递消息的记录才可能被日志证据结算
    const deliveries: Array<{ operation: OperationRecord; message: DeliveryMessage }> = [];
    for (const item of this.store.listRecoverable(this.context.now())) {
      if (item.scope.sessionId !== session.id) continue;
      const operation = await this.store.getOperation(item.scope, item.surfaceId, item.operationId);
      if (operation === null || operation.kind !== 'agent' || operation.status !== 'unknown') continue;
      const message = deliveryMessageOf(operation);
      if (message === null) continue;
      deliveries.push({ operation, message });
    }
    if (pending.length === 0 && deliveries.length === 0) return;
    const events = session.events();
    for (const anchor of pending) {
      // 证据必须同时匹配会话、工具名与调用号：先找到同调用号的 tool/call 且工具名一致，再找它的结果
      const called = events.some(
        (event) =>
          event.type === 'tool/call' && toolCallIdOf(event.data) === anchor.createCallId && toolNameOf(event.data) === anchor.createToolName,
      );
      if (!called) continue;
      const hit = events.find((event) => event.type === 'tool/result' && toolCallIdOf(event.data) === anchor.createCallId);
      if (hit === undefined) continue;
      await this.publishResult({
        sessionId: session.id,
        seq: hit.seq,
        callId: anchor.createCallId,
        toolName: anchor.createToolName,
        isError: toolResultFailed(hit.data),
      });
    }
    if (deliveries.length === 0) return;
    // 日志里出现过的 user/message 消息 ID：受理时冻结的那条在其中就是投递证据
    const logged = new Set<string>();
    for (const event of events) {
      if (event.type !== 'user/message' || !isPlainObject(event.data)) continue;
      if (typeof event.data.id === 'string') logged.add(event.data.id);
    }
    for (const { operation, message } of deliveries) {
      if (!logged.has(message.id)) continue;
      await this.settle(operation, { status: 'succeeded', receipt: { delivered: true, messageId: message.id } }, null);
    }
  }

  /** 到期与未发布清理：读不续期；待核对超过上限的创建连同数据一起删除。 */
  async cleanupExpired(): Promise<void> {
    const now = this.context.now();
    for (const record of await this.store.transaction((tx) => Promise.resolve(tx.listSurfaces()))) {
      if (record.publication === 'pending') {
        if (now >= record.createdAt + PENDING_PUBLISH_TIMEOUT_MS) await this.abandon(record, now);
        continue;
      }
      if (record.status === 'open' && record.expiresAt !== null && now >= record.expiresAt) {
        const expired = withStatus(record, 'expired', now);
        const done = await this.store.transaction(async (tx) =>
          tx.updateSurface(record.scope, record.surfaceId, record.revision, expired),
        );
        if (done) {
          this.emit(record.scope.sessionId, { type: 'ui_closed', surfaceId: record.surfaceId, revision: expired.revision });
        }
      }
    }
  }

  /** 放弃一条待核对的创建：删除卡片数据，锚点记为失败。 */
  private async abandon(record: SurfaceRecord, now: number): Promise<void> {
    await this.store.transaction(async (tx) => {
      tx.deleteSurface(record.scope, record.surfaceId);
      const anchor = tx.getAnchorByCall(record.scope, record.createCallId);
      if (anchor !== null && anchor.publication === 'pending') {
        tx.updateAnchor(record.scope, record.createCallId, 'pending', { ...anchor, publication: 'failed', updatedAt: now });
      }
    });
  }

  /** 领取并执行已登记的操作。同一时刻只有一个执行循环；并发调用等待同一个循环。 */
  runOutbox(): Promise<void> {
    if (this.running !== null) return this.running;
    const run = this.drain().finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async drain(): Promise<void> {
    for (;;) {
      const tasks = await this.store.claimOutbox(OUTBOX_BATCH, this.context.now());
      if (tasks.length === 0) return;
      for (const task of tasks) await this.executeTask(task);
    }
  }

  private async executeTask(task: OutboxTask): Promise<void> {
    const operation = await this.store.getOperation(task.scope, task.surfaceId, task.operationId);
    if (operation === null || operation.status !== 'pending') {
      await this.store.completeOutbox(task, this.context.now());
      return;
    }
    if (operation.kind === 'agent') {
      await this.executeAgentTask(operation, task);
      return;
    }
    // 曾被领取过的任务：前一持有人可能已经把请求发出去，重领只按原操作号对账，不再执行
    if (task.attempt >= 2) {
      const result = await this.context.providers.reconcile(operation);
      await this.settle(operation, result, task);
      return;
    }
    // 首次执行前复核会话：失权或复核不可用都不再向该会话发送
    const allowed = await this.checkSession(operation.scope.sessionId);
    if (!allowed.ok) {
      await this.refuseOrHold(operation, allowed, task);
      return;
    }
    const result = await this.context.providers.executeFrozen(operation);
    await this.settle(operation, result, task);
  }

  /**
   * agent 动作的投递：版本门控先于一切投递动作。
   * 只有带版本摘要的记录可首次投递：先只读核对收件箱与会话日志（消息 ID 由操作号确定），
   * 再在事务里预留（pending → unknown、statusVersion + 1，并完成 outbox）；
   * 只有预留成功的唯一领取者能投递一次。摘要不合格的记录只读核对，保持 pending 待核，不预留也不投递。
   */
  private async executeAgentTask(operation: OperationRecord, task: OutboxTask): Promise<void> {
    if (!isVersionedAgentDigest(operation.requestDigest)) return;
    const message = deliveryMessageOf(operation);
    if (message === null) {
      await this.settle(operation, { status: 'failed', receipt: { code: 'HOST_UNAVAILABLE', message: '受理时没有冻结投递消息' } }, task);
      return;
    }
    const target = this.context.deliveryTarget?.(operation.scope.sessionId);
    if (target === undefined) {
      await this.settle(operation, { status: 'failed', receipt: { code: 'RUN_NOT_ACTIVE', message: '会话未激活，请先恢复会话再继续' } }, task);
      return;
    }
    // 同一消息还在收件箱或已进入日志：只结算，不重复排队
    if (target.inboxHas(message.id) || target.logHasMessage(message.id)) {
      await this.settle(operation, { status: 'succeeded', receipt: { delivered: true, messageId: message.id } }, task);
      return;
    }
    // 首次投递前复核会话：失权或复核不可用都不再向该会话投递
    const allowed = await this.checkSession(operation.scope.sessionId);
    if (!allowed.ok) {
      await this.refuseOrHold(operation, allowed, task);
      return;
    }
    const reserved = await this.reserveDelivery(operation, task);
    if (reserved === null) return;
    let result: ProviderResult;
    try {
      target.deliver(message);
      result = { status: 'succeeded', receipt: { delivered: true, messageId: message.id } };
    } catch (error) {
      // 投递抛错时不知道是否已入队：按未知处理，交只读核对
      result = { status: 'unknown', receipt: { reason: error instanceof Error ? error.message : String(error) } };
    }
    await this.settle(reserved, result, null);
  }

  /**
   * 预留一次投递：事务内按期望状态版本把 pending 改成 unknown、statusVersion + 1，并完成 outbox。
   * 条件更新命中的唯一领取者才可以投递一次；落败者不再投递。
   */
  private async reserveDelivery(operation: OperationRecord, task: OutboxTask): Promise<OperationRecord | null> {
    const now = this.context.now();
    const reserved: OperationRecord = {
      ...operation,
      status: 'unknown',
      statusVersion: operation.statusVersion + 1,
      errorCode: 'OUTCOME_UNKNOWN',
      updatedAt: now,
    };
    const won = await this.store.transaction(async (tx) => {
      if (!tx.updateOperation(operation.scope, operation.surfaceId, operation.operationId, operation.statusVersion, reserved)) {
        return false;
      }
      tx.completeOutbox(task, now);
      return true;
    });
    return won ? reserved : null;
  }

  /**
   * 复核未通过时的处置：首次领取的请求确定还没发出，直接拒绝；
   * 过期重领的请求前一持有人可能已经执行，不能终结为失败——保持未知并交原操作号对账，不再发送。
   */
  private async refuseOrHold(
    operation: OperationRecord,
    allowed: { code: IUIErrorCode; message: string },
    task: OutboxTask,
  ): Promise<void> {
    if (task.attempt <= 1) {
      await this.settle(operation, { status: 'failed', receipt: { code: allowed.code, message: allowed.message } }, task);
      return;
    }
    // 曾被领取过：结果未判定，保持未知等原操作号对账，不重发也不判定失败
    await this.settle(operation, { status: 'unknown', receipt: { code: 'OUTCOME_UNKNOWN', reason: allowed.message } }, task);
  }

  /**
   * 权威状态：固定 tool 给出逐项结果时，逐项汇算是唯一权威——任一未知即未知，
   * 成功与失败混合为部分，显式空列表为失败；没有逐项结果时才用顶层状态。
   */
  private settledStatus(operation: OperationRecord, result: ProviderResult): Exclude<OperationStatus, 'pending'> {
    if (operation.kind !== 'tool' || result.items === undefined) return result.status;
    // summarizeItems 只给出 succeeded / partial / failed / unknown 四种终态
    return summarizeItems(result.items) as Exclude<OperationStatus, 'pending'>;
  }

  /**
   * 首次执行或投递前的会话复核：宿主没给复核能力就按原样放行；给了就复验一次。
   * 失权与复核不可用都按「不再发送」处理，分别记为无权与宿主不可用。
   */
  private async checkSession(sessionId: string): Promise<{ ok: true } | { ok: false; code: IUIErrorCode; message: string }> {
    const visible = this.options.sessionVisible;
    if (visible === undefined) return { ok: true };
    try {
      if (await visible(sessionId)) return { ok: true };
      return { ok: false, code: 'ACCESS_DENIED', message: '会话已失权，不再向该会话发送' };
    } catch {
      return { ok: false, code: 'HOST_UNAVAILABLE', message: '会话授权复核不可用，不再向该会话发送' };
    }
  }

  /**
   * 把一次执行结果落库：操作进入对应状态，终结型写操作同时驱动卡片状态，
   * 与 outbox 任务的完成在同一事务里提交。状态版本按期望值条件更新，低版本不倒退。
   */
  private async settle(operation: OperationRecord, result: ProviderResult, task: OutboxTask | null): Promise<void> {
    const from = operation.status;
    const status = this.settledStatus(operation, result);
    const event = from === 'unknown' ? RECONCILE_EVENT_BY_STATUS[status] : status;
    if (event === undefined) {
      // 结果仍是未知：状态与状态版本都不动，只把回执与失败原因写回，并通知浏览器这次结果未知
      if (from === 'unknown' && status === 'unknown') await this.noteUnknownOutcome(operation, result);
      return;
    }
    const transition = nextOperationStatus(from, event);
    if (!transition.ok) throw new HostTransitionError(transition.error.code, transition.error.message);
    const now = this.context.now();
    const updated: OperationRecord = {
      ...operation,
      status: transition.value,
      statusVersion: operation.statusVersion + 1,
      receipt: result.receipt ?? null,
      items: (result.items ?? []).map((item) => ({ ...item })),
      errorCode: transition.value === 'unknown' ? 'OUTCOME_UNKNOWN' : transition.value === 'failed' ? failureCodeOf(result) : null,
      updatedAt: now,
    };
    const surface = await this.store.getSurface(operation.scope, operation.surfaceId);
    let surfaceEvent: SurfaceEvent | undefined;
    if (surface !== null && operation.kind === 'tool' && this.context.providers.bindingFor(operation.actionId)?.terminal === true) {
      // 终结型写操作：提交中等结果，待核对等对账；其余状态不接受操作结果驱动
      // 提交中的卡片由执行结果驱动；待核对的卡片只接受三条对账边
      if (surface.status === 'submitting') surfaceEvent = SURFACE_EVENT_BY_STATUS[transition.value];
      if (surface.status === 'uncertain') surfaceEvent = RECONCILE_EVENT_BY_STATUS[status];
    }
    const moved = surface !== null && surfaceEvent !== undefined ? nextSurfaceStatus(surface.status, surfaceEvent) : null;
    if (moved !== null && !moved.ok) throw new HostTransitionError(moved.error.code, moved.error.message);
    const nextSurface = surface !== null && moved?.ok ? withStatus(surface, moved.value, now) : null;
    await this.store.transaction(async (tx) => {
      if (!tx.updateOperation(operation.scope, operation.surfaceId, operation.operationId, operation.statusVersion, updated)) return;
      if (nextSurface !== null && surface !== null) {
        tx.updateSurface(surface.scope, surface.surfaceId, surface.revision, nextSurface);
      }
      if (task !== null) tx.completeOutbox(task, now);
    });
    this.emit(operation.scope.sessionId, {
      type: 'ui_operation',
      surfaceId: operation.surfaceId,
      revision: nextSurface?.revision ?? surface?.revision ?? operation.baseRevision,
      operationId: operation.operationId,
      statusVersion: updated.statusVersion,
    });
  }

  /**
   * 逐项证据里有未知时的落库：状态保持未知，只把逐项证据写回账本。
   * 公开回执正文确有变化时递增状态版本，让已取得旧版本的控制器能认到新正文；
   * 只有内部逐项证据变化时保留原版本，也不发重复通知。
   */
  private async noteUnknownItems(operation: OperationRecord, result: ProviderResult): Promise<void> {
    const receipt = result.receipt ?? operation.receipt;
    const visible = !sameReceipt(receipt, operation.receipt);
    const now = this.context.now();
    const noted: OperationRecord = {
      ...operation,
      status: 'unknown',
      statusVersion: visible ? operation.statusVersion + 1 : operation.statusVersion,
      receipt,
      items: (result.items ?? []).map((item) => ({ ...item })),
      errorCode: 'OUTCOME_UNKNOWN',
      updatedAt: now,
    };
    const surface = await this.store.getSurface(operation.scope, operation.surfaceId);
    await this.store.transaction(async (tx) => {
      tx.updateOperation(operation.scope, operation.surfaceId, operation.operationId, operation.statusVersion, noted);
    });
    if (!visible) return;
    this.emit(operation.scope.sessionId, {
      type: 'ui_operation',
      surfaceId: operation.surfaceId,
      revision: surface?.revision ?? operation.baseRevision,
      operationId: operation.operationId,
      statusVersion: noted.statusVersion,
    });
  }

  /**
   * 未知结果的落库：状态与状态版本都不动，只把回执与失败原因写回，并通知浏览器这次结果未知。
   * 投递在预留之后抛错时走这里：浏览器据此知道这次投递结果未知，而不是停在处理中。
   */
  private async noteUnknownOutcome(operation: OperationRecord, result: ProviderResult): Promise<void> {
    const now = this.context.now();
    const noted: OperationRecord = {
      ...operation,
      receipt: result.receipt ?? operation.receipt,
      items: (result.items ?? []).map((item) => ({ ...item })),
      errorCode: 'OUTCOME_UNKNOWN',
      updatedAt: now,
    };
    const surface = await this.store.getSurface(operation.scope, operation.surfaceId);
    await this.store.transaction(async (tx) => {
      tx.updateOperation(operation.scope, operation.surfaceId, operation.operationId, operation.statusVersion, noted);
    });
    this.emit(operation.scope.sessionId, {
      type: 'ui_operation',
      surfaceId: operation.surfaceId,
      revision: surface?.revision ?? operation.baseRevision,
      operationId: operation.operationId,
      statusVersion: noted.statusVersion,
    });
  }

  /**
   * 崩溃恢复：待补做的操作重新登记执行任务，结果未知的按原操作号对账；未知不重发。
   * - unknown 的 agent 投递只读核对原会话，不再投递；unknown 的业务动作只对账，不重发；
   * - pending 且下游幂等的业务动作补做；不幂等的保持 pending 不重发，记为结果未知；
   * - pending 的 agent 投递：带版本摘要的登记执行任务，预留后投递一次；摘要不合格的只读核对，保持待核。
   */
  async reconcile(): Promise<void> {
    for (const item of this.store.listRecoverable(this.context.now())) {
      const operation = await this.store.getOperation(item.scope, item.surfaceId, item.operationId);
      if (operation === null) continue;
      if (operation.kind === 'agent') {
        await this.reconcileAgent(operation);
        continue;
      }
      if (operation.status === 'unknown') {
        const result = await this.context.providers.reconcile(operation);
        // 逐项证据优先：顶层未知但逐项已能判定时按逐项汇总结算，不丢掉已给出的证据
        if (this.settledStatus(operation, result) !== 'unknown') {
          await this.settle(operation, result, null);
          continue;
        }
        // 逐项结果里有未知：状态保持未知，只把逐项证据写回账本
        if (result.items !== undefined) await this.noteUnknownItems(operation, result);
        continue;
      }
      const binding = this.context.providers.bindingFor(operation.actionId);
      if (binding?.idempotent !== true) {
        // 不幂等的下游不补做：保持待核对，等有权限的人按原操作号处理
        await this.settle(operation, { status: 'unknown', receipt: { code: 'OUTCOME_UNKNOWN' } }, null);
        continue;
      }
      await this.enqueueExecute(operation);
    }
    await this.runOutbox();
  }

  /**
   * agent 操作的恢复：只有带版本摘要的 pending 可继续首次投递。
   * unknown 与摘要不合格的记录只做只读核对（查收件箱与会话日志）：核对到入队证据时可结算旧记录
   * （只推进状态版本，不是投递）；核对不到就保持 pending/unknown 待核，任何路径都不再投递、不再登记执行任务。
   */
  private async reconcileAgent(operation: OperationRecord): Promise<void> {
    const qualified = isVersionedAgentDigest(operation.requestDigest);
    if (qualified && operation.status === 'pending') {
      await this.enqueueExecute(operation);
      return;
    }
    const message = deliveryMessageOf(operation);
    if (message === null) return;
    const target = this.context.deliveryTarget?.(operation.scope.sessionId);
    if (target === undefined) return;
    const delivered = target.inboxHas(message.id) || target.logHasMessage(message.id);
    // 没有证据就保持原状态待核；不投递、不登记执行任务
    if (!delivered) return;
    await this.settle(operation, { status: 'succeeded', receipt: { delivered: true, messageId: message.id } }, null);
  }

  /** 登记一条执行任务；同一操作号已有任务时按唯一键幂等。 */
  private async enqueueExecute(operation: OperationRecord): Promise<void> {
    await this.store.transaction(async (tx) => {
      tx.enqueueOutbox({
        kind: 'execute',
        scope: operation.scope,
        surfaceId: operation.surfaceId,
        operationId: operation.operationId,
        payload: {},
        claimEpoch: 0,
        attempt: 0,
        claimUntil: null,
        createdAt: this.context.now(),
        completedAt: null,
      });
    });
  }
}

/** 调用号：tool/call 的 callId，或 tool/result 里 message.toolCallId。 */
function toolCallIdOf(data: unknown): string | undefined {
  if (!isPlainObject(data)) return undefined;
  if (isPlainObject(data.message)) {
    return typeof data.message.toolCallId === 'string' ? data.message.toolCallId : undefined;
  }
  return typeof data.callId === 'string' ? data.callId : undefined;
}

function toolNameOf(data: unknown): string | undefined {
  return isPlainObject(data) && typeof data.name === 'string' ? data.name : undefined;
}

function toolResultFailed(data: unknown): boolean {
  return isPlainObject(data) && isPlainObject(data.message) && data.message.isError === true;
}

/** 从操作记录里取出受理时冻结的投递消息；形状不对视为没有。 */
export function deliveryMessageOf(operation: OperationRecord): DeliveryMessage | null {
  const delivery = operation.delivery;
  if (!isPlainObject(delivery) || !isPlainObject(delivery.message)) return null;
  const message = delivery.message;
  if (
    typeof message.id !== 'string' ||
    message.id.length === 0 ||
    message.role !== 'user' ||
    !isPlainObject(message.source) ||
    message.source.kind !== 'user' ||
    !Array.isArray(message.content) ||
    message.content.length !== 1 ||
    !isPlainObject(message.content[0]) ||
    message.content[0].type !== 'text' ||
    typeof message.content[0].text !== 'string'
  ) {
    return null;
  }
  const text = message.content[0].text as string;
  return { id: message.id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
}

function failureCodeOf(result: ProviderResult): IUIErrorCode | null {
  const code = isPlainObject(result.receipt) ? result.receipt.code : undefined;
  return typeof code === 'string' && Object.hasOwn(IUI_ERRORS, code) ? (code as IUIErrorCode) : null;
}

/** 两份公开回执正文是否等价：按规范化形式比较，正文确实变了才算变化。 */
function sameReceipt(left: Record<string, unknown> | null, right: Record<string, unknown> | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  try {
    return canonicalize(left) === canonicalize(right);
  } catch {
    return false;
  }
}

/** 状态机拒绝了结果对应的事件：属于宿主内部错误，不让它被当成普通失败吞掉。 */
class HostTransitionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'HostTransitionError';
    this.code = code;
  }
}
