/**
 * 全流程弹窗的 Esc：原型在 document 上常驻一个 keydown 监听，按 Esc 关闭弹窗（并关填单查看器）。
 * 这里只在 open 期间绑定；全屏核对的 Esc 由卡片控制器自己处理。
 */
import { useEffect } from 'react';

export function useEscapeToClose(open: boolean, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, close]);
}
