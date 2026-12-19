/** 源码约束用例共用的定位工具。 */
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

export const SRC = join(import.meta.dirname, '..', 'src');

/** src 下的全部 TypeScript 源文件。 */
export function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

/** 相对 src 的路径加行号。 */
export function at(file: string, line: number): string {
  return `${relative(SRC, file)}:${line + 1}`;
}

export interface ColorLiteral {
  /** 行号从 1 起，按传入的原文计。 */
  line: number;
  text: string;
}

const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;

/** 把豁免的片段换成等长的空位，只保留换行：行号与后续内容的行号都不变。 */
const blank = (matched: string): string => matched.replace(/[^\n]/g, ' ');

/**
 * 找出一段源码里的颜色字面量及其行号。
 * 颜色只允许出现在两处：defaultTheme 定义本身（TypeScript，到行首的 `};` 为止）与自定义属性声明的值
 * （CSS，只遮值、不遮属性名，值可以跨行）。同一个文件里的其他位置照常报出。
 */
export function colorLiterals(text: string, kind: 'ts' | 'css'): ColorLiteral[] {
  const masked =
    kind === 'ts'
      ? text.replace(/export const defaultTheme\b[\s\S]*?\n\s*\};/, blank)
      : text.replace(/(?<=--[A-Za-z0-9-]+\s*:\s*)[^;{}]*/g, blank);
  return masked.split('\n').flatMap((line, index) =>
    COLOR_LITERAL.test(line) ? [{ line: index + 1, text: line.trim() }] : [],
  );
}
