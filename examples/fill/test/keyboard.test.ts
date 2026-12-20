// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEscapeToClose } from '../keyboard.js';

function Probe({ open, onClose }: { readonly open: boolean; readonly onClose: () => void }): null {
  useEscapeToClose(open, onClose);
  return null;
}

// 示例目录没有带 jsx 选项的 tsconfig，单测里用 createElement 代替 JSX。
const probe = (open: boolean, onClose: () => void) => createElement(Probe, { open, onClose });

/** 在 document 上按一个键：原型与示例都监听全局 keydown。 */
const press = (key: string): void => {
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key })); });
};

describe('全流程弹窗的 Esc', () => {
  afterEach(cleanup);

  it('弹窗打开时按 Esc 关闭，其他按键不关；弹窗关闭后 Esc 不再起作用', () => {
    const onClose = vi.fn();
    const view = render(probe(false, onClose));
    press('Escape');
    expect(onClose).not.toHaveBeenCalled();

    view.rerender(probe(true, onClose));
    press('Enter');
    expect(onClose).not.toHaveBeenCalled();
    press('Escape');
    press('Escape');
    expect(onClose).toHaveBeenCalledTimes(2);

    view.rerender(probe(false, onClose));
    press('Escape');
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
