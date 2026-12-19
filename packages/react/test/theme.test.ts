/**
 * 主题端口：默认主题的取值与「颜色只经变量」的源码约束。
 *
 * 不依赖 DOM；根元素上的应用与覆盖在 surface.test.tsx 里验证。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultTheme } from '../src/index.js';

const SRC = join(import.meta.dirname, '..', 'src');

/** 视觉分册 §7 的 17 个颜色变量（原型 :root）。 */
const SECTION7 = {
  '--ink': '#1f2430',
  '--ink2': '#4a5265',
  '--mut': '#8a92a6',
  '--line': '#e3e6ee',
  '--bg': '#f3f5f9',
  '--card': '#fff',
  '--blue': '#2f5ce6',
  '--blue-soft': '#eaf0ff',
  '--green': '#0f8a5f',
  '--green-soft': '#e6f5ee',
  '--orange': '#c96a11',
  '--orange-soft': '#fdf1e3',
  '--red': '#c23a3a',
  '--red-soft': '#fbebeb',
  '--purple': '#6b46c1',
  '--purple-soft': '#f1ecfa',
  '--shadow': '0 1px 3px rgba(30,40,70,.06),0 6px 18px rgba(30,40,70,.05)',
} as const;

/** 颜色字面量的三种写法。 */
const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

describe('主题端口', () => {
  it('defaultTheme 提供视觉分册 §7 的 17 个颜色变量与字体栈', () => {
    expect(Object.keys(SECTION7)).toHaveLength(17);
    expect(defaultTheme.variables).toMatchObject(SECTION7);
    expect(defaultTheme.variables).toMatchObject({
      '--iui-font': '"PingFang SC","Microsoft YaHei",sans-serif',
      '--iui-font-mono': 'ui-monospace,Menlo,monospace',
      '--iui-font-size': '14px',
    });
  });

  it('源码里除 defaultTheme 与 theme.css 的变量定义外没有颜色字面量', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      // defaultTheme 是颜色字面量唯一的 TypeScript 落点。
      if (file === join(SRC, 'theme.ts')) {
        continue;
      }
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          if (COLOR_LITERAL.test(line)) {
            offenders.push(`${relative(SRC, file)}:${index + 1} ${line.trim()}`);
          }
        });
    }

    const css = readFileSync(join(SRC, 'theme.css'), 'utf8').replace(/--[A-Za-z0-9-]+\s*:[^;{}]*;/g, '');
    css.split('\n').forEach((line, index) => {
      if (COLOR_LITERAL.test(line)) {
        offenders.push(`theme.css:${index + 1} ${line.trim()}`);
      }
    });

    expect(offenders).toEqual([]);
  });
});
