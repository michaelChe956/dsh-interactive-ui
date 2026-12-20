import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** 原型原件由该环境变量外部挂载。 */
export const REFERENCE_ENV_VAR = 'IUI_REFERENCE_HTML';
/** 已核验的原件 SHA-256。 */
export const REFERENCE_SHA256 = 'c8cc1afbabdecedd49b416e37c94b49646c1cf6e25dc28cc4df97197a1bcc0d1';

/** 分册 §1：实测默认 DPR 为 1.25，必须显式钉死为 1。 */
export const DEVICE_SCALE_FACTOR = 1;

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

/** 打开对照页所需的全部环境输入。 */
export interface ReferenceEnvironment {
  /** IUI_REFERENCE_HTML 的取值；未设置时为空串，表示基准缺失。 */
  readonly path: string;
  /** 对照视口。 */
  readonly viewport: Viewport;
}

export type ReferenceMissingReason = 'unset' | 'not-found' | 'unreadable' | 'digest-mismatch';

/** 基准检查结果；missing 为 true 时 reason 给出原因，文件不可读时摘要与字节数为 null。 */
export type ReferenceReport =
  | { readonly path: string; readonly missing: false; readonly reason: null; readonly sha256: string; readonly bytes: number }
  | { readonly path: string; readonly missing: true; readonly reason: ReferenceMissingReason; readonly sha256: string | null; readonly bytes: number | null };

export function readReferenceEnv(viewport: Viewport, source: NodeJS.ProcessEnv = process.env): ReferenceEnvironment {
  return { path: source[REFERENCE_ENV_VAR] ?? '', viewport };
}

export function inspectReference(env: ReferenceEnvironment): ReferenceReport {
  if (!env.path) return { path: '', missing: true, reason: 'unset', sha256: null, bytes: null };
  const path = resolve(env.path);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not-found' : 'unreadable';
    return { path, missing: true, reason, sha256: null, bytes: null };
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== REFERENCE_SHA256) return { path, missing: true, reason: 'digest-mismatch', sha256, bytes: bytes.length };
  return { path, missing: false, reason: null, sha256, bytes: bytes.length };
}

/** 基准缺失的原因；一致性用例据此失败，不得跳过。 */
export function describeMissingReference(report: Extract<ReferenceReport, { readonly missing: true }>): string {
  switch (report.reason) {
    case 'unset':
      return `未设置 ${REFERENCE_ENV_VAR}，原型基准缺失`;
    case 'not-found':
      return `${REFERENCE_ENV_VAR} 指向的文件不存在：${report.path}`;
    case 'unreadable':
      return `${REFERENCE_ENV_VAR} 指向的不是可读文件：${report.path}`;
    case 'digest-mismatch':
      return `原件摘要不符：期望 ${REFERENCE_SHA256}，实际 ${report.sha256}（${report.path}）`;
  }
}

/** 分册 §1：两侧必须声明的字体栈。 */
export const SANS_STACK = '"PingFang SC","Microsoft YaHei",sans-serif';
export const MONO_STACK = 'ui-monospace,Menlo,monospace';

export interface FontProbe {
  readonly stack: 'sans' | 'mono';
  readonly size: number;
  readonly text: string;
}

/** 与单号同形状的合成编号：3 个大写字母加 13 位数字，数字全部取 0，字形宽度与真实数字一致。 */
export const ORDER_SHAPED_PROBE = 'GGX2026000000000';

/** 同一探针字符串在两侧各自声明的字体栈下的 measureText 宽度。 */
export const FONT_PROBES: readonly FontProbe[] = [
  { stack: 'sans', size: 13, text: '智能填单字段核对' },
  // 只测中文探不出西文字体被替换：单据文本里有数字与字母。
  // 探针串是与单号同形状的合成编号（3 个字母 + 13 位数字），不含原件里的真实单号。
  { stack: 'sans', size: 13, text: ORDER_SHAPED_PROBE },
  { stack: 'mono', size: 11.5, text: ORDER_SHAPED_PROBE },
];

/** 两侧冻结到的同一时刻：2026-12-18 20:14（东八区）。 */
export const FROZEN_TIME = Date.UTC(2026, 11, 18, 12, 14);
/** 原型回执「提交时间」的取值方式：new Date().toLocaleString('zh-CN', …)（源码 submitCardHTML）。 */
export const RECEIPT_TIME_FORMAT = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' } as const;

/** 去掉引号与多余空白，得到可比较的字体栈，例如 "PingFang SC", "Microsoft YaHei", sans-serif → PingFang SC,Microsoft YaHei,sans-serif。 */
export function normalizeFontFamily(family: string): string {
  return family.split(',').map((name) => name.trim().replace(/^["']|["']$/g, '')).join(',');
}

/** 两侧计算出的 font-family 必须与之一致。 */
export const REQUIRED_FONTS: Readonly<Record<FontProbe['stack'], string>> = {
  sans: normalizeFontFamily(SANS_STACK),
  mono: normalizeFontFamily(MONO_STACK),
};
