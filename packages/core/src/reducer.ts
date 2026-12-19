/**
 * 纯归约：把差量应用到工作数据、折叠人工保护、比较两侧差异。
 *
 * 这里不发请求、不读时钟、不碰宿主；同样的入参总是得到同样的结果。
 */
import type { Change } from '@iui/protocol';

import { deepClone, readPointer, setPointer, valuesDiffer } from './catalog.js';

/**
 * 工作层归约的可观测统计。
 *
 * 整树重建、对外隔离副本与单值复制分别计数，便于断言「一次重算只建一份整树」。
 */
export interface WorkLayerStats {
  /** 工作层整树重建次数。 */
  workingTreeCopies: number;
  /** 对外隔离副本次数。 */
  isolatedCopies: number;
  /** 单值复制次数。 */
  valueCopies: number;
}

/** 工作层缓存：命中时不重建内部副本。 */
export interface WorkingCache {
  data: Record<string, unknown> | null;
}

/** 队列里的差量：S2 规定队列只有 set 与 reset。 */
export type QueueChange =
  | { op: 'set'; path: string; value: unknown }
  | { op: 'reset'; path: string };

/** 工作层折叠的输入。 */
export interface WorkingLayerInput {
  /** 已确认基线。 */
  saved: Record<string, unknown>;
  /** 在途批的实际变更。 */
  ownerChanges?: readonly Change[];
  /** 整卡还原预览的获准路径。 */
  previewPaths?: readonly string[];
  /** 待发队列：只有 set 与 reset。 */
  queue?: readonly QueueChange[];
  /** 同卡初值。 */
  initial: Record<string, unknown>;
}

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
  return foldWorkingLayer({ saved: data, ownerChanges: changes, initial });
}
/**
 * 折叠工作层：saved → owner.changes → queue。
 *
 * 只建一份可写整树：整卡预览与后队列在其上连续应用，对外隔离副本另行计数。
 *
 * 提供预览路径时以 saved 为基线，只把预览清单内的路径还原成初值；
 * 只有不带预览路径的全量替换入口才复制整份初值。
 */
export function foldWorkingLayer(
  input: WorkingLayerInput,
  stats?: WorkLayerStats,
): Record<string, unknown> {
  const ownerChanges = input.ownerChanges ?? [];
  const ownerReset = ownerChanges.findLastIndex((change) => change.op === 'resetAll');
  const preview = input.previewPaths !== undefined;
  const base = preview ? input.saved : ownerReset >= 0 ? input.initial : input.saved;
  const work = cloneTree(base, stats);
  if (preview) {
    applyRange(work, ownerChanges, 0, ownerReset + 1, input.initial, stats);
    applyPreviewOnto(work, input.previewPaths ?? [], input.initial, stats);
    applyRange(work, ownerChanges, ownerReset + 1, ownerChanges.length, input.initial, stats);
  } else {
    applyRange(
      work,
      ownerChanges,
      ownerReset >= 0 ? ownerReset + 1 : 0,
      ownerChanges.length,
      input.initial,
      stats,
    );
  }
  const queue = input.queue ?? [];
  applyRange(work, queue, 0, queue.length, input.initial, stats);
  return work;
}

/**
 * 读工作层：缓存命中时不重建内部副本。
 *
 * 缓存的失效由调用方在状态变化时决定（把 cache.data 置空）。
 */
export function readWorkingLayer(
  cache: WorkingCache,
  input: WorkingLayerInput,
  stats?: WorkLayerStats,
): Record<string, unknown> {
  if (cache.data === null) {
    cache.data = foldWorkingLayer(input, stats);
  }
  return cache.data;
}

/** 对外隔离副本：与内部工作副本断开引用，单独计数。 */
export function isolateWorkingCopy(
  value: Record<string, unknown>,
  stats?: WorkLayerStats,
): Record<string, unknown> {
  if (stats !== undefined) {
    stats.isolatedCopies += 1;
  }
  return deepClone(value);
}

/** 唯一的带统计整树克隆入口：工作层的整树副本都从这里产生。 */
function cloneTree(
  source: Record<string, unknown>,
  stats?: WorkLayerStats,
): Record<string, unknown> {
  if (stats !== undefined) {
    stats.workingTreeCopies += 1;
  }
  return deepClone(source);
}

/** 在自有副本上就地应用一段差量。 */
function applyRange(
  target: Record<string, unknown>,
  changes: readonly Change[],
  start: number,
  end: number,
  initial: Record<string, unknown>,
  stats?: WorkLayerStats,
): void {
  for (let index = start; index < end; index += 1) {
    const change = changes[index];
    if (change === undefined || change.op === 'resetAll') continue;
    if (change.op === 'reset') {
      const initialValue = readPointer(initial, change.path);
      if (stats !== undefined) {
        stats.valueCopies += 1;
      }
      setPointer(target, change.path, initialValue.found ? initialValue.value : null);
      continue;
    }
    if (stats !== undefined) {
      stats.valueCopies += 1;
    }
    setPointer(target, change.path, change.value);
  }
}

/** 在自有副本上就地应用整卡还原预览。 */
function applyPreviewOnto(
  target: Record<string, unknown>,
  previewPaths: readonly string[],
  initial: Record<string, unknown>,
  stats?: WorkLayerStats,
): void {
  for (const path of previewPaths) {
    const initialValue = readPointer(initial, path);
    if (stats !== undefined) {
      stats.valueCopies += 1;
    }
    setPointer(target, path, initialValue.found ? initialValue.value : null);
  }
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
  return foldWorkingLayer({ saved: data, previewPaths: resettable, initial });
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
