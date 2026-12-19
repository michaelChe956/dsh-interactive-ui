/**
 * @iui/react 公共导出。
 *
 * 主题端口、渲染器登记与外壳都在这里统一出口；宿主只依赖这一层。
 */
export { defaultTheme, type Theme } from './theme.js';
export {
  hasRenderer,
  registerRenderer,
  type RendererContext,
  type RendererDefinition,
  type RendererState,
  type SurfaceIntent,
} from './catalog.js';
export { SurfaceView, type SurfaceViewProps } from './SurfaceView.js';
