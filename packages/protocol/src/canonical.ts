/**
 * 严格 JSON 解析与 RFC 8785 规范化。
 *
 * 两个宿主与 Go 服务端必须用同一份规范化文本做摘要比对，因此这里的键序、
 * 数字与字符串转义都按 RFC 8785 固定，不依赖各语言默认行为。
 */
import { type Result } from './errors.js';

/** 严格解析失败时的逻辑码。 */
const MALFORMED_FRAME = 'MALFORMED_FRAME' as const;

/** 字符串里出现没有配对的 UTF-16 代理项：原文码元与 `\u` 转义解出的码元同罪。 */
const LONE_SURROGATE = '字符串含未配对的 UTF-16 代理项';

/** 代理项的两半一半是原文、一半是 `\u` 转义：这样的文本无法无损编成 UTF-8，不算配对。 */
const MIXED_SURROGATE = '字符串的代理项一半是原文、一半是 \\u 转义，无法配对';

class JsonSyntaxError extends Error {}

/**
 * 值无法按 RFC 8785 规范化时抛出的错误。
 *
 * 调用方在写入前据此拒绝（`instanceof CanonicalizationError` 或看 `name`），不要用 blanket catch
 * 把它混进通用内部错误。
 */
export class CanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalizationError';
  }
}

class StrictJsonReader {
  private index = 0;

  constructor(private readonly text: string) {}

  parseDocument(): unknown {
    this.skipWhitespace();
    const value = this.parseValue();
    this.skipWhitespace();
    if (this.index !== this.text.length) {
      throw new JsonSyntaxError('文档结尾存在多余内容');
    }
    return value;
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length) {
      const code = this.text.charCodeAt(this.index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        this.index += 1;
        continue;
      }
      break;
    }
  }

  private parseValue(): unknown {
    if (this.index >= this.text.length) {
      throw new JsonSyntaxError('内容为空');
    }
    const char = this.text[this.index] as string;
    if (char === '{') return this.parseObject();
    if (char === '[') return this.parseArray();
    if (char === '"') return this.parseString();
    if (char === 't') return this.parseLiteral('true', true);
    if (char === 'f') return this.parseLiteral('false', false);
    if (char === 'n') return this.parseLiteral('null', null);
    if (char === '-' || (char >= '0' && char <= '9')) return this.parseNumber();
    throw new JsonSyntaxError(`非法字符：${char}`);
  }

  private parseLiteral<T>(literal: string, value: T): T {
    if (this.text.startsWith(literal, this.index)) {
      this.index += literal.length;
      return value;
    }
    throw new JsonSyntaxError(`非法字面量：${literal}`);
  }

  private parseObject(): Record<string, unknown> {
    this.index += 1;
    const result: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.skipWhitespace();
    if (this.text[this.index] === '}') {
      this.index += 1;
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.text[this.index] !== '"') {
        throw new JsonSyntaxError('对象的键必须是字符串');
      }
      const key = this.parseString();
      if (seen.has(key)) {
        throw new JsonSyntaxError(`对象含重复键：${key}`);
      }
      seen.add(key);
      this.skipWhitespace();
      if (this.text[this.index] !== ':') {
        throw new JsonSyntaxError('对象缺少冒号');
      }
      this.index += 1;
      this.skipWhitespace();
      // 键一律定义为自有数据属性：`__proto__` 不能落到继承的 setter 上。
      Object.defineProperty(result, key, {
        value: this.parseValue(),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      this.skipWhitespace();
      const char = this.text[this.index];
      if (char === ',') {
        this.index += 1;
        continue;
      }
      if (char === '}') {
        this.index += 1;
        return result;
      }
      throw new JsonSyntaxError('对象缺少逗号或右花括号');
    }
  }

  private parseArray(): unknown[] {
    this.index += 1;
    const result: unknown[] = [];
    this.skipWhitespace();
    if (this.text[this.index] === ']') {
      this.index += 1;
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      result.push(this.parseValue());
      this.skipWhitespace();
      const char = this.text[this.index];
      if (char === ',') {
        this.index += 1;
        continue;
      }
      if (char === ']') {
        this.index += 1;
        return result;
      }
      throw new JsonSyntaxError('数组缺少逗号或右方括号');
    }
  }

  /**
   * 读一个字符串并校验代理项配对：高位代理项后面必须紧跟低位代理项，低位代理项前面必须有高位代理项，
   * 而且两半必须同源——要么都是原文码元，要么都是 `\u` 转义。混写的文本无法无损编成 UTF-8，整段拒绝。
   */
  private parseString(): string {
    this.index += 1;
    let result = '';
    /** 等待低位代理项配对的高位代理项；0 表示没有待配对项（0 不是代理项，可以当哨兵）。 */
    let pendingHigh = 0;
    /** 待配对的高位代理项是否来自 `\u` 转义。 */
    let pendingEscaped = false;
    for (;;) {
      if (this.index >= this.text.length) {
        throw new JsonSyntaxError('字符串未闭合');
      }
      const char = this.text[this.index] as string;
      if (char === '"') {
        if (pendingHigh !== 0) throw new JsonSyntaxError(LONE_SURROGATE);
        this.index += 1;
        return result;
      }
      let piece: string;
      let escaped = false;
      if (char === '\\') {
        this.index += 1;
        piece = this.parseEscape();
        escaped = true;
      } else {
        if (char.charCodeAt(0) < 0x20) {
          throw new JsonSyntaxError('字符串含未转义的控制字符');
        }
        piece = char;
        this.index += 1;
      }
      // 每个片段恰好是一个码元
      const unit = piece.charCodeAt(0);
      if (pendingHigh !== 0) {
        if (unit < 0xdc00 || unit > 0xdfff) throw new JsonSyntaxError(LONE_SURROGATE);
        if (escaped !== pendingEscaped) throw new JsonSyntaxError(MIXED_SURROGATE);
        piece = String.fromCharCode(pendingHigh, unit);
        pendingHigh = 0;
      } else if (unit >= 0xd800 && unit <= 0xdbff) {
        pendingHigh = unit;
        pendingEscaped = escaped;
        continue;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) {
        throw new JsonSyntaxError(LONE_SURROGATE);
      }
      result += piece;
    }
  }

  private parseEscape(): string {
    const char = this.text[this.index];
    if (char === undefined) {
      throw new JsonSyntaxError('转义符不完整');
    }
    this.index += 1;
    switch (char) {
      case '"':
        return '"';
      case '\\':
        return '\\';
      case '/':
        return '/';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'u': {
        const hex = this.text.slice(this.index, this.index + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new JsonSyntaxError('Unicode 转义不合法');
        }
        this.index += 4;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      default:
        throw new JsonSyntaxError(`非法转义符：\\${char}`);
    }
  }

  private parseNumber(): number {
    const start = this.index;
    if (this.text[this.index] === '-') {
      this.index += 1;
    }
    const integerStart = this.index;
    while (this.index < this.text.length) {
      const code = this.text.charCodeAt(this.index);
      if (code >= 0x30 && code <= 0x39) {
        this.index += 1;
        continue;
      }
      break;
    }
    if (this.index === integerStart) {
      throw new JsonSyntaxError('数字缺少整数部分');
    }
    const integer = this.text.slice(integerStart, this.index);
    if (integer.length > 1 && integer.startsWith('0')) {
      throw new JsonSyntaxError('数字不允许前导零');
    }
    if (this.text[this.index] === '.') {
      this.index += 1;
      const fractionStart = this.index;
      while (this.index < this.text.length) {
        const code = this.text.charCodeAt(this.index);
        if (code >= 0x30 && code <= 0x39) {
          this.index += 1;
          continue;
        }
        break;
      }
      if (this.index === fractionStart) {
        throw new JsonSyntaxError('数字缺少小数部分');
      }
    }
    const exponent = this.text[this.index];
    if (exponent === 'e' || exponent === 'E') {
      this.index += 1;
      const sign = this.text[this.index];
      if (sign === '+' || sign === '-') {
        this.index += 1;
      }
      const exponentStart = this.index;
      while (this.index < this.text.length) {
        const code = this.text.charCodeAt(this.index);
        if (code >= 0x30 && code <= 0x39) {
          this.index += 1;
          continue;
        }
        break;
      }
      if (this.index === exponentStart) {
        throw new JsonSyntaxError('数字缺少指数部分');
      }
    }
    const literal = this.text.slice(start, this.index);
    const value = Number(literal);
    if (!Number.isFinite(value)) {
      throw new JsonSyntaxError('数字超出有限范围');
    }
    return value;
  }
}

/**
 * 严格解析 JSON 文本：拒绝重复键、非 JSON 语法、尾随内容，以及未配对或原文与转义混写的代理项。
 *
 * 解析成功的值里的字符串一定不含孤立代理项，交给 `canonicalize` 不会再因字符串失败。
 */
export function parseStrictJSON(text: string): Result<unknown> {
  try {
    return { ok: true, value: new StrictJsonReader(text).parseDocument() };
  } catch (error) {
    const message = error instanceof Error ? error.message : '非法 JSON';
    return {
      ok: false,
      error: { code: MALFORMED_FRAME, message: `JSON 解析失败：${message}` },
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 字符串按规范转义；孤立代理项不是合法输入。 */
function canonicalString(value: string): string {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new CanonicalizationError('字符串含孤立代理项');
      }
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new CanonicalizationError('字符串含孤立代理项');
    }
  }
  return JSON.stringify(value);
}

/**
 * 按 RFC 8785 规范化 JSON 值。
 *
 * 键按 UTF-16 码元排序，负零输出为零，数字用 ECMAScript 最短表示。
 * 非法输入（NaN、无穷、非普通对象、循环引用、孤立代理项）抛 `CanonicalizationError`，不做静默降级。
 */
export function canonicalize(value: unknown): string {
  return serializeCanonical(value, new Set<object>());
}

function serializeCanonical(value: unknown, ancestors: Set<object>): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CanonicalizationError('数字必须是有限值');
    }
    if (value === 0) {
      return '0';
    }
    return String(value);
  }
  if (typeof value === 'string') {
    return canonicalString(value);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new CanonicalizationError('不支持循环引用');
    }
    ancestors.add(value);
    const items = value.map((item) => serializeCanonical(item, ancestors));
    ancestors.delete(value);
    return `[${items.join(',')}]`;
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      throw new CanonicalizationError('不支持循环引用');
    }
    ancestors.add(value);
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${canonicalString(key)}:${serializeCanonical(value[key], ancestors)}`);
    ancestors.delete(value);
    return `{${entries.join(',')}}`;
  }
  throw new CanonicalizationError('值必须是 JSON 可表示的类型');
}