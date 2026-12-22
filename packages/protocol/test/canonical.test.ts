/**
 * P1a 严格 JSON 解析与 RFC 8785 规范化的行为用例。
 *
 * 直接从源码导入，不经过 dist：原文与转义的孤立代理项、任意层重复键在解析阶段拒绝；
 * 规范化失败抛出可识别的 CanonicalizationError；基础向量与动作摘要向量逐条通过，
 * 并固定缺省 / 显式 null / 显式 [] 三态的跨语言基准。期望值全部来自 conformance/vectors，
 * 不由被测实现生成；SHA-256 另用 Node 自带 crypto 独立复算。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CanonicalizationError, canonicalize, parseStrictJSON } from '../src/canonical.js';
import { sha256Hex } from '../src/sha256.js';
import * as protocol from '../src/index.js';
import type { IUIErrorCode } from '../src/errors.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

const vectorsDir = resolve(repoRoot, 'conformance/vectors');

const HIGH_SURROGATE = 0xd83d;
const LOW_SURROGATE = 0xde00;
/** 由 UTF-16 码元构造字符串：原文孤立代理项无法写进 JSON 夹具，只能这样得到。 */
function codeUnits(...units: number[]): string {
  return String.fromCharCode(...units);
}
const LONE_HIGH = codeUnits(HIGH_SURROGATE);
const LONE_LOW = codeUnits(LOW_SURROGATE);
const PAIR = codeUnits(HIGH_SURROGATE, LOW_SURROGATE);

interface BaseCase {
  name: string;
  input: string;
  canonical?: string;
  rejects?: boolean;
}

interface ActionCase {
  name: string;
  reason?: string;
  input?: string;
  inputBase64?: string;
  inputCodeUnits?: number[];
  canonical?: string;
  sha256?: string;
  digest?: string;
  rejects?: { native: IUIErrorCode[]; studio: string[] };
}

function baseVector(): BaseCase[] {
  const vector = JSON.parse(readFileSync(resolve(vectorsDir, 'canonical-json.json'), 'utf8')) as { cases: BaseCase[] };
  expect(vector.cases.length).toBeGreaterThan(0);
  return vector.cases;
}

function actionVector(): ActionCase[] {
  const vector = JSON.parse(readFileSync(resolve(vectorsDir, 'agent-action-digest.json'), 'utf8')) as { cases: ActionCase[] };
  expect(vector.cases.length).toBeGreaterThan(0);
  return vector.cases;
}

function isTextCase(testCase: ActionCase): testCase is ActionCase & { input: string } {
  return typeof testCase.input === 'string';
}

type AcceptedCase = ActionCase & { input: string; canonical: string; sha256: string; digest: string };

function isAccepted(testCase: ActionCase): testCase is AcceptedCase {
  return isTextCase(testCase) && typeof testCase.canonical === 'string' && typeof testCase.sha256 === 'string' && typeof testCase.digest === 'string';
}

/** 解析阶段就拒绝的文本用例：有原始文本与拒绝码，没有规范文本；显式 null 另有基准，不在此列。 */
function isParseRejected(testCase: ActionCase): testCase is ActionCase & { input: string; rejects: NonNullable<ActionCase['rejects']> } {
  return isTextCase(testCase) && testCase.rejects !== undefined && testCase.reason !== 'explicit_null';
}

function vectorCase(prefix: string): ActionCase {
  const matches = actionVector().filter((testCase) => testCase.name.startsWith(prefix));
  expect(matches, prefix).toHaveLength(1);
  return matches[0] as ActionCase;
}

/** 断言严格解析以 MALFORMED_FRAME 拒绝，不产出任何值。 */
function expectMalformed(text: string, label?: string): void {
  const result = parseStrictJSON(text);
  expect(result.ok, label).toBe(false);
  if (result.ok) return;
  expect(result.error.code, label).toBe('MALFORMED_FRAME');
}

/** 取出调用实际抛出的值；没抛时返回 undefined，让断言以「未抛出」失败而不是以类型错误失败。 */
function thrownBy(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('严格解析拒绝孤立代理项', () => {
  it('原文里的高位孤立代理项被拒绝 MALFORMED_FRAME', () => {
    const texts = [
      `{"a":"${LONE_HIGH}"}`,
      `{"a":"前${LONE_HIGH}后"}`,
      `{"a":["${LONE_HIGH}"]}`,
      `{"a":{"b":"${LONE_HIGH}"}}`,
      `{"${LONE_HIGH}":1}`,
      `["${LONE_HIGH}","${LONE_LOW}"]`,
      `"${LONE_HIGH}"`,
    ];
    for (const text of texts) expectMalformed(text);
  });

  it('原文里的低位孤立代理项被拒绝 MALFORMED_FRAME', () => {
    const texts = [
      `{"a":"${LONE_LOW}"}`,
      `{"a":"${LONE_LOW}${LONE_HIGH}"}`,
      `{"a":"${PAIR}${LONE_LOW}"}`,
      `{"${LONE_LOW}":1}`,
      `{"a":{"b":["${LONE_LOW}"]}}`,
    ];
    for (const text of texts) expectMalformed(text);
  });

  it('转义的高位孤立代理项被拒绝 MALFORMED_FRAME', () => {
    const texts = [
      '{"a":"\\ud83d"}',
      '{"a":"\\ud83dA"}',
      '{"a":"前\\ud83d后"}',
      '{"\\ud83d":1}',
      '{"a":"\\ud83d\\ud83d"}',
      '{"a":"\\ud83d"}',
      '{"a":"\\uD83D"}',
    ];
    for (const text of texts) expectMalformed(text);
  });

  it('转义的低位孤立代理项被拒绝 MALFORMED_FRAME', () => {
    const texts = [
      '{"a":"\\ude00"}',
      '{"a":"\\ude00\\ud83d"}',
      '{"a":"\\ud83d\\ude00\\ude00"}',
      '{"k\\ude00":1}',
      '{"a":["\\ud83d","\\ude00"]}',
      '{"a":"\\uDC00"}',
    ];
    for (const text of texts) expectMalformed(text);
  });

  it('字符串在高位代理项之后直接结束算未配对，而不是未闭合', () => {
    const result = parseStrictJSON('{"a":"\\ud83d"}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MALFORMED_FRAME');
    expect(result.error.message).toContain('代理项');
  });

  it('有效的代理对原样保留：原文对原文、转义对转义，解出同一个码点', () => {
    const texts = [`"${PAIR}"`, '"\\ud83d\\ude00"', '"\\uD83D\\uDE00"', `{"${PAIR}":"${PAIR}${PAIR}"}`];
    for (const text of texts) {
      const parsed = parseStrictJSON(text);
      expect(parsed.ok, text).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.value, text).toEqual(JSON.parse(text) as unknown);
    }
    const parsed = parseStrictJSON('"\\ud83d\\ude00"');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(canonicalize(parsed.value)).toBe(`"${PAIR}"`);
  });

  it('原文与转义混写的代理项不能配对，被拒绝 MALFORMED_FRAME', () => {
    // 这样的文本无法无损编成 UTF-8：字节通道上到不了，但进程内调用方构造得出来
    const texts = [
      `"${LONE_HIGH}\\ude00"`,
      `"\\ud83d${LONE_LOW}"`,
      `{"${LONE_HIGH}\\ude00":1}`,
      `["\\ud83d${LONE_LOW}"]`,
      `{"a":"${PAIR}\\ud83d${LONE_LOW}"}`,
      `{"a":"${LONE_HIGH}\\ude00${PAIR}"}`,
    ];
    for (const text of texts) expectMalformed(text);
  });

  it('非代理项的特殊码点照常接受，不被误判', () => {
    for (const text of ['"\\ufffd"', '"\\ufffe"', '"\\uffff"', '"\\ufdd0"', '"\\u2028"', '"\\u0080"']) {
      const parsed = parseStrictJSON(text);
      expect(parsed.ok, text).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.value, text).toBe(JSON.parse(text) as unknown);
    }
  });
});

describe('严格解析拒绝重复键与结构错误', () => {
  it('任意层级的重复键被拒绝 MALFORMED_FRAME', () => {
    const texts = [
      '{"a":{"b":1,"b":2}}',
      '{"a":[{"c":1,"c":2}]}',
      '{"a":1,"\\u0061":2}',
      '{"a":{"a":{"a":1,"a":2}}}',
      '{"":1,"":2}',
      '{"a":1,"b":0,"a":3}',
    ];
    for (const text of texts) expectMalformed(text);
  });

  it('尾随内容、未闭合与非 JSON 字面量被拒绝 MALFORMED_FRAME', () => {
    const texts = ['{"a":1} {}', '{"a":1', '[1,]', '{"a":NaN}', '{"a":1e400}', ''];
    for (const text of texts) expectMalformed(text);
  });
});

describe('规范化失败抛出 CanonicalizationError', () => {
  it('CanonicalizationError 从协议入口具名导出，并且是 Error 的子类', () => {
    expect(protocol.CanonicalizationError).toBe(CanonicalizationError);
    expect(new CanonicalizationError('示例')).toBeInstanceOf(Error);
    expect(new CanonicalizationError('示例').name).toBe('CanonicalizationError');
  });

  const self: Record<string, unknown> = {};
  self.self = self;
  const left: Record<string, unknown> = {};
  const right: Record<string, unknown> = { left };
  left.right = right;
  const unrepresentable: Array<[string, unknown]> = [
    ['值里的孤立高位代理项', { note: LONE_HIGH }],
    ['值里的孤立低位代理项', [LONE_LOW]],
    ['键名里的孤立代理项', { [LONE_HIGH]: 1 }],
    ['NaN', { amount: Number.NaN }],
    ['无穷', { amount: [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] }],
    ['顶层的 undefined', undefined],
    ['对象里的 undefined', { a: undefined }],
    ['数组里的 undefined', [1, undefined]],
    ['函数', { a: (): number => 1 }],
    ['Symbol', { a: Symbol('s') }],
    ['bigint', { a: 1n }],
    ['Date', new Date(0)],
    ['Map', new Map()],
    ['类实例', new (class {})()],
    ['自引用', self],
    ['互引用', { left, right }],
  ];

  it.each(unrepresentable.map(([name, value]) => [name, value] as const))('%s 规范化失败时抛出的是该类型', (_name, value) => {
    const thrown = thrownBy(() => canonicalize(value));
    expect(thrown).toBeInstanceOf(CanonicalizationError);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe('CanonicalizationError');
    expect(typeof (thrown as Error).message).toBe('string');
  });

  it('解析成功的字符串一定能规范化：解析器不再放过孤立代理项', () => {
    for (const text of ['{"a":"\\ud83d"}', '{"a":"\\ude00"}', `{"a":"${LONE_HIGH}"}`]) {
      const parsed = parseStrictJSON(text);
      expect(parsed.ok, text).toBe(false);
    }
  });
});

describe('跨语言一致性向量', () => {
  it('基础向量 canonical-json.json 全部通过', () => {
    for (const testCase of baseVector()) {
      const parsed = parseStrictJSON(testCase.input);
      if (testCase.rejects) {
        expect(parsed.ok, testCase.name).toBe(false);
        continue;
      }
      expect(parsed.ok, testCase.name).toBe(true);
      if (!parsed.ok) continue;
      expect(canonicalize(parsed.value), testCase.name).toBe(testCase.canonical);
    }
  });

  it('动作摘要向量每条恰有带版本摘要或拒绝码，名称唯一', () => {
    const names = new Set<string>();
    for (const testCase of actionVector()) {
      expect(names.has(testCase.name), testCase.name).toBe(false);
      names.add(testCase.name);
      expect(testCase.digest !== undefined, testCase.name).toBe(testCase.rejects === undefined);
      if (testCase.digest === undefined) continue;
      expect(testCase.digest, testCase.name).toMatch(/^jcs-v1:[A-Za-z0-9_-]{43}$/);
      expect(testCase.digest, testCase.name).toHaveLength(50);
      expect(typeof testCase.canonical, testCase.name).toBe('string');
      expect(typeof testCase.sha256, testCase.name).toBe('string');
    }
  });

  it('接受的动作用例：解析、规范文本、SHA-256 与带版本摘要逐项一致', () => {
    const accepted = actionVector().filter(isAccepted);
    expect(accepted.length).toBeGreaterThan(0);
    for (const testCase of accepted) {
      const parsed = parseStrictJSON(testCase.input);
      expect(parsed.ok, testCase.name).toBe(true);
      if (!parsed.ok) continue;
      const canonical = canonicalize(parsed.value);
      expect(canonical, testCase.name).toBe(testCase.canonical);
      expect(sha256Hex(canonical), testCase.name).toBe(testCase.sha256);
      // 不经过被测的 sha256Hex 再算一次：存储值是同一 32 字节摘要的无填充 Base64URL
      const raw = createHash('sha256').update(canonical, 'utf8').digest();
      expect(raw.toString('hex'), testCase.name).toBe(testCase.sha256);
      expect(`jcs-v1:${raw.toString('base64url')}`, testCase.name).toBe(testCase.digest);
    }
  });

  it('解析阶段拒绝的动作用例返回 MALFORMED_FRAME，向量不给规范文本', () => {
    const rejected = actionVector().filter(isParseRejected);
    expect(rejected.length).toBeGreaterThan(0);
    for (const testCase of rejected) {
      expectMalformed(testCase.input, testCase.name);
      expect(testCase.canonical, testCase.name).toBeUndefined();
      expect(testCase.sha256, testCase.name).toBeUndefined();
      expect(testCase.rejects.native, testCase.name).toContain('MALFORMED_FRAME');
      expect(testCase.rejects.studio, testCase.name).toContain('invalid_request');
    }
  });

  it('标为非法 UTF-8 的向量字节确实编不成合法 UTF-8：字节入口就能拒绝', () => {
    const byteCases = actionVector().filter((testCase) => testCase.inputBase64 !== undefined);
    expect(byteCases.length).toBeGreaterThan(0);
    for (const testCase of byteCases) {
      const bytes = Buffer.from(testCase.inputBase64 ?? '', 'base64');
      expect(bytes.length, testCase.name).toBeGreaterThan(0);
      expect(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes), testCase.name).toThrow(TypeError);
      expect(testCase.digest, testCase.name).toBeUndefined();
      expect(testCase.rejects?.native, testCase.name).toContain('MALFORMED_FRAME');
    }
  });

  it('TS 原文孤立代理项由 UTF-16 码元构造并被拒绝 MALFORMED_FRAME', () => {
    const unitCases = actionVector().filter((testCase) => testCase.inputCodeUnits !== undefined);
    expect(unitCases.length).toBeGreaterThan(0);
    for (const testCase of unitCases) {
      const text = codeUnits(...(testCase.inputCodeUnits ?? []));
      // 这样的字符串无法无损编成 UTF-8：它到不了字节通道，只会出现在进程内的 JS 调用里
      expect(Buffer.from(text, 'utf8').toString('utf8'), testCase.name).not.toBe(text);
      expectMalformed(text, testCase.name);
    }
  });

  it('缺省、显式 null 与显式 [] 三态的规范文本与摘要互不相同', () => {
    const absent = vectorCase('缺省：');
    const empty = vectorCase('显式空数组：');
    const nul = vectorCase('显式 null：acknowledgedWarningIds');
    expect(absent.canonical).not.toContain('acknowledgedWarningIds');
    expect(empty.canonical).toContain('"acknowledgedWarningIds":[]');
    expect(nul.canonical).toContain('"acknowledgedWarningIds":null');
    expect(new Set([absent.sha256, empty.sha256, nul.sha256]).size).toBe(3);
    // null 与 [] 都能被通用解析器读出，规范化后字节不同；拒绝 null 是宿主在类型化调用之前的职责
    for (const testCase of [nul, vectorCase('显式 null：confirmationRef'), vectorCase('显式 null：input')]) {
      expect(testCase.digest, testCase.name).toBeUndefined();
      expect(testCase.rejects?.native, testCase.name).toEqual(expect.arrayContaining(['INVALID_FIELD']));
      expect(testCase.rejects?.studio, testCase.name).toEqual(expect.arrayContaining(['invalid_field']));
      const parsed = parseStrictJSON(testCase.input ?? '');
      expect(parsed.ok, testCase.name).toBe(true);
      if (!parsed.ok) continue;
      expect(canonicalize(parsed.value), testCase.name).toBe(testCase.canonical);
      expect(sha256Hex(canonicalize(parsed.value)), testCase.name).toBe(testCase.sha256);
    }
  });

  it('警告数组保持请求顺序：换序与重复各得到不同摘要', () => {
    const ordered = actionVector().filter(isAccepted).filter((testCase) => testCase.name.startsWith('警告顺序：'));
    expect(ordered).toHaveLength(3);
    expect(new Set(ordered.map((testCase) => testCase.digest)).size).toBe(3);
    expect(ordered.map((testCase) => /"acknowledgedWarningIds":(\[[^\]]*\])/.exec(testCase.canonical)?.[1])).toEqual([
      '["warn_0123456789ab","warn_abcdef012345"]',
      '["warn_abcdef012345","warn_0123456789ab"]',
      '["warn_0123456789ab","warn_0123456789ab"]',
    ]);
  });

  it('8、8.0 与 8e0 的规范文本与摘要相同', () => {
    const spellings = actionVector()
      .filter(isAccepted)
      .filter((testCase) => testCase.name.startsWith('真实受理形状') || testCase.name.startsWith('数值写法'));
    expect(spellings.map((testCase) => testCase.input.match(/"baseRevision":(8[.0-9eE]*)/)?.[1])).toEqual(['8', '8.0', '8e0']);
    expect(new Set(spellings.map((testCase) => testCase.canonical)).size).toBe(1);
    expect(spellings[0]?.canonical).toContain('"baseRevision":8');
    expect(new Set(spellings.map((testCase) => testCase.digest)).size).toBe(1);
  });
});
