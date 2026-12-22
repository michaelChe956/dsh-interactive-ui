/**
 * 外壳统一动作出口：负责动作可用性、预览确认、幂等操作号与安全回执展示。
 *
 * 组件只发 action 意图；动作类别、有效权限与字段投影均由外壳和 ActionClient 决定。
 * 本模块不把宿主返回的任意回执字段直接写入 DOM，只展示固定状态与安全摘要。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type { ActionClient, ActionAvailability, UnavailableReason } from '@iui/core';
import { canonicalize, sha256Hex } from '@iui/protocol';
import type { Confirmation, IUIError, Issue, OperationStatus, Receipt } from '@iui/protocol';
import type { SurfaceController } from '@iui/core';

export type ActionReason = UnavailableReason | 'unknown' | 'host-unavailable';
export type ActionPhase = 'idle' | 'unavailable' | 'preparing' | 'awaiting-confirmation' | 'executing' | 'receipt' | 'failed';

export interface ActionState {
  readonly phase: ActionPhase;
  readonly reason?: ActionReason;
  readonly message?: string;
  readonly code?: string;
  readonly operationId?: string;
  readonly receipt?: Receipt;
  readonly confirmation?: Confirmation;
  readonly acknowledgedWarningIds?: readonly string[];
  readonly retryable?: boolean;
}

export interface ActionHub {
  stateOf(actionId: string): ActionState;
  trigger(actionId: string, payload?: Record<string, unknown>): void;
  acknowledge(actionId: string, warningIdValue: string, checked: boolean): void;
  confirm(actionId: string): void;
  cancel(actionId: string): void;
  retry(actionId: string): void;
  query(actionId: string): void;
}

export const ActionOutletContext = createContext<ActionHub | null>(null);

interface ActionRecord extends ActionState {
  readonly payload: Record<string, unknown>;
}

const REASONS: Record<ActionReason, string> = {
  unknown: '未知动作',
  'not-executable': '动作当前不可执行',
  'read-only': '当前内容只读',
  conflict: '存在未解决的冲突',
  composing: '输入法组合尚未结束',
  'local-not-allowed': '本地动作未获准',
  'host-unavailable': '宿主未接入动作出口',
};

const STATUS_LABEL: Record<OperationStatus, string> = {
  pending: '处理中',
  succeeded: '成功',
  partial: '部分生效',
  failed: '失败',
  unknown: '结果待核对',
};

/** 状态字形：与卡片回执组件同一套记号，只做视觉提示。 */
const STATUS_GLYPH: Record<OperationStatus, string> = {
  pending: '…',
  succeeded: '✓',
  partial: '◐',
  failed: '×',
  unknown: '?',
};

const FAILURE_REASONS: Readonly<Record<string, true>> = {
  ACCESS_DENIED: true,
  SURFACE_EXPIRED: true,
  SURFACE_READONLY: true,
  OPERATION_PENDING: true,
  REVISION_CONFLICT: true,
  ACTION_UNAVAILABLE: true,
};

/**
 * 失败是否还能重试：终止类逻辑码不重试，宿主不可用一律可以重试。
 */
function retryableFailure(code: string): boolean {
  return FAILURE_REASONS[code] !== true || code === 'HOST_UNAVAILABLE';
}

function reasonFromError(error: IUIError): ActionReason {
  if (error.code === 'REVISION_CONFLICT') return 'conflict';
  if (error.code === 'ACCESS_DENIED' || error.code === 'SURFACE_EXPIRED' || error.code === 'SURFACE_READONLY') {
    return 'read-only';
  }
  // 待办操作是临时冲突：卡片仍可交互，只是这一个动作现在不能执行。
  if (error.code === 'OPERATION_PENDING') return 'conflict';
  if (error.code === 'ACTION_UNAVAILABLE' && error.detail === 'composing') return 'composing';
  if (error.code === 'ACTION_UNAVAILABLE') return 'not-executable';
  if (error.code === 'HOST_UNAVAILABLE' || error.code === 'TIMEOUT' || error.code === 'OUTCOME_UNKNOWN') return 'host-unavailable';
  return 'host-unavailable';
}

function isBusy(phase: ActionPhase): boolean {
  return phase === 'preparing' || phase === 'awaiting-confirmation' || phase === 'executing';
}

function descriptorOf(controller: SurfaceController, actionId: string) {
  return controller.snapshot.actions.find((action) => action.id === actionId);
}

function availabilityReason(availability: ActionAvailability | { available: false; reason: 'unknown' }): ActionReason | undefined {
  return availability.available ? undefined : availability.reason;
}

function warningId(issue: Issue): string {
  const material: Record<string, unknown> = { severity: issue.severity, message: issue.message };
  if (issue.path !== undefined) material.path = issue.path;
  if (issue.ruleVersion !== undefined) material.ruleVersion = issue.ruleVersion;
  if (issue.source !== undefined) material.source = issue.source;
  return `warn_${sha256Hex(canonicalize(material)).slice(0, 12)}`;
}

function safeOperationSummary(status: OperationStatus): string {
  return `宿主已返回${STATUS_LABEL[status]}回执`;
}

/** 已发出执行的阶段：这些阶段的操作状态以控制器快照为准。 */
const TRACKS_RECEIPT: Readonly<Record<ActionPhase, boolean>> = {
  receipt: true,
  executing: true,
  failed: true,
  idle: false,
  unavailable: false,
  preparing: false,
  'awaiting-confirmation': false,
};

/**
 * 已发出执行的动作以控制器快照为准：控制器收到 ui_operation 事件后会自己回查，把同一操作号的最新回执
 * 合并进快照再通知订阅者。出口每次渲染都读快照里的回执，不用执行当时记下的那一份，用户不必再点查询；
 * 执行请求在途时快照里已有回执，同样按回执显示。
 */
function settledRecord(controller: SurfaceController, record: ActionRecord): ActionRecord {
  if (!TRACKS_RECEIPT[record.phase] || record.operationId === undefined) return record;
  const receipt = controller.snapshot.receipts?.find((item) => item.operationId === record.operationId);
  return receipt === undefined ? record : { ...record, phase: 'receipt', receipt };
}

interface ActionOutletHook {
  readonly hub: ActionHub;
  readonly records: Readonly<Record<string, ActionRecord>>;
}

/** 动作出口状态机。每次执行都复用记录中的 operationId，不因重试或重新 prepare 换号。 */
export function useActionOutlet(controller: SurfaceController, actionClient?: ActionClient): ActionOutletHook {
  const [records, setRecords] = useState<Readonly<Record<string, ActionRecord>>>({});
  const recordsRef = useRef(records);
  recordsRef.current = records;

  const update = useCallback((actionId: string, next: ActionRecord): void => {
    setRecords((current) => {
      const updated = { ...current, [actionId]: next };
      recordsRef.current = updated;
      return updated;
    });
  }, []);

  const prepareAction = useCallback(
    async (actionId: string, payload: Record<string, unknown>, operationId: string): Promise<void> => {
      if (actionClient === undefined) {
        update(actionId, { phase: 'unavailable', reason: 'host-unavailable', message: REASONS['host-unavailable'], payload, operationId });
        return;
      }
      update(actionId, { phase: 'preparing', payload, operationId });
      try {
        const result = await actionClient.prepare(actionId, payload);
        if (!result.ok) {
          update(actionId, {
            phase: 'unavailable',
            reason: reasonFromError(result.error),
            message: result.error.message,
            code: result.error.code,
            payload,
            operationId,
          });
          return;
        }
        update(actionId, {
          phase: 'awaiting-confirmation',
          confirmation: result.value,
          acknowledgedWarningIds: [],
          payload,
          operationId,
        });
      } catch (cause) {
        update(actionId, { phase: 'unavailable', reason: 'host-unavailable', message: '宿主未接入动作出口', payload, operationId });
      }
    },
    [actionClient, update],
  );

  const trigger = useCallback(
    (actionId: string, payload: Record<string, unknown> = {}): void => {
      const current = recordsRef.current[actionId];
      if (current !== undefined && isBusy(current.phase)) return;
      if (actionClient === undefined) {
        const descriptor = descriptorOf(controller, actionId);
        if (descriptor === undefined || descriptor.kind === 'local') return;
        if (!descriptor.executable) {
          update(actionId, { phase: 'unavailable', reason: 'not-executable', message: REASONS['not-executable'], payload });
          return;
        }
        update(actionId, { phase: 'unavailable', reason: 'host-unavailable', message: REASONS['host-unavailable'], payload });
        return;
      }
      let availability: ActionAvailability | { available: false; reason: 'unknown' };
      try {
        availability = actionClient.canRun(actionId);
      } catch {
        update(actionId, { phase: 'unavailable', reason: 'host-unavailable', message: REASONS['host-unavailable'], payload });
        return;
      }
      const reason = availabilityReason(availability);
      if (reason !== undefined) {
        update(actionId, { phase: 'unavailable', reason, message: REASONS[reason], payload });
        return;
      }
      // 操作号在第一次 prepare 前分配，从而确认过期或版本变化后重新准备仍复用同一编号。
      const operationId = actionClient.newOperationId();
      void prepareAction(actionId, payload, operationId);
    },
    [actionClient, controller, prepareAction, update],
  );

  const acknowledge = useCallback(
    (actionId: string, warningIdValue: string, checked: boolean): void => {
      const current = recordsRef.current[actionId];
      if (current?.phase !== 'awaiting-confirmation') return;
      const selected = new Set(current.acknowledgedWarningIds ?? []);
      if (checked) selected.add(warningIdValue);
      else selected.delete(warningIdValue);
      update(actionId, { ...current, acknowledgedWarningIds: [...selected] });
    },
    [update],
  );

  const confirm = useCallback(
    (actionId: string): void => {
      const current = recordsRef.current[actionId];
      if (current?.phase !== 'awaiting-confirmation' || current.confirmation === undefined || actionClient === undefined) return;
      const confirmation = current.confirmation;
      const expired = confirmation.confirmationExpiresAt !== null && Date.parse(confirmation.confirmationExpiresAt) <= Date.now();
      if (expired) {
        void prepareAction(actionId, current.payload, current.operationId ?? actionClient.newOperationId());
        return;
      }
      if (confirmation.issues.some((issue) => issue.severity === 'error')) return;
      const required = confirmation.warnings.map(warningId);
      const selected = new Set(current.acknowledgedWarningIds ?? []);
      if (required.some((id) => !selected.has(id))) return;
      const operationId = current.operationId ?? actionClient.newOperationId();
      update(actionId, { ...current, phase: 'executing', operationId });
      void (async () => {
        try {
          const result = await actionClient.execute(actionId, current.payload, {
            operationId,
            ...(confirmation.confirmationRef === null ? {} : { confirmationRef: confirmation.confirmationRef }),
            ...(required.length === 0 ? {} : { acknowledgedWarningIds: required }),
          });
          if (result.ok) {
            update(actionId, { ...current, phase: 'receipt', operationId, receipt: result.value });
            return;
          }
          if (result.error.code === 'CONFIRMATION_STALE') {
            await prepareAction(actionId, current.payload, operationId);
            return;
          }
          update(actionId, {
            ...current,
            phase: 'failed',
            operationId,
            message: result.error.message,
            code: result.error.code,
            retryable: retryableFailure(result.error.code),
          });
        } catch (cause) {
          update(actionId, {
            ...current,
            phase: 'failed',
            operationId,
            message: cause instanceof Error ? cause.message : '宿主调用失败，结果不明',
            code: 'HOST_UNAVAILABLE',
            retryable: true,
          });
        }
      })();
    },
    [actionClient, prepareAction, update],
  );

  const cancel = useCallback((actionId: string): void => {
    const current = recordsRef.current[actionId];
    if (current === undefined) return;
    update(actionId, { phase: 'idle', payload: {} });
  }, [update]);

  const retry = useCallback(
    (actionId: string): void => {
      const current = recordsRef.current[actionId];
      if (current?.phase !== 'failed' || current.operationId === undefined || actionClient === undefined) return;
      update(actionId, { ...current, phase: 'executing' });
      const confirmation = current.confirmation;
      const acknowledgedWarningIds = confirmation?.warnings.map(warningId) ?? [];
      void actionClient.execute(actionId, current.payload, {
        operationId: current.operationId,
        ...(confirmation?.confirmationRef === null || confirmation?.confirmationRef === undefined ? {} : { confirmationRef: confirmation.confirmationRef }),
        ...(acknowledgedWarningIds.length === 0 ? {} : { acknowledgedWarningIds }),
      }).then((result) => {
        if (result.ok) update(actionId, { ...current, phase: 'receipt', receipt: result.value });
        else update(actionId, { ...current, message: result.error.message, code: result.error.code, retryable: retryableFailure(result.error.code) });
      });
    },
    [actionClient, update],
  );

  const query = useCallback(
    (actionId: string): void => {
      const current = recordsRef.current[actionId];
      if (current?.operationId === undefined || actionClient === undefined) return;
      void actionClient.getOperation(current.operationId).then((result) => {
        if (result.ok) update(actionId, { ...current, phase: 'receipt', receipt: result.value });
        else update(actionId, { ...current, message: result.error.message, code: result.error.code, retryable: retryableFailure(result.error.code) });
      });
    },
    [actionClient, update],
  );

  const stateOf = useCallback(
    (actionId: string): ActionState => {
      const current = records[actionId];
      if (current !== undefined) return settledRecord(controller, current);
      const descriptor = descriptorOf(controller, actionId);
      if (actionClient === undefined && descriptor !== undefined && descriptor.kind !== 'local') {
        return descriptor.executable
          ? { phase: 'unavailable', reason: 'host-unavailable', message: REASONS['host-unavailable'] }
          : { phase: 'unavailable', reason: 'not-executable', message: REASONS['not-executable'] };
      }
      if (actionClient !== undefined) {
        try {
          const availability = actionClient.canRun(actionId);
          const reason = availabilityReason(availability);
          if (reason !== undefined) return { phase: 'unavailable', reason, message: REASONS[reason] };
        } catch (cause) {
          return { phase: 'unavailable', reason: 'host-unavailable', message: cause instanceof Error ? cause.message : String(cause) };
        }
      }
      return { phase: 'idle' };
    },
    [actionClient, controller, records],
  );

  const hub = useMemo<ActionHub>(() => ({ stateOf, trigger, acknowledge, confirm, cancel, retry, query }), [stateOf, trigger, acknowledge, confirm, cancel, retry, query]);

  useEffect(() => {
    if (actionClient === undefined) return undefined;
    return actionClient.subscribe(() => setRecords((current) => ({ ...current })));
  }, [actionClient]);

  return { hub, records };
}

/** 失败原因优先用宿主给的消息：逻辑码只决定归类，文案由宿主决定。 */
function reasonText(state: ActionState): string {
  if (state.message !== undefined && state.message !== '') return state.message;
  return state.reason !== undefined ? REASONS[state.reason] : '';
}

function IssueList({ title, issues }: { title: string; issues: readonly Confirmation['issues'][number][] }): ReactElement | null {
  if (issues.length === 0) return null;
  return (
    <div className="iui-action-outlet__issues">
      <strong className="iui-action-outlet__issues-title">{title}</strong>
      <ul className="iui-action-outlet__issues-list">
        {issues.map((issue, index) => (
          <li key={`${issue.severity}:${issue.path ?? ''}:${index}`} className="iui-action-outlet__issue" data-severity={issue.severity}>
            {issue.severity}{issue.path === undefined ? '' : ` ${issue.path}`}：{issue.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 倒计时刷新节奏：每秒一次。 */
const COUNTDOWN_INTERVAL_MS = 1000;

/** 是否存在带截止时间的确认面板。 */
function hasCountdown(records: Readonly<Record<string, ActionRecord>>): boolean {
  return Object.values(records).some(
    (record) =>
      record.phase === 'awaiting-confirmation' &&
      record.confirmation !== undefined &&
      record.confirmation.confirmationExpiresAt !== null,
  );
}

/**
 * 固定动作出口 UI：确认面板和回执只展示安全字段，不展示宿主回执的任意内容。
 * 确认摘要全文放在具名、可键盘聚焦的滚动区里（宿主上限 65,536 UTF-8 字节），不截断、不折叠；
 * 确认与取消留在滚动区之外，始终可达。
 */
export function ActionOutletView({ records, hub, controller }: { records: Readonly<Record<string, ActionRecord>>; hub: ActionHub; controller: SurfaceController }): ReactElement | null {
  const [, setTick] = useState(0);
  const countdown = useMemo(() => hasCountdown(records), [records]);
  useEffect(() => {
    if (!countdown) {
      return undefined;
    }
    // 只在有截止时间的确认面板存在时刷新倒计时；面板收起或组件卸载时释放定时器。
    const handle = setInterval(() => setTick((tick) => tick + 1), COUNTDOWN_INTERVAL_MS);
    return () => {
      clearInterval(handle);
    };
  }, [countdown]);
  const persisted = Object.entries(records)
    .map(([actionId, record]) => [actionId, settledRecord(controller, record)] as const)
    .filter(([, record]) => record.phase !== 'idle');
  if (persisted.length === 0) return null;
  return (
    <div className="iui-action-outlet" data-iui-actions="">
      {persisted.map(([actionId, record]) => {
        const descriptor = descriptorOf(controller, actionId);
        const label = descriptor?.label ?? actionId;
        if (record.phase === 'awaiting-confirmation' && record.confirmation !== undefined) {
          const confirmation = record.confirmation;
          const expired = confirmation.confirmationExpiresAt !== null && Date.parse(confirmation.confirmationExpiresAt) <= Date.now();
          const selected = new Set(record.acknowledgedWarningIds ?? []);
          const warningIds = confirmation.warnings.map(warningId);
          const blocked = confirmation.issues.some((issue) => issue.severity === 'error') || warningIds.some((id) => !selected.has(id));
          const remaining = confirmation.confirmationExpiresAt === null ? '' : (expired ? '确认已过期' : `确认剩余 ${Math.max(0, Math.ceil((Date.parse(confirmation.confirmationExpiresAt) - Date.now()) / 1000))} 秒`);
          return (
            <section key={actionId} className="iui-action-outlet__confirm" data-status="awaiting-confirmation" aria-label={`${label}确认`}>
              <div className="iui-action-outlet__head">
                <strong className="iui-action-outlet__title">{label}：请确认</strong>
                {remaining === '' ? null : (
                  <span className="iui-action-outlet__countdown" role="timer" data-expired={expired ? 'true' : 'false'}>{remaining}</span>
                )}
              </div>
              <p
                className="iui-action-outlet__summary"
                role="region"
                aria-label={`${label}：确认摘要`}
                tabIndex={0}
              >
                {confirmation.summary}
              </p>
              <IssueList title="问题" issues={confirmation.issues} />
              {confirmation.warnings.length === 0 ? null : (
                <div className="iui-action-outlet__warnings">
                  {confirmation.warnings.map((warning, index) => {
                    const id = warningIds[index] as string;
                    return (
                      <label key={id} className="iui-action-outlet__warning" data-severity={warning.severity}>
                        <input
                          className="iui-action-outlet__checkbox"
                          type="checkbox"
                          checked={selected.has(id)}
                          onChange={(event) => hub.acknowledge(actionId, id, event.currentTarget.checked)}
                        />
                        <span className="iui-action-outlet__warning-text">
                          {warning.path === undefined ? warning.message : `${warning.path}：${warning.message}`}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
              <div className="iui-action-outlet__actions">
                {expired ? (
                  <button type="button" className="iui-button iui-button--primary" onClick={() => hub.confirm(actionId)}>重新准备</button>
                ) : (
                  <button type="button" className="iui-button iui-button--primary" disabled={blocked} onClick={() => hub.confirm(actionId)}>确认并执行</button>
                )}
                <button type="button" className="iui-button iui-button--ghost" onClick={() => hub.cancel(actionId)}>取消</button>
              </div>
            </section>
          );
        }
        if (record.phase === 'preparing') {
          return <div key={actionId} className="iui-action-outlet__status" role="status" data-status="preparing">{label}：正在准备</div>;
        }
        if (record.phase === 'executing') {
          return <div key={actionId} className="iui-action-outlet__status" role="status" data-status="executing">{label}：正在执行（{record.operationId}）</div>;
        }
        if (record.phase === 'failed') {
          return (
            <div key={actionId} className="iui-action-outlet__status iui-action-outlet__status--failed" role="status" data-status="failed">
              <span className="iui-action-outlet__message">{label}：{record.message ?? '执行失败'}（{record.operationId}）</span>
              <div className="iui-action-outlet__actions">
                {record.retryable ? (
                  <button type="button" className="iui-button iui-button--primary" onClick={() => hub.retry(actionId)}>重试</button>
                ) : null}
                <button type="button" className="iui-button iui-button--ghost" onClick={() => hub.query(actionId)}>查询状态</button>
              </div>
            </div>
          );
        }
        if (record.phase === 'unavailable') {
          return <div key={actionId} className="iui-action-outlet__status" role="status" data-status="unavailable">{label}：{reasonText(record)}{record.code === undefined ? '' : `（${record.code}）`}</div>;
        }
        if (record.phase === 'receipt' && record.receipt !== undefined) {
          const receipt = record.receipt;
          return (
            <div key={actionId} className="iui-action-outlet__receipt" role="status" data-status={receipt.status}>
              <div className="iui-action-outlet__head">
                <span className="iui-action-outlet__icon" aria-hidden="true">{STATUS_GLYPH[receipt.status]}</span>
                <strong className="iui-action-outlet__title iui-action-outlet__chip" data-status={receipt.status}>{label}：{STATUS_LABEL[receipt.status]}</strong>
              </div>
              <code className="iui-action-outlet__operation">操作号：{receipt.operationId}</code>
              <span className="iui-action-outlet__note">{safeOperationSummary(receipt.status)}</span>
              {receipt.status === 'pending' || receipt.status === 'unknown' ? (
                <div className="iui-action-outlet__actions">
                  <button type="button" className="iui-button iui-button--ghost" onClick={() => hub.query(actionId)}>查询状态</button>
                </div>
              ) : null}
            </div>
          );
        }
        return null;
      })}
    </div>
  );
}

export function useActionOutletContext(): ActionHub | null {
  return useContext(ActionOutletContext);
}

export { REASONS as actionReasonLabels };
