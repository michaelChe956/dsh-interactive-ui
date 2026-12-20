/**
 * 本地动作白名单、派发意图与 agent 投影。
 *
 * 只做本地判定与纯构造：不发请求、不改入参、没有模块级可变状态。
 */
import type { DispatchIntent, Result, SurfaceSnapshot } from '@iui/protocol';

import { readPointer } from './catalog.js';
import {
  type ActionBinding,
  LOCAL_ACTION_WHITELIST,
  copyJsonValue,
  deepFreeze,
  describeToken,
  isRestrictedPointer,
  logicalError,
} from './ports.js';

/** 模型可以申请的本地动作：只展开、收起、排序、定位、翻页与还原；运行时不可变。 */
export const LOCAL_ACTION_IDS: readonly string[] = LOCAL_ACTION_WHITELIST;

export function isLocalActionAllowed(actionId: string): boolean {
  return LOCAL_ACTION_IDS.includes(actionId);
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
    return { ok: false, error: notDispatchable(`卡片未声明该动作：${describeToken(actionId, '动作 ID')}`) };
  }
  if (descriptor.kind === 'local' && !isLocalActionAllowed(actionId)) {
    return { ok: false, error: notDispatchable(`本地动作不在白名单内：${describeToken(actionId, '动作 ID')}`) };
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

/**
 * 按读白名单取字段值，键是指针本身；值都经过 JSON 边界（copyJsonValue），不可规范化时返回带路径的错误，
 * 路径由 `locate(指针)` 给出。
 * 脱敏规则：读路径等于脱敏路径或位于其下时整条省略；读路径是脱敏路径的祖先时保留其余字段，
 * 命中的后代在复制时就略过——不校验、不复制，数组元素留 null 占位。
 * 不存在的路径跳过，非法指针跳过。结果是深冻结的新对象。
 */
export function projectFields(
  data: Record<string, unknown>,
  binding: Pick<ActionBinding, 'readPaths' | 'redactPaths'>,
  locate: (pointer: string) => string,
): Result<Record<string, unknown>> {
  const redactPaths = (binding.redactPaths ?? []).filter(isRestrictedPointer);
  const fields: Record<string, unknown> = {};
  for (const pointer of binding.readPaths) {
    if (!isRestrictedPointer(pointer) || redactPaths.some((redact) => pointer === redact || pointer.startsWith(`${redact}/`))) {
      continue;
    }
    const { found, value } = readPointer(data, pointer);
    if (!found) {
      continue;
    }
    const redactions = redactPaths
      .filter((redact) => redact.startsWith(`${pointer}/`))
      .map((redact) => redact.slice(pointer.length + 1).split('/'));
    const copy = copyJsonValue(value, locate(pointer), new Set(), redactions);
    if (!copy.ok) {
      return copy;
    }
    fields[pointer] = copy.value;
  }
  return { ok: true, value: deepFreeze(fields) };
}

/**
 * 给模型看的最小投影：只含读白名单里实际存在的路径值，脱敏路径一律省略。
 * 结果是新对象，不含保护列表、回执或其他字段；tool 绑定不提供投影。
 * 诊断路径是源数据里的位置：/data 加上读路径本身。
 */
export function agentProjection(
  snapshot: SurfaceSnapshot,
  binding: ActionBinding,
): Result<Record<string, unknown>> {
  if (binding.kind === 'tool') {
    return { ok: false, error: notDispatchable(`工具动作不提供模型投影：${describeToken(binding.actionId, '动作 ID')}`) };
  }
  return projectFields(snapshot.data, binding, (pointer) => `/data${pointer}`);
}
