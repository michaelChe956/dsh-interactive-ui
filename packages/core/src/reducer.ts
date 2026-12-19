/**
 * 纯归约：把差量应用到工作数据、折叠人工保护、比较两侧差异。
 *
 * 这里不发请求、不读时钟、不碰宿主；同样的入参总是得到同样的结果。
 */
import type { Change } from '@iui/protocol';

import { deepClone, readPointer, setPointer, valuesDiffer } from './catalog.js';

/**
 * 把一批差量应用到数据；reset 回到初值，resetAll 回到整份初值。
 *
 * 入参不被修改：函数先取一份自有副本，再在这份副本上就地写入，
 * 避免每条差量都复制整棵树。
 */
export function applyChanges(
  data: Record<string, unknown>,
  changes: readonly Change[],
  initial: Record<string, unknown>,
): Record<string, unknown> {
  let result = deepClone(data);
  for (const change of changes) {
    if (change.op === 'resetAll') {
      result = deepClone(initial);
      continue;
    }
    if (change.op === 'reset') {
      const initialValue = readPointer(initial, change.path);
      setPointer(result, change.path, initialValue.found ? initialValue.value : null);
      continue;
    }
    setPointer(result, change.path, change.value);
  }
  return result;
}

/**
 * 整卡还原的工作层预览：只把给定的获准路径还原成初值，其余保持基线。
 *
 * 宿主字段无法推定时不由客户端整体替换；初值缺失的单项按 null 归约。
 */
export function applyResetAllPreview(
  data: Record<string, unknown>,
  initial: Record<string, unknown>,
  resettable: readonly string[],
): Record<string, unknown> {
  const result = deepClone(data);
  for (const path of resettable) {
    const initialValue = readPointer(initial, path);
    setPointer(result, path, initialValue.found ? initialValue.value : null);
  }
  return result;
}

/** 同路径后写覆盖先写；reset 与 set 互相覆盖；resetAll 独占整批。 */
export function mergeChanges(queue: readonly Change[], change: Change): Change[] {
  if (change.op === 'resetAll') {
    return [{ op: 'resetAll' }];
  }
  const result: Change[] = [];
  let replaced = false;
  for (const item of queue) {
    if (item.op !== 'resetAll' && item.path === change.path) {
      if (!replaced) {
        result.push(change);
        replaced = true;
      }
      continue;
    }
    result.push(item);
  }
  if (!replaced) {
    result.push(change);
  }
  return result;
}

/**
 * 合并两批差量：较新的批次覆盖同路径的较旧批次，较旧的在先。
 * 用于保存失败后恢复差量，以及在途批次与新编辑的叠加。
 */
export function mergeChangeList(newer: readonly Change[], older: readonly Change[]): Change[] {
  const newerPaths = new Set<string>();
  for (const change of newer) {
    if (change.op !== 'resetAll') {
      newerPaths.add(change.path);
    }
  }
  const result: Change[] = [];
  for (const change of older) {
    if (change.op === 'resetAll') {
      continue;
    }
    if (newerPaths.has(change.path)) {
      continue;
    }
    result.push(change);
  }
  result.push(...newer);
  return result;
}

/** 人工保护折叠：set 加入，reset 移除，resetAll 清空。 */
export function foldProtected(base: readonly string[], changes: readonly Change[]): string[] {
  const protectedPaths = new Set(base);
  for (const change of changes) {
    if (change.op === 'resetAll') {
      protectedPaths.clear();
      continue;
    }
    if (change.op === 'set') {
      protectedPaths.add(change.path);
      continue;
    }
    protectedPaths.delete(change.path);
  }
  return [...protectedPaths];
}

/** 一批差量触及的路径；resetAll 展开到调用方给出的候选集合。 */
export function touchedPaths(changes: readonly Change[]): string[] {
  const paths: string[] = [];
  for (const change of changes) {
    if (change.op === 'resetAll') {
      continue;
    }
    if (!paths.includes(change.path)) {
      paths.push(change.path);
    }
  }
  return paths;
}

/** 两侧在同一组候选路径上的差异。 */
export function diffPaths(
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
  candidates: readonly string[],
): Array<{ path: string; local: unknown; remote: unknown }> {
  const differences: Array<{ path: string; local: unknown; remote: unknown }> = [];
  for (const path of candidates) {
    const localValue = readPointer(local, path).value;
    const remoteValue = readPointer(remote, path).value;
    if (valuesDiffer(localValue, remoteValue)) {
      differences.push({ path, local: localValue, remote: remoteValue });
    }
  }
  return differences;
}
