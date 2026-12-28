/**
 * 浏览器半侧入口：登记会话正文节点、卡片视图与三个工具的精简视图。
 *
 * 模块由 DSH 的加载器物化：加载 bundle 只注册工厂，宿主前端就绪后才执行 apply。
 * 这里只做登记；卡片数据、授权与业务动作全部走当前会话的宿主接口。
 */
import type { Context } from '@deepseek-ai/cordis';
import themeCss from '@iui/react/theme.css';
import type { UiConversation } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-slots';
import { NODE_KIND, createHostPortFactory, surfaceDefinition } from './model.js';
import { SurfaceToolRow, createSurfaceNodeView } from './node.js';
import { SURFACE_TOOLS } from '../tools.js';

export const name = 'interactive-ui-client';
export const inject = ['uiConversation', 'slots'];

/** 把外壳样式注入文档一次；主题变量取宿主页面上的定义，没有时用外壳自带的默认值。 */
export function injectTheme(css: string): () => void {
  const existing = document.querySelector('style[data-iui-theme]');
  if (existing !== null) return () => undefined;
  const style = document.createElement('style');
  style.setAttribute('data-iui-theme', '');
  style.textContent = css;
  document.head.append(style);
  return () => style.remove();
}

export function apply(ctx: Context): void {
  const uiConversation = ctx.uiConversation as UiConversation | undefined;
  const slots = ctx.slots as SlotRegistry | undefined;
  if (uiConversation === undefined || slots === undefined) {
    throw new Error('interactive-ui：缺少会话界面或插槽服务');
  }
  ctx.effect(() => injectTheme(themeCss), '注入交互卡片样式');
  ctx.effect(() => uiConversation.events.register(surfaceDefinition), '登记会话正文节点');
  ctx.effect(
    () => {
      // 一个插件实例一个端口工厂：同会话的卡片共用一条事件流，实例卸载时全部关掉。
      // 工厂不在模块作用域，不同实例即使会话与地址相同也不共流。
      const ports = createHostPortFactory();
      const unregister = slots.register({ name: 'conversation.chat.node', key: NODE_KIND }, createSurfaceNodeView(ports));
      return () => {
        unregister();
        ports.dispose();
      };
    },
    '登记卡片视图',
  );
  for (const tool of SURFACE_TOOLS) {
    ctx.effect(
      () =>
        typeof slots.inject === 'function'
          ? slots.inject('tool.call.toolview', () => slots.register({ name: 'tool.call.toolview', key: tool }, SurfaceToolRow))
          : slots.register({ name: 'tool.call.toolview', key: tool }, SurfaceToolRow),
      `登记 ${tool} 视图`,
    );
  }
}
