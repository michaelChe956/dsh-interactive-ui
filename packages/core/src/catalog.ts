/**
 * 常量与小型纯工具：受限指针寻址、类型化比较、深拷贝、编号生成与限额归并。
 *
 * 本模块没有任何模块级可变状态；每个函数只依赖入参。
 */
import { DEFAULT_LIMITS, canonicalize, type Capabilities, type Limits } from '@iui/protocol';

/** 合并保存的默认节流窗口（毫秒）。 */
export const DEFAULT_DEBOUNCE_MS = 500;

/** 全量还原确认凭据的有效期（毫秒）。 */
export const RESET_ALL_TOKEN_TTL_MS = 5 * 60 * 1000;

/** 保存操作编号前缀。 */
export const MUTATION_ID_PREFIX = 'mut_';

/** 普通对象判定：原型是 Object.prototype 或 null。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 深拷贝 JSON 形态的值；传入对象不会被共享。 */
export function deepClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      copy[key] = deepClone(value[key]);
    }
    return copy as unknown as T;
  }
  return value;
}

/** 数组下标段：规范十进制，不接受前导零与负号。 */
export function isArrayIndex(segment: string): boolean {
  return /^(0|[1-9][0-9]*)$/.test(segment);
}

/** 按受限指针取值；不存在时 found 为 false。 */
export function readPointer(data: unknown, pointer: string): { found: boolean; value: unknown } {
  let current: unknown = data;
  for (const segment of pointer.slice(1).split('/')) {
    if (Array.isArray(current)) {
      if (!isArrayIndex(segment)) {
        return { found: false, value: undefined };
      }
      const index = Number(segment);
      if (index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index];
      continue;
    }
    if (isPlainObject(current) && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
      continue;
    }
    return { found: false, value: undefined };
  }
  return { found: true, value: current };
}

/** 是否祖先路径：按段比较，同路径不算祖先。 */
export function isAncestorPath(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) {
    return false;
  }
  return descendant.startsWith(`${ancestor}/`);
}

/** 在副本上写入受限指针；缺失的中间容器按对象补齐，数组不扩容。 */
export function writePointer(
  data: Record<string, unknown>,
  pointer: string,
  value: unknown,
): Record<string, unknown> {
  const root = deepClone(data);
  setIn(root, pointer.slice(1).split('/'), value);
  return root;
}

function setIn(target: unknown, segments: string[], value: unknown): boolean {
  const [head, ...rest] = segments;
  if (head === undefined) {
    return false;
  }
  if (rest.length === 0) {
    if (Array.isArray(target)) {
      if (!isArrayIndex(head)) {
        return false;
      }
      const index = Number(head);
      if (index >= target.length) {
        return false;
      }
      target[index] = value;
      return true;
    }
    if (isPlainObject(target)) {
      target[head] = value;
      return true;
    }
    return false;
  }
  if (Array.isArray(target)) {
    if (!isArrayIndex(head)) {
      return false;
    }
    const index = Number(head);
    if (index >= target.length) {
      return false;
    }
    return setIn(target[index], rest, value);
  }
  if (isPlainObject(target)) {
    const child = Object.prototype.hasOwnProperty.call(target, head) ? target[head] : undefined;
    if (!isPlainObject(child) && !Array.isArray(child)) {
      target[head] = {};
    }
    return setIn(target[head], rest, value);
  }
  return false;
}

/** 类型化的深相等：数字与字符串、布尔与字符串都判为不等。 */
export function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (left === null || right === null || left === undefined || right === undefined) {
    return false;
  }
  if (typeof left !== typeof right) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => valuesEqual(item, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) && valuesEqual(left[key], right[key]),
    );
  }
  return false;
}

/** 类型化差异：缺失与 null 都算空值，二者互相视为相同。 */
export function valuesDiffer(left: unknown, right: unknown): boolean {
  const normalizedLeft = left === undefined ? null : left;
  const normalizedRight = right === undefined ? null : right;
  return !valuesEqual(normalizedLeft, normalizedRight);
}

/** 随机十六进制串；不依赖时间与全局计数器。 */
export function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  globalThis.crypto.getRandomValues(bytes);
  let text = '';
  for (const byte of bytes) {
    text += byte.toString(16).padStart(2, '0');
  }
  return text;
}

/** 保存操作编号：`mut_` 加 24 位小写十六进制。 */
export function generateMutationId(): string {
  return `${MUTATION_ID_PREFIX}${randomHex(12)}`;
}

/** 规范文本的 UTF-8 字节数。 */
export function canonicalByteLength(value: unknown): number {
  return new TextEncoder().encode(canonicalize(value)).length;
}

/** 限额归并：默认值与宿主能力取更严的一侧。 */
export function effectiveLimits(caps: Capabilities): Limits {
  const resolved: Limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    const capability = caps.limits?.[key];
    if (typeof capability === 'number') {
      resolved[key] = Math.min(resolved[key], capability);
    }
  }
  return resolved;
}
