/**
 * 严格 JSON 解析与 RFC 8785 规范化。
 *
 * 两个宿主与 Go 服务端必须用同一份规范化文本做摘要比对，因此这里的键序、
 * 数字与字符串转义都按 RFC 8785 固定，不依赖各语言默认行为。
 */
import { type Result } from './errors.js';

/** 严格解析失败时的逻辑码。 */
const MALFORMED_FRAME = 'MALFORMED_FRAME' as const;

class JsonSyntaxError extends Error {}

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
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const seen = new Set<string>();
    this.skipWhitespace();
    if (this.text[this.index] === '}') {
      this.index += 1;
      return toPlainObject(result);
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
      result[key] = this.parseValue();
      this.skipWhitespace();
      const char = this.text[this.index];
      if (char === ',') {
        this.index += 1;
        continue;
      }
      if (char === '}') {
        this.index += 1;
        return toPlainObject(result);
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

  private parseString(): string {
    this.index += 1;
    let result = '';
    for (;;) {
      if (this.index >= this.text.length) {
        throw new JsonSyntaxError('字符串未闭合');
      }
      const char = this.text[this.index] as string;
      if (char === '"') {
        this.index += 1;
        return result;
      }
      if (char === '\\') {
        this.index += 1;
        result += this.parseEscape();
        continue;
      }
      const code = char.charCodeAt(0);
      if (code < 0x20) {
        throw new JsonSyntaxError('字符串含未转义的控制字符');
      }
      result += char;
      this.index += 1;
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

/** 把无原型对象转成普通对象，避免与原型链字段混淆。 */
function toPlainObject(source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    result[key] = source[key];
  }
  return result;
}

/**
 * 严格解析 JSON 文本：拒绝重复键、非 JSON 语法与尾随内容。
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
        throw new Error('字符串含孤立代理项');
      }
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error('字符串含孤立代理项');
    }
  }
  return JSON.stringify(value);
}

/**
 * 按 RFC 8785 规范化 JSON 值。
 *
 * 键按 UTF-16 码元排序，负零输出为零，数字用 ECMAScript 最短表示。
 * 非法输入（NaN、无穷、非普通对象、循环引用）抛错，不做静默降级。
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
      throw new Error('数字必须是有限值');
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
      throw new Error('不支持循环引用');
    }
    ancestors.add(value);
    const items = value.map((item) => serializeCanonical(item, ancestors));
    ancestors.delete(value);
    return `[${items.join(',')}]`;
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      throw new Error('不支持循环引用');
    }
    ancestors.add(value);
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${canonicalString(key)}:${serializeCanonical(value[key], ancestors)}`);
    ancestors.delete(value);
    return `{${entries.join(',')}}`;
  }
  throw new Error('值必须是 JSON 可表示的类型');
}