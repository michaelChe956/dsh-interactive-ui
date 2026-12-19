/**
 * 本地门禁：结构、可编辑性、批次复核、候选快照预算与预检新鲜度。
 *
 * 这里只做客户端能证明的检查；授权、保护、完整预算与原子落库仍由宿主负责。
 */
import {
  aiWritablePaths,
  userWritablePaths,
  validateChanges,
  validateSnapshot,
  type Capabilities,
  type Change,
  type IUIError,
  type Receipt,
  type SurfaceSnapshot,
  type ValidationState,
  type View,
} from '@iui/protocol';

import {
  canonicalByteLength,
  effectiveLimits,
  isAncestorPath,
  isPlainObject,
  readPointer,
} from './catalog.js';
import { applyChanges, applyResetAllPreview, foldProtected } from './reducer.js';

/** 单条差量的结构校验：用上一份有效视图与本条之前的工作数据组成合成快照。 */
export function structuralError(
  change: Change,
  baseline: SurfaceSnapshot,
  view: View,
  data: Record<string, unknown>,
): IUIError | null {
  const synthetic: SurfaceSnapshot = { ...baseline, view, data };
  const result = validateChanges([change], synthetic);
  return result.ok ? null : result.error;
}

/** 可编辑校验：路径必须精确出现在人工可写清单里。 */
export function writableError(path: string, view: View): IUIError | null {
  if (userWritablePaths(view).includes(path)) {
    return null;
  }
  return {
    code: 'ACCESS_DENIED',
    message: `路径不在人工可写清单内：${path}`,
    path,
  };
}

/**
 * 父子重叠校验：队列中已有某条路径的祖先或后代时，新编辑被拒。
 * 同路径允许，由队列去重后写覆盖先写。
 */
export function overlapError(path: string, queue: readonly Change[]): IUIError | null {
  for (const change of queue) {
    if (change.op === 'resetAll') {
      continue;
    }
    if (isAncestorPath(change.path, path) || isAncestorPath(path, change.path)) {
      return {
        code: 'INVALID_FIELD',
        message: `与待发差量重叠的路径：${path}`,
        path,
      };
    }
  }
  return null;
}

/** 整批复核：对基线快照重新校验整批差量。 */
export function batchError(
  changes: readonly Change[],
  baseline: SurfaceSnapshot,
): IUIError | null {
  if (changes.length === 0) {
    return null;
  }
  const result = validateChanges(changes, baseline);
  return result.ok ? null : result.error;
}

/** 候选快照复验：宿主能力下的完整校验与最终规范字节预算。 */
export function candidateCheck(
  candidate: SurfaceSnapshot,
  caps: Capabilities,
): { ok: true; value: SurfaceSnapshot } | { ok: false; error: IUIError } {
  const result = validateSnapshot(candidate, caps);
  if (!result.ok) {
    return { ok: false, error: result.error };
  }
  const limits = effectiveLimits(caps);
  const bytes = canonicalByteLength(result.value);
  if (bytes > limits.expandedBytes) {
    return {
      ok: false,
      error: {
        code: 'LIMIT_EXCEEDED',
        message: `展开快照超过 ${limits.expandedBytes} 字节`,
        data: { limit: 'expandedBytes' },
      },
    };
  }
  return { ok: true, value: result.value };
}

/**
 * 可以安全整卡还原的精确路径。
 *
 * 只取人工获准可写的路径；覆盖别的获准或只读子项的父容器不整体替换，
 * 容器由它自己的叶子单独处理。
 */
export function resettablePaths(view: View, data: Record<string, unknown>): string[] {
  const writable = userWritablePaths(view);
  const declared = new Set<string>([...writable, ...aiWritablePaths(view)]);
  const result: string[] = [];
  for (const path of writable) {
    let covered = false;
    for (const other of declared) {
      if (other !== path && other.startsWith(`${path}/`)) {
        covered = true;
        break;
      }
    }
    if (covered) {
      continue;
    }
    if (isPlainObject(readPointer(data, path).value)) {
      // 容器不整体替换：它的叶子各自按可写性处理。
      continue;
    }
    result.push(path);
  }
  return result;
}

/** 批次准备的输入。 */
export interface PrepareBatchInput {
  /** 目标基线：普通保存用当前基线，重放与整卡还原用远端基线。 */
  baseline: SurfaceSnapshot;
  /** 有序变更。 */
  changes: readonly Change[];
  /** 同卡获准的初值。 */
  initial: Record<string, unknown>;
  /** 可选的受信能力；没有它就不做完整快照复验，也不伪造更严限额。 */
  capabilities: Capabilities | undefined;
  /** 变更种类。 */
  kind: 'batch' | 'resetAll';
  /** 已知的公开回执，合并进候选。 */
  receipts?: readonly Receipt[];
}

/** 批次准备的结果：要么是已准备的候选，要么是错误清单。 */
export type PreparedBatch =
  | { ok: true; changes: Change[]; candidate: SurfaceSnapshot }
  | { ok: false; errors: IUIError[] };

/**
 * 统一的批次准备：普通写、重放、整卡还原与保存后的队列复核都走这里。
 *
 * 只做客户端能证明的检查：整批结构、逐项精确可写性与已知公开预算。
 * 准备过程不修改实例、不换编号、不触发通知。
 */
export function prepareBatch(input: PrepareBatchInput): PreparedBatch {
  const { baseline, changes, initial, capabilities, kind } = input;
  if (kind === 'resetAll') {
    if (changes.length !== 1 || changes[0]?.op !== 'resetAll') {
      return {
        ok: false,
        errors: [{ code: 'INVALID_FIELD', message: '整卡还原必须独占一批' }],
      };
    }
    const candidate = resetAllCandidate(baseline, initial, input.receipts);
    const failure = candidateFailure(candidate, capabilities);
    if (failure !== null) {
      return { ok: false, errors: [failure] };
    }
    return { ok: true, changes: [...changes], candidate };
  }
  if (changes.length === 0) {
    return {
      ok: true,
      changes: [],
      candidate: batchCandidate(baseline, [], initial, input.receipts),
    };
  }
  const errors: IUIError[] = [];
  const whole = validateChanges(changes, baseline);
  if (!whole.ok) {
    errors.push(whole.error);
  }
  const writable = userWritablePaths(baseline.view);
  for (const change of changes) {
    if (change.op === 'resetAll') {
      continue;
    }
    if (!writable.includes(change.path)) {
      errors.push({
        code: 'ACCESS_DENIED',
        message: `路径不在人工可写清单内：${change.path}`,
        path: change.path,
      });
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const candidate = batchCandidate(baseline, changes, initial, input.receipts);
  const failure = candidateFailure(candidate, capabilities);
  if (failure !== null) {
    return { ok: false, errors: [failure] };
  }
  return { ok: true, changes: [...changes], candidate };
}

/** 普通批次的本地候选：应用差量、预计版本加一、去掉旧预检。 */
function batchCandidate(
  baseline: SurfaceSnapshot,
  changes: readonly Change[],
  initial: Record<string, unknown>,
  receipts: readonly Receipt[] | undefined,
): SurfaceSnapshot {
  const candidate: SurfaceSnapshot = {
    ...baseline,
    revision: baseline.revision + 1,
    data: applyChanges(baseline.data, changes, initial),
    protected: foldProtected(baseline.protected ?? [], changes),
  };
  delete candidate.validation;
  if (receipts !== undefined) {
    candidate.receipts = [...receipts];
  }
  return candidate;
}

/** 整卡还原的本地候选：只还原能确定的获准字段，其余保持基线。 */
function resetAllCandidate(
  baseline: SurfaceSnapshot,
  initial: Record<string, unknown>,
  receipts: readonly Receipt[] | undefined,
): SurfaceSnapshot {
  const candidate: SurfaceSnapshot = {
    ...baseline,
    revision: baseline.revision + 1,
    data: applyResetAllPreview(
      baseline.data,
      initial,
      resettablePaths(baseline.view, baseline.data),
    ),
    protected: [],
  };
  delete candidate.validation;
  if (receipts !== undefined) {
    candidate.receipts = [...receipts];
  }
  return candidate;
}

/** 有真实能力才复验完整快照与规范字节；没有就不伪造更严限额。 */
function candidateFailure(
  candidate: SurfaceSnapshot,
  capabilities: Capabilities | undefined,
): IUIError | null {
  if (capabilities === undefined) {
    return null;
  }
  const checked = candidateCheck(candidate, capabilities);
  return checked.ok ? null : checked.error;
}

/** 预检新鲜度的判定输入。 */
export interface FreshnessInput {
  validation: ValidationState | null;
  saved: SurfaceSnapshot;
  validationGeneration: number;
  generation: number;
  dirty: boolean;
  conflict: boolean;
  now: number;
  currentRuleVersion: string | undefined;
}

/**
 * 预检新鲜度：无在途、无队列、无冲突、代次未变，且三个版本都对得上。
 * 没有来源版本信息的内联卡按现接口无法认定新鲜。
 */
export function isValidationFresh(input: FreshnessInput): boolean {
  if (input.dirty || input.conflict) {
    return false;
  }
  const validation = input.validation;
  if (validation === null) {
    return false;
  }
  if (input.generation !== input.validationGeneration) {
    return false;
  }
  if (validation.dataRevision !== input.saved.revision) {
    return false;
  }
  const origin = input.saved.origin;
  if (validation.templateFingerprint === '' || origin?.templateFingerprint === undefined) {
    return false;
  }
  if (validation.templateFingerprint !== origin.templateFingerprint) {
    return false;
  }
  if (validation.sourceVersion === '' || origin?.sourceVersion === undefined) {
    return false;
  }
  if (validation.sourceVersion !== origin.sourceVersion) {
    return false;
  }
  if (validation.expiresAt !== undefined) {
    const expiresAt = Date.parse(validation.expiresAt);
    if (Number.isNaN(expiresAt)) {
      return false;
    }
    if (input.now >= expiresAt) {
      return false;
    }
  }
  if (input.currentRuleVersion !== undefined && validation.ruleVersion !== input.currentRuleVersion) {
    return false;
  }
  return true;
}
