/**
 * 本地动作白名单、派发意图与 agent 投影。
 *
 * 只做本地判定与纯构造：不发请求、不改入参、没有模块级可变状态。
 */
import type { DispatchIntent, Result, SurfaceSnapshot } from '@iui/protocol';

import { deepClone, readPointer } from './catalog.js';
import { type ActionBinding, deepFreeze, isRestrictedPointer, logicalError } from './ports.js';

/** 模型可以申请的本地动作：只展开、收起、排序、定位、翻页与还原。 */
export const LOCAL_ACTION_IDS: ReadonlySet<string> = new Set([
  'expand',
  'collapse',
  'sort',
  'locate',
  'page',
  'reset',
]);

export function isLocalActionAllowed(actionId: string): boolean {
  return LOCAL_ACTION_IDS.has(actionId);
}

export interface DispatchExtras {
  operationId?: string;
  confirmationRef?: string;
  acknowledgedWarningIds?: string[];
}

/**
 * 构造派发意图：baseRevision 永远取快照版本，input 原样带入不做修改。
 * 卡片未声明的动作、白名单外的本地动作都不可派发。
 */
export function buildDispatchIntent(
  phase: 'prepare' | 'execute',
  snapshot: SurfaceSnapshot,
  actionId: string,
  input: Record<string, unknown>,
  extra: DispatchExtras = {},
): Result<DispatchIntent> {
  const descriptor = snapshot.actions.find((action) => action.id === actionId);
  if (descriptor === undefined) {
    return { ok: false, error: notDispatchable(`卡片未声明该动作：${actionId}`) };
  }
  if (descriptor.kind === 'local' && !isLocalActionAllowed(actionId)) {
    return { ok: false, error: notDispatchable(`本地动作不在白名单内：${actionId}`) };
  }
  const intent: DispatchIntent = { phase, actionId, baseRevision: snapshot.revision, input };
  if (extra.operationId !== undefined) {
    intent.operationId = extra.operationId;
  }
  if (extra.confirmationRef !== undefined) {
    intent.confirmationRef = extra.confirmationRef;
  }
  if (extra.acknowledgedWarningIds !== undefined) {
    intent.acknowledgedWarningIds = [...extra.acknowledgedWarningIds];
  }
  return { ok: true, value: intent };
}

function notDispatchable(message: string) {
  return logicalError('ACTION_UNAVAILABLE', message, { path: '/actionId' });
}

/** 两条路径是否相同、互为祖先或后代；受限指针没有空段，按 `路径/` 前缀判断即可。 */
function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/**
 * 按读白名单取字段值，键是指针本身。
 * 不存在的路径跳过；与脱敏路径相同、互为祖先或后代的读路径整条省略（读路径包含脱敏值时宁可不给）。
 * 值是深拷贝并深冻结的，结果与原数据不共享引用。
 */
export function projectFields(
  data: Record<string, unknown>,
  binding: Pick<ActionBinding, 'readPaths' | 'redactPaths'>,
): Record<string, unknown> {
  const redactPaths = binding.redactPaths ?? [];
  const fields: Record<string, unknown> = {};
  for (const pointer of binding.readPaths) {
    if (!isRestrictedPointer(pointer) || redactPaths.some((redact) => overlaps(pointer, redact))) {
      continue;
    }
    const { found, value } = readPointer(data, pointer);
    if (found) {
      fields[pointer] = deepClone(value);
    }
  }
  return deepFreeze(fields);
}

/**
 * 给模型看的最小投影：只含读白名单里实际存在的路径值，脱敏路径一律省略。
 * 结果是新对象，不含保护列表、回执或其他字段；tool 绑定不提供投影。
 */
export function agentProjection(
  snapshot: SurfaceSnapshot,
  binding: ActionBinding,
): Result<Record<string, unknown>> {
  if (binding.kind === 'tool') {
    return { ok: false, error: notDispatchable(`工具动作不提供模型投影：${binding.actionId}`) };
  }
  return { ok: true, value: projectFields(snapshot.data, binding) };
}
