/**
 * 常量与小型纯工具：受限指针寻址、类型化比较、深拷贝、编号生成与限额归并。
 *
 * 本模块没有任何模块级可变状态；每个函数只依赖入参。
 */
import {
  DEFAULT_LIMITS,
  canonicalize,
  type Capabilities,
  type IUIError,
  type Limits,
} from '@iui/protocol';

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

/**
 * 把值写到目标对象的自有属性上。
 *
 * 用 `defineProperty` 而不是赋值：`__proto__` 这类键名走赋值会改掉原型，
 * 让副本的结构与原值不同，规范化时还会抛错。
 */
function assignOwn(target: Record<string, unknown> | unknown[], key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** 深拷贝 JSON 形态的值；传入对象不会被共享，也不会被改结构。 */
export function deepClone<T>(value: T): T {
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      assignOwn(copy, String(index), deepClone(value[index]));
    }
    return copy as unknown as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      assignOwn(copy, key, deepClone(value[key]));
    }
    return copy as unknown as T;
  }
  return value;
}

/** 递归冻结自有结构；调用方的原件不会被冻结。 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  Object.freeze(value);
  return value;
}

/**
 * 不可信值的判定结果：不可表示时给出协议错误与目标路径。
 *
 * 错误码固定为 `INVALID_FIELD`，路径是调用方给出的目标地址。
 */
export type RepresentableValue =
  | { ok: true; value: unknown }
  | { ok: false; error: IUIError };

/** 不可信值检查的规模上限：超过即判不可表示，避免无界遍历。 */
const MAX_VALUE_NODES = 10_000;

/** 遍历一帧：显式栈里的容器。 */
interface ValueFrame {
  value: object;
  path: string;
  /** 数组下标游标。 */
  index: number;
  /** 数组长度。 */
  length: number;
  /** 对象键队列。 */
  keys: string[];
  /** 对象键游标。 */
  keyIndex: number;
}

/**
 * 检查值能否按 JSON 形态表示。
 *
 * 只接受有限数、合法字符串、布尔、null、密集数组与普通对象；
 * 循环引用、不可表示的数值、稀疏数组、孤立代理项与访问器属性都判不可表示。
 * 遍历用显式栈，深结构不会栈溢出。
 */
export function checkRepresentable(value: unknown, path: string): RepresentableValue {
  const detail = findUnrepresentable(value, path);
  if (detail !== null) {
    return {
      ok: false,
      error: { code: 'INVALID_FIELD', message: `不可表示的值：${detail}`, path },
    };
  }
  return { ok: true, value };
}

/**
 * 取一份与原件隔离的自有副本。
 *
 * 值不可表示时返回协议错误，不抛异常；合法值的副本不与原件共享任何引用。
 */
export function cloneRepresentable(value: unknown, path: string): RepresentableValue {
  const checked = checkRepresentable(value, path);
  if (!checked.ok) {
    return checked;
  }
  return { ok: true, value: cloneJsonValue(value) };
}

/** 找出第一个不可表示的位置；没有则返回 null。 */
function findUnrepresentable(root: unknown, rootPath: string): string | null {
  const ancestors = new Set<object>();
  const stack: ValueFrame[] = [];
  let nodes = 0;

  const push = (value: unknown, path: string): string | null => {
    nodes += 1;
    if (nodes > MAX_VALUE_NODES) {
      return `${path}：值规模超过上限`;
    }
    if (value === null) {
      return null;
    }
    const kind = typeof value;
    if (kind === 'boolean') {
      return null;
    }
    if (kind === 'number') {
      return Number.isFinite(value as number) ? null : `${path}：不可表示的数值`;
    }
    if (kind === 'string') {
      return (value as string).isWellFormed() ? null : `${path}：字符串含孤立代理项`;
    }
    if (kind !== 'object') {
      return `${path}：不可表示的类型 ${kind}`;
    }
    const container = value as object;
    if (ancestors.has(container)) {
      return `${path}：循环引用`;
    }
    if (Array.isArray(container)) {
      if (container.length > MAX_VALUE_NODES) {
        return `${path}：数组长度超过上限`;
      }
      const indexes = Object.keys(container).filter((key) => /^(0|[1-9][0-9]*)$/.test(key));
      if (indexes.length !== container.length) {
        return `${path}：稀疏数组`;
      }
    } else if (!isPlainObject(container)) {
      return `${path}：不可表示的对象类型`;
    }
    ancestors.add(container);
    stack.push({
      value: container,
      path,
      index: 0,
      length: Array.isArray(container) ? container.length : 0,
      keys: Array.isArray(container) ? [] : Object.keys(container),
      keyIndex: 0,
    });
    return null;
  };

  const first = push(root, rootPath);
  if (first !== null) {
    return first;
  }
  while (stack.length > 0) {
    const frame = stack[stack.length - 1] as ValueFrame;
    if (Array.isArray(frame.value)) {
      if (frame.index >= frame.length) {
        ancestors.delete(frame.value);
        stack.pop();
        continue;
      }
      const index = frame.index;
      frame.index += 1;
      const failure = push(frame.value[index], `${frame.path}/${index}`);
      if (failure !== null) {
        return failure;
      }
      continue;
    }
    if (frame.keyIndex >= frame.keys.length) {
      ancestors.delete(frame.value);
      stack.pop();
      continue;
    }
    const key = frame.keys[frame.keyIndex] as string;
    frame.keyIndex += 1;
    const descriptor = Object.getOwnPropertyDescriptor(frame.value, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      // 访问器不执行，也不接受。
      return `${frame.path}/${key}：不接受访问器属性`;
    }
    const failure = push(descriptor.value, `${frame.path}/${key}`);
    if (failure !== null) {
      return failure;
    }
  }
  return null;
}

/** 按来源创建同形的空容器。 */
function createContainer(source: object): Record<string, unknown> | unknown[] {
  return Array.isArray(source) ? [] : {};
}

/** 迭代式深拷贝：保留自有数据键语义，与原件不共享引用。 */
function cloneJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  // 共享的子对象在副本里仍是同一个副本对象，不会被复制成多份。
  const seen = new Map<object, Record<string, unknown> | unknown[]>();
  const root = createContainer(value);
  seen.set(value, root);
  const stack: Array<{ target: Record<string, unknown> | unknown[]; source: object }> = [
    { target: root, source: value },
  ];
  while (stack.length > 0) {
    const frame = stack.pop() as {
      target: Record<string, unknown> | unknown[];
      source: object;
    };
    const source = frame.source;
    if (Array.isArray(source)) {
      for (let index = 0; index < source.length; index += 1) {
        const item = source[index];
        if (item !== null && typeof item === 'object') {
          const existing = seen.get(item);
          if (existing !== undefined) {
            assignOwn(frame.target, String(index), existing);
            continue;
          }
          const child = createContainer(item);
          seen.set(item, child);
          assignOwn(frame.target, String(index), child);
          stack.push({ target: child, source: item });
        } else {
          assignOwn(frame.target, String(index), item);
        }
      }
      continue;
    }
    for (const key of Object.keys(source)) {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      const item = descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
      if (item !== null && typeof item === 'object') {
        const existing = seen.get(item);
        if (existing !== undefined) {
          assignOwn(frame.target, key, existing);
          continue;
        }
        const child = createContainer(item);
        seen.set(item, child);
        assignOwn(frame.target, key, child);
        stack.push({ target: child, source: item });
      } else {
        assignOwn(frame.target, key, item);
      }
    }
  }
  return root;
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

/** 在自有副本上写入受限指针；缺失的中间容器按对象补齐，数组不扩容。 */
export function writePointer(
  data: Record<string, unknown>,
  pointer: string,
  value: unknown,
): Record<string, unknown> {
  const root = deepClone(data);
  setIn(root, pointer.slice(1).split('/'), deepClone(value));
  return root;
}

/**
 * 在目标上就地写入受限指针。
 *
 * 目标必须是控制器自有的副本；这里不再复制整棵树。
 */
export function setPointer(
  target: Record<string, unknown>,
  pointer: string,
  value: unknown,
): Record<string, unknown> {
  setIn(target, pointer.slice(1).split('/'), deepClone(value));
  return target;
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
      assignOwn(target, String(index), value);
      return true;
    }
    if (isPlainObject(target)) {
      assignOwn(target, head, value);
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
      assignOwn(target, head, {});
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

/**
 * 规范文本的 UTF-8 字节数。
 *
 * 输入无法规范化时不抛错，按不可测量的上界返回，让调用方得到逻辑错误而不是异常。
 */
export function canonicalByteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(canonicalize(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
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
