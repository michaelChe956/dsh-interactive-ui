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
