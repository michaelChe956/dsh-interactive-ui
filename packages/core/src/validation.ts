/**
 * 本地门禁：结构、可编辑性、批次复核、候选快照预算与预检新鲜度。
 *
 * 这里只做客户端能证明的检查；授权、保护、完整预算与原子落库仍由宿主负责。
 */
import {
  userWritablePaths,
  validateChanges,
  validateSnapshot,
  type Capabilities,
  type Change,
  type IUIError,
  type SurfaceSnapshot,
  type ValidationState,
  type View,
} from '@iui/protocol';

import { canonicalByteLength, effectiveLimits, isAncestorPath } from './catalog.js';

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
