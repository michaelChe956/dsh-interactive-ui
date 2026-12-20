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
  '--mut': '#676f83',
  '--line': '#e3e6ee',
  '--bg': '#f3f5f9',
  '--card': '#fff',
  '--blue': '#2f5ce6',
  '--blue-soft': '#eaf0ff',
  '--green': '#0b744f',
  '--green-soft': '#e6f5ee',
  '--orange': '#a05208',
  '--orange-soft': '#fdf1e3',
  '--red': '#c23a3a',
  '--red-soft': '#fbebeb',
  '--purple': '#6b46c1',
  '--purple-soft': '#f1ecfa',
  '--shadow': '0 1px 3px rgba(30,40,70,.06),0 6px 18px rgba(30,40,70,.05)',
} as const;

/** 相对亮度：sRGB 分量按 WCAG 定义线性化。 */
function luminance(hex: string): number {
  const raw = hex.replace('#', '');
  const value = raw.length === 3 ? [...raw].map((part) => part + part).join('') : raw;
  const channels = [0, 2, 4].map((offset) => {
    const part = parseInt(value.slice(offset, offset + 2), 16) / 255;
    return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  const [r, g, b] = channels as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** 对比度：亮者除以暗者再加两端的 0.05。 */
function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  const [high, low] = a > b ? [a, b] : [b, a];
  return (high + 0.05) / (low + 0.05);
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

  it('动作出口的小字与状态徽标都达到 4.5:1', () => {
    const variables = defaultTheme.variables ?? {};
    const read = (name: string): string => {
      const value = variables[name];
      if (value === undefined) {
        throw new Error(`缺少主题变量 ${name}`);
      }
      return value;
    };
    // 状态徽标：成功、部分生效与结果待核对都是 11–13px 的普通文字
    expect(contrast(read('--green'), read('--green-soft'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(read('--orange'), read('--orange-soft'))).toBeGreaterThanOrEqual(4.5);
    // 倒计时与操作号：次要文字落在卡片底色上
    expect(contrast(read('--mut'), read('--bg'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(read('--mut'), read('--card'))).toBeGreaterThanOrEqual(4.5);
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
