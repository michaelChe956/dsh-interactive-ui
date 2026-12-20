/**
 * 全屏外壳：挂在 body 上的模态对话框。
 *
 * 打开期间背景不可交互，键盘与焦点由 document 层的处理接管：焦点节点被卸载或落到对话框外时收回对话框。
 * Esc 与关闭按钮只向控制器发出 closeView()，再把焦点还给触发器；点击遮罩不关闭，与原型一致。
 */
import { useCallback, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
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

  const requestClose = useCallback((): void => {
    setDismissed(true);
    onClose();
  }, [onClose]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (dismissed || panel === null) return;

    // 触发器：打开全屏那一刻持有焦点的元素。
    const trigger = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // 背景不可交互：遮罩之外 body 的直接子节点一律 inert；原本就 inert 的关闭时原样保留。
    const muted = Array.from(document.body.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement && !node.contains(panel) && !node.hasAttribute('inert'),
    );
    for (const node of muted) node.setAttribute('inert', '');
    (focusableWithin(panel)[0] ?? panel).focus();

    const reclaimFocus = (): void => {
      if (!panel.contains(document.activeElement)) panel.focus();
    };
    // 焦点节点被卸载时浏览器不一定派发事件：观察对话框子树的变化，再核对焦点落点。
    const observer = new MutationObserver(reclaimFocus);
    observer.observe(panel, { childList: true, subtree: true });
    const onFocusIn = (event: FocusEvent): void => {
      if (!(event.target instanceof Node && panel.contains(event.target))) reclaimFocus();
    };
    // 键盘处理挂在 document 上：焦点回落到文档或被程序移走后，Tab 与 Esc 仍然到达这里。
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        requestClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusableWithin(panel);
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0] as HTMLElement;
      const last = items[items.length - 1] as HTMLElement;
      const active = document.activeElement;
      // 焦点在对话框外或容器上，或正从两端离开：绕回另一端；其余中间项不拦截，交给浏览器按默认顺序移动。
      const leaving =
        !panel.contains(active) || active === panel || (event.shiftKey ? active === first : active === last);
      if (leaving) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown);

    return () => {
      observer.disconnect();
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      for (const node of muted) node.removeAttribute('inert');
      const focused = document.activeElement;
      if (trigger instanceof HTMLElement && trigger.isConnected && (focused === document.body || panel.contains(focused))) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [dismissed, requestClose]);

  if (dismissed) return null;

  return createPortal(
    <div
      className={className}
      style={style}
      // 点在遮罩上不转移焦点：对话框保持焦点，点击本身也不关闭。
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault();
      }}
    >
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
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
