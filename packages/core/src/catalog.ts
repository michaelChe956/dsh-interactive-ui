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

/**
 * 值边界的两个预算。
 *
 * 深度上限防递归栈溢出：值随后要交给协议里的递归校验函数，深度必须有界。
 * 字节上限用协议默认的展开字节预算：宽数组本身是合法 JSON，不按节点数拒绝。
 */
const MAX_VALUE_DEPTH = 512;
const MAX_VALUE_BYTES = DEFAULT_LIMITS.expandedBytes;

/**
 * 内部控制流标记。
 *
 * 只按身份比较：异常对象本身可能是不可反射的代理，读它的属性会再抛。
 */
const SHAPE_REJECTED = Symbol('shape-rejected');
const DEPTH_EXCEEDED = Symbol('depth-exceeded');
const BYTES_EXCEEDED = Symbol('bytes-exceeded');

type JsonContainer = Record<string, unknown> | unknown[];

interface ValueFrame {
  source: object;
  /** 副本目标；只检查形状时没有副本。 */
  target: JsonContainer | undefined;
  keys: string[];
  index: number;
  /** 已累计的子树字节上界。 */
  bytes: number;
}

/** 只检查形状，不取得原件所有权。 */
export function checkRepresentable(value: unknown, path: string): RepresentableValue {
  return inspectValue(value, path, false);
}

/** 在同一次遍历中检查并复制，避免在检查后再次读取原件。 */
export function cloneRepresentable(value: unknown, path: string): RepresentableValue {
  return inspectValue(value, path, true);
}

/** 标量的规范字节上界：字符串按 UTF-8 上界加引号，数字按十进制长度。 */
function scalarBytes(value: unknown): number {
  if (value === null) return 4;
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'number') return String(value).length + 1;
  return (value as string).length * 3 + 2;
}

/** 键的规范字节上界：转义后长度加引号与冒号。 */
function keyBytes(key: string): number {
  return key.length * 6 + 3;
}

/**
 * 单趟遍历：只用自有数据属性的描述符读取值，直接用读到的内容构造副本。
 *
 * 字节预算在遍历中累加，共享引用按展开计入；祖先环与形状不合法一律不可表示。
 */
function inspectValue(root: unknown, path: string, copy: boolean): RepresentableValue {
  const owned = copy ? new Map<object, JsonContainer>() : undefined;
  const completed = new Map<object, number>();
  const ancestors = new Set<object>();
  const stack: ValueFrame[] = [];

  const rejectShape = (): RepresentableValue => ({
    ok: false,
    error: { code: 'INVALID_FIELD', message: '值不能安全表示为 JSON', path },
  });
  const rejectBudget = (limit: string, message: string): RepresentableValue => ({
    ok: false,
    error: { code: 'LIMIT_EXCEEDED', message, path, data: { limit } },
  });

  try {
    /**
     * 打开一个节点。
     *
     * 标量直接给出字节；容器推入新帧，字节在帧完成时结算。
     */
    const open = (value: unknown): { value: unknown; bytes: number; pending: boolean } => {
      if (value === null) return { value: null, bytes: scalarBytes(null), pending: false };
      const kind = typeof value;
      if (kind === 'boolean') {
        return { value, bytes: scalarBytes(value), pending: false };
      }
      if (kind === 'number') {
        if (!Number.isFinite(value as number)) throw SHAPE_REJECTED;
        return { value, bytes: scalarBytes(value), pending: false };
      }
      if (kind === 'string') {
        if (!(value as string).isWellFormed()) throw SHAPE_REJECTED;
        return { value, bytes: scalarBytes(value), pending: false };
      }
      if (kind !== 'object') throw SHAPE_REJECTED;
      const source = value as object;
      if (ancestors.has(source)) throw SHAPE_REJECTED;
      const cached = completed.get(source);
      if (cached !== undefined) {
        // 共享引用：按展开计入字节，不再遍历子树。
        return { value: owned?.get(source), bytes: cached, pending: false };
      }
      const array = Array.isArray(source);
      if (!array && !isPlainObject(source)) throw SHAPE_REJECTED;
      let length = 0;
      if (array) {
        const descriptor = Object.getOwnPropertyDescriptor(source, 'length');
        if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) throw SHAPE_REJECTED;
        length = descriptor.value as number;
        if (!Number.isSafeInteger(length) || length < 0) throw SHAPE_REJECTED;
      }
      const keys: string[] = [];
      let own = 2;
      for (const key of Reflect.ownKeys(source)) {
        if (array && key === 'length') continue;
        if (typeof key !== 'string' || !(key as string).isWellFormed()) throw SHAPE_REJECTED;
        if (array && (!isArrayIndex(key) || Number(key) >= length)) throw SHAPE_REJECTED;
        keys.push(key);
      }
      if (array && keys.length !== length) throw SHAPE_REJECTED;
      if (!array) {
        for (const key of keys) {
          own += keyBytes(key);
        }
      }
      if (own > MAX_VALUE_BYTES) throw BYTES_EXCEEDED;
      if (stack.length >= MAX_VALUE_DEPTH) throw DEPTH_EXCEEDED;
      let target: JsonContainer | undefined;
      if (owned !== undefined) {
        target = array ? [] : {};
        owned.set(source, target);
      }
      ancestors.add(source);
      stack.push({ source, target, keys, index: 0, bytes: own });
      return { value: target, bytes: 0, pending: true };
    };

    const opened = open(root);
    if (!opened.pending) {
      // 根是标量。
      if (opened.bytes > MAX_VALUE_BYTES) throw BYTES_EXCEEDED;
      return { ok: true, value: opened.value };
    }
    const rootValue: unknown = opened.value;
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as ValueFrame;
      if (frame.index >= frame.keys.length) {
        stack.pop();
        ancestors.delete(frame.source);
        completed.set(frame.source, frame.bytes);
        const parent = stack[stack.length - 1];
        if (parent !== undefined) {
          parent.bytes += frame.bytes + 1;
          if (parent.bytes > MAX_VALUE_BYTES) throw BYTES_EXCEEDED;
        }
        continue;
      }
      const key = frame.keys[frame.index++] as string;
      const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
      if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
        throw SHAPE_REJECTED;
      }
      const child = open(descriptor.value);
      if (!child.pending) {
        frame.bytes += child.bytes + 1;
        if (frame.bytes > MAX_VALUE_BYTES) throw BYTES_EXCEEDED;
      }
      if (frame.target !== undefined) assignOwn(frame.target, key, child.value);
    }
    return { ok: true, value: rootValue };
  } catch (cause) {
    if (cause === DEPTH_EXCEEDED) {
      return rejectBudget('valueDepth', '值的嵌套深度超过检查上限');
    }
    if (cause === BYTES_EXCEEDED) {
      return rejectBudget('expandedBytes', '值的规范文本超过展开字节预算');
    }
    return rejectShape();
  }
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
