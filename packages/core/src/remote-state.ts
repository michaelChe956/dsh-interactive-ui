/**
 * 远端事实：权威快照筛选、卡片版本决策、回执合并与公开投影。
 *
 * 这里只提供值与判据；读取目标、水位与票据仍由控制器实例持有。
 */
import type { IUIError, Receipt, SurfaceSnapshot } from '@iui/protocol';

import { deepClone, isPlainObject } from './catalog.js';

/** 卡片状态全集：判定快照是否完整时用。 */
const SURFACE_STATUSES: readonly string[] = [
  'open',
  'submitting',
  'uncertain',
  'submitted',
  'partial',
  'closed',
  'expired',
];

/**
 * 回执账：同一操作只留状态版本较大者。
 *
 * 公开投影按首次出现的顺序给出，重复与低版本不产生新的对外变更。
 */
export class ReceiptLedger {
  private readonly entries = new Map<string, Receipt>();

  /** 合并一条回执；状态版本不更大时忽略。 */
  merge(receipt: Receipt): boolean {
    const known = this.entries.get(receipt.operationId);
    if (known !== undefined && known.statusVersion >= receipt.statusVersion) {
      return false;
    }
    this.entries.set(receipt.operationId, deepClone(receipt));
    return true;
  }

  /** 合并一批回执，返回是否有变化。 */
  mergeAll(receipts: readonly Receipt[] | undefined): boolean {
    let changed = false;
    for (const receipt of receipts ?? []) {
      changed = this.merge(receipt) || changed;
    }
    return changed;
  }

  /** 已知的最高状态版本。 */
  statusVersion(operationId: string): number | undefined {
    return this.entries.get(operationId)?.statusVersion;
  }

  /** 全部回执里的最高状态版本：卡片状态版本的水位。 */
  maxStatusVersion(): number {
    let max = 0;
    for (const receipt of this.entries.values()) {
      if (receipt.statusVersion > max) {
        max = receipt.statusVersion;
      }
    }
    return max;
  }

  /** 公开投影：稳定顺序、无重复。 */
  project(): Receipt[] {
    return [...this.entries.values()].map((receipt) => deepClone(receipt));
  }

  /** 清空：终止时不再保留任何回执。 */
  clear(): void {
    this.entries.clear();
  }
}

/**
 * 完整快照判定。
 *
 * 协议与目录、同卡标识、正安全整数版本、合法状态、标题与摘要、对象数据、
 * 展开的视图（模式、根、组件、申请动作）与顶层有效动作都要齐；
 * 存在的保护、预检与回执也要能安全消费。
 */
export function isCompleteSnapshot(value: unknown, surfaceId: string): value is SurfaceSnapshot {
  if (!isPlainObject(value)) {
    return false;
  }
  if (value.protocol !== 'iui/1.0' || value.catalog !== 'base/1') {
    return false;
  }
  if (value.surfaceId !== surfaceId) {
    return false;
  }
  const revision = value.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    return false;
  }
  if (typeof value.status !== 'string' || !SURFACE_STATUSES.includes(value.status)) {
    return false;
  }
  if (typeof value.title !== 'string' || typeof value.summary !== 'string') {
    return false;
  }
  if (!isPlainObject(value.data)) {
    return false;
  }
  if (!isPlainObject(value.view)) {
    return false;
  }
  const view = value.view;
  if (!Array.isArray(view.modes) || view.modes.length === 0) {
    return false;
  }
  if (typeof view.root !== 'string' || view.root === '') {
    return false;
  }
  if (!Array.isArray(view.components) || !Array.isArray(view.actions)) {
    return false;
  }
  if (!Array.isArray(value.actions)) {
    return false;
  }
  if (value.protected !== undefined) {
    if (!Array.isArray(value.protected)) {
      return false;
    }
    if (!value.protected.every((path) => typeof path === 'string')) {
      return false;
    }
  }
  if (value.receipts !== undefined) {
    if (!Array.isArray(value.receipts)) {
      return false;
    }
    if (
      !value.receipts.every(
        (receipt) =>
          isPlainObject(receipt) &&
          typeof receipt.operationId === 'string' &&
          typeof receipt.statusVersion === 'number',
      )
    ) {
      return false;
    }
  }
  if (value.validation !== undefined) {
    if (!isPlainObject(value.validation)) {
      return false;
    }
    const validation = value.validation;
    if (
      typeof validation.dataRevision !== 'number' ||
      typeof validation.templateFingerprint !== 'string' ||
      typeof validation.sourceVersion !== 'string' ||
      typeof validation.ruleVersion !== 'string' ||
      !Array.isArray(validation.issues)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 冲突错误里只有宿主明确约定的 `data.snapshot` 才算权威快照。
 *
 * 错误元数据不是可信返回值：摘要、缺字段或别卡的快照都当没有。
 */
export function authoritativeSnapshot(error: IUIError, surfaceId: string): SurfaceSnapshot | null {
  const data = error.data;
  if (!isPlainObject(data)) {
    return null;
  }
  const value = data.snapshot;
  if (!isCompleteSnapshot(value, surfaceId)) {
    return null;
  }
  return value;
}
