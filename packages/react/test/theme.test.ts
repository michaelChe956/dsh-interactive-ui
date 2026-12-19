/**
 * 主题端口：默认主题的取值与「颜色只经变量」的源码约束。
 *
 * 不依赖 DOM；根元素上的应用与覆盖在 surface.test.tsx 里验证。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultTheme } from '../src/index.js';
import { SRC, at, colorLiterals, sourceFiles } from './sources.js';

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

  it('源码里除 defaultTheme 定义与 theme.css 变量声明的值以外没有颜色字面量', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      for (const { line, text } of colorLiterals(readFileSync(file, 'utf8'), 'ts')) {
        offenders.push(`${at(file, line - 1)} ${text}`);
      }
    }
    for (const { line, text } of colorLiterals(readFileSync(join(SRC, 'theme.css'), 'utf8'), 'css')) {
      offenders.push(`theme.css:${line} ${text}`);
    }
    expect(offenders).toEqual([]);
  });

  it('颜色扫描只放行 defaultTheme 定义内部的字面量', () => {
    const definition = "export const defaultTheme: Theme = {\n  variables: { '--ink': '#123456' },\n};";
    expect(colorLiterals(definition, 'ts')).toEqual([]);
    // defaultTheme 之外的同名取值照常报出，行号按原文计。
    expect(colorLiterals(`${definition}\nexport const accent = '#654321';\n`, 'ts')).toEqual([
      { line: 4, text: "export const accent = '#654321';" },
    ]);
    // defaultTheme 之前的内容不被吞掉。
    expect(colorLiterals(`const before = 'rgb(1, 2, 3)';\n${definition}`, 'ts')).toEqual([
      { line: 1, text: "const before = 'rgb(1, 2, 3)';" },
    ]);
  });

  it('颜色扫描只放行 CSS 自定义属性声明的值，并保留行号', () => {
    const css = [
      '.a {',
      '  --shadow:',
      '    0 1px 3px rgba(30,40,70,.06),',
      '    0 6px 18px rgba(30,40,70,.05);',
      '  color: #abcdef;',
      '  background: var(--shadow);',
      '  --chip: #fff;',
      '}',
    ].join('\n');
    expect(colorLiterals(css, 'css')).toEqual([{ line: 5, text: 'color: #abcdef;' }]);
  });
});
