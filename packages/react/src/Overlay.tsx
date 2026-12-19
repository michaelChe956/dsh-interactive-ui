/**
 * 全屏外壳：挂在 body 上的模态对话框。
 *
 * 焦点进入并留在对话框内；Esc 与关闭按钮只向控制器发出 closeView()，再把焦点还给触发器；
 * 点击遮罩不关闭，与原型一致。
 */
import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface OverlayProps {
  /** 根元素上的主题类名与变量。 */
  className: string;
  style: CSSProperties;
  /** 对话框标题；为空时标题栏不显示文字，对话框改用固定名称。 */
  title: string;
  /** 关闭请求：只调用 controller.closeView()。 */
  onClose(): void;
  children: ReactNode;
}

const FOCUSABLE = 'a[href], button, input, textarea, select, [tabindex]';

/** 对话框内可按 Tab 到达的元素，按文档顺序。 */
function focusableWithin(root: HTMLElement): HTMLElement[] {
  // 没有布局引擎的环境里任何元素都没有盒子，此时只按属性判断。
  const laidOut = document.body.getClientRects().length > 0;
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(':disabled, input[type="hidden"]') &&
      element.closest('[hidden], [inert]') === null &&
      (!laidOut || element.getClientRects().length > 0),
  );
}

export function Overlay({ className, style, title, onClose, children }: OverlayProps): ReactElement | null {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [dismissed, setDismissed] = useState(false);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (dismissed || panel === null) return;
    const trigger = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    (focusableWithin(panel)[0] ?? panel).focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      const focused = document.activeElement;
      if (trigger instanceof HTMLElement && trigger.isConnected && (focused === document.body || panel.contains(focused))) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [dismissed]);

  const requestClose = (): void => {
    setDismissed(true);
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      requestClose();
      return;
    }
    if (event.key !== 'Tab') {
      return;
    }
    const panel = panelRef.current;
    const items = panel === null ? [] : focusableWithin(panel);
    if (items.length === 0) {
      event.preventDefault();
      panel?.focus();
      return;
    }
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    const active = document.activeElement;
    // 焦点已在对话框外，或正从两端离开：绕回另一端。中间项不拦截，交给浏览器按默认顺序移动。
    const leaving = !panel?.contains(active) || (event.shiftKey ? active === first : active === last);
    if (leaving) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };

  if (dismissed) return null;

  return createPortal(
    <div className={className} style={style} onKeyDown={onKeyDown}>
      <div
        ref={panelRef}
        className="iui-surface__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title === '' ? undefined : titleId}
        aria-label={title === '' ? '全屏视图' : undefined}
        tabIndex={-1}
      >
        <div className="iui-surface__header">
          {title === '' ? (
            <span className="iui-surface__title" />
          ) : (
            <h2 id={titleId} className="iui-surface__title">
              {title}
            </h2>
          )}
          <button type="button" className="iui-surface__close" aria-label="关闭全屏" onClick={requestClose}>
            ×
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
