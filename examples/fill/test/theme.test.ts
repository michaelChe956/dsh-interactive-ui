import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../theme.css', import.meta.url), 'utf8');
const shellCss = readFileSync(new URL('../shell.css', import.meta.url), 'utf8');

/** 一条声明所在规则的选择器：从声明位置向前找最近的 `{`，再取它前面的选择器文本。 */
function selectorOf(declarationIndex: number): string {
  const open = css.lastIndexOf('{', declarationIndex);
  const previousClose = css.lastIndexOf('}', open);
  return css.slice(previousClose + 1, open);
}

describe('填单示例主题', () => {
  it('阶段高亮有对应样式：蓝边框与浅蓝外圈，用示例自己的主题变量', () => {
    const rule = /\.qf-stage\.hl\s*\{([^}]*)\}/.exec(shellCss);
    expect(rule).not.toBeNull();
    expect(rule![1]).toContain('border-color:var(--blue)');
    expect(rule![1]).toContain('box-shadow:0 0 0 2px var(--blue-soft)');
  });

  it('基线 all: revert 之后有覆盖可编辑字段的 -webkit-user-modify: read-write 规则', () => {
    // WebKit 用 -webkit-user-modify 实现 contenteditable；基线的 all: revert 会把可编辑字段回退成只读，
    // Chromium 不认这个属性、像素对照测不出来，所以在这里守住声明顺序与选择器范围。
    const baseline = css.indexOf('all: revert');
    expect(baseline).toBeGreaterThan(-1);
    const declaration = /-webkit-user-modify:\s*read-write/.exec(css);
    expect(declaration).not.toBeNull();
    expect(declaration!.index).toBeGreaterThan(baseline);
    expect(selectorOf(declaration!.index)).toContain('[contenteditable="true"]');
  });
});
