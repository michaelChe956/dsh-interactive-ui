/**
 * 卡片材料与变更工具：建卡时收窄动作、按身份应用变更、生成预检记录。
 *
 * 全部是纯函数或只读依赖的函数，不碰存储与网络；领域服务与操作生命周期共用。
 */
import { randomBytes } from 'node:crypto';
import {
  canonicalize,
  sha256Hex,
  type ActionDescriptor,
  type ActionRequest,
  type Issue,
  type Mutation,
  type Scope,
  type SurfaceSnapshot,
  type Change,
  type View,
} from '@iui/protocol';
import { LOCAL_ACTION_IDS } from '@iui/core';
import { INLINE_SOURCE_VERSION, VALIDATION_TTL_MS } from './constants.js';
import type { ProviderHost } from './provider.js';
import { isPlainObject } from './operations.js';
import type { SurfaceRecord, ValidationRecord } from './operations.js';

/** 一次读写的结果快照里不落库的部分：预检与回执另行组合，保护路径单独成列。 */
export function stripTransient(snapshot: SurfaceSnapshot): SurfaceSnapshot {
  const { validation, receipts, protected: protectedPaths, ...rest } = snapshot;
  void validation;
  void receipts;
  void protectedPaths;
  return rest;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

/** 卡片 ID：宿主生成的不透明标识。 */
export function newSurfaceId(): string {
  return `sf_${randomBytes(8).toString('hex')}`;
}

/** 准备记录的 ID。 */
export function newPrepareId(): string {
  return `prep_${randomBytes(8).toString('hex')}`;
}

/** 请求摘要：同一幂等键带了不同内容即为冲突。 */
export function digestOf(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

/** 受限 JSON Pointer 的段：`~1` 还原为 /，`~0` 还原为 ~。 */
function segmentsOf(pointer: string): string[] {
  return pointer.slice(1).split('/').map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function valueAt(data: unknown, segments: readonly string[]): { found: boolean; value: unknown } {
  let current: unknown = data;
  for (const segment of segments) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return { found: false, value: undefined };
    current = current[segment];
  }
  return { found: true, value: current };
}

/** 沿路径赋值；中间对象缺失时建空对象。路径已由协议校验为已声明的受限指针。 */
function setValueAt(data: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  let target = data;
  for (const segment of segments.slice(0, -1)) {
    if (!isPlainObject(target[segment])) target[segment] = {};
    target = target[segment] as Record<string, unknown>;
  }
  const last = segments[segments.length - 1];
  if (last !== undefined) target[last] = value;
}

/** 两个路径是否相同或互为祖先与后代。 */
export function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export interface AppliedChanges {
  data: Record<string, unknown>;
  protectedPaths: string[];
}

/**
 * 应用一批已通过协议校验的变更。
 * `who` 是 `user` 时改动的路径进入人工保护（防 AI 覆盖），`resetAll` 清空保护；
 * `ai` 更新不改保护；`reset` 回到同卡初值，初值里没有则为 null。
 */
export function applyChanges(
  record: Pick<SurfaceRecord, 'snapshot' | 'initialData' | 'protectedPaths'>,
  changes: readonly Change[],
  who: 'user' | 'ai',
): AppliedChanges {
  const data = clone(record.snapshot.data);
  const protectedSet = new Set(record.protectedPaths);
  for (const change of changes) {
    if (change.op === 'resetAll') {
      for (const key of Object.keys(data)) delete data[key];
      Object.assign(data, clone(record.initialData));
      protectedSet.clear();
      continue;
    }
    const segments = segmentsOf(change.path);
    if (change.op === 'set') {
      setValueAt(data, segments, clone(change.value));
    } else {
      const initial = valueAt(record.initialData, segments);
      setValueAt(data, segments, initial.found ? clone(initial.value) : null);
    }
    if (who === 'user') protectedSet.add(change.path);
  }
  return { data, protectedPaths: [...protectedSet] };
}

/** 变更里除整卡还原外的每一个路径。 */
export function changedPaths(changes: readonly Change[]): string[] {
  return changes.flatMap((change) => (change.op === 'resetAll' ? [] : [change.path]));
}

/** 只改状态的卡片记录：版本加一，快照里的版本与状态同步；不改数据与保护。 */
export function withStatus(record: SurfaceRecord, status: SurfaceRecord['status'], now: number): SurfaceRecord {
  const revision = record.revision + 1;
  return {
    ...record,
    revision,
    status,
    snapshot: { ...record.snapshot, revision, status },
    updatedAt: now,
  };
}

/** 一条变更请求的规范摘要；同一变更编号重试时据此判断内容是否一致。 */
export function mutationDigest(mutation: Mutation): string {
  return digestOf({
    baseRevision: mutation.baseRevision,
    mutationId: mutation.mutationId,
    changes: mutation.changes,
  });
}

/**
 * 模型申请的动作经宿主收窄后的有效清单。
 * 本地动作只有白名单内的可执行；普通对话动作需要预览确认，宿主支持投递时才可执行；
 * 业务写入动作只能来自已登记的模板，内联卡一律不可执行。
 */
export function narrowActions(
  requests: readonly ActionRequest[],
  options: { templateCard: boolean; agentDelivery: boolean; providers: ProviderHost },
): ActionDescriptor[] {
  return requests.map((request) => {
    switch (request.kind) {
      case 'local':
        return { ...request, prepare: 'none', executable: LOCAL_ACTION_IDS.includes(request.id), terminal: false };
      case 'agent':
        return { ...request, prepare: 'required', executable: options.agentDelivery, terminal: false };
      case 'tool': {
        const binding = options.templateCard ? options.providers.bindingFor(request.id) : undefined;
        const executable = binding !== undefined && binding.kind === 'tool';
        return executable && binding !== undefined
          ? {
              ...request,
              prepare: binding.prepare,
              executable: true,
              terminal: binding.terminal,
            }
          : { ...request, prepare: 'none', executable: false, terminal: false };
      }
    }
  });
}

/** 内联视图的指纹：视图的规范摘要，随创建固定下来。 */
export function inlineFingerprint(view: View): string {
  return sha256Hex(canonicalize(view));
}

/**
 * 预检：按数据版本、模板指纹与来源版本三版本记录一次有效结果。
 * 内联卡没有业务规则；模板卡的问题来自来源自带的问题与提供方登记的规则。
 */
export function makeValidation(
  record: Pick<SurfaceRecord, 'scope' | 'surfaceId' | 'templateRef'>,
  revision: number,
  data: Record<string, unknown>,
  versions: { templateFingerprint: string; sourceVersion: string },
  sourceIssues: readonly Issue[],
  providers: ProviderHost,
  now: number,
): ValidationRecord {
  const { ruleVersion, issues } = providers.precheck({
    templateId: record.templateRef === null ? undefined : record.templateRef.split('@')[0] ?? undefined,
    data,
    templateFingerprint: versions.templateFingerprint,
    sourceVersion: versions.sourceVersion,
    sourceIssues: [...sourceIssues],
  });
  return {
    scope: { ...record.scope },
    surfaceId: record.surfaceId,
    dataRevision: revision,
    templateFingerprint: versions.templateFingerprint,
    sourceVersion: versions.sourceVersion,
    ruleVersion,
    issues,
    expiresAt: new Date(now + VALIDATION_TTL_MS).toISOString(),
  };
}

/** 卡片来源版本的材料；内联卡用固定的来源版本与视图指纹。 */
export function inlineVersions(view: View): { templateFingerprint: string; sourceVersion: string } {
  return { templateFingerprint: inlineFingerprint(view), sourceVersion: INLINE_SOURCE_VERSION };
}

export { segmentsOf };

export type { Scope };
