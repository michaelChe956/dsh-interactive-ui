/**
 * @iui/react 公共导出。
 *
 * 主题端口、渲染器登记与外壳都在这里统一出口；宿主只依赖这一层。
 * 导入本模块即登记全部内置渲染器，宿主不必再单独引入。
 */
import './renderers.js';
export { defaultTheme, type Theme } from './theme.js';
export {
  forgetRefusedInputs,
  hasRenderer,
  isPlainObject,
  refusedCount,
  refusedInput,
  registerRenderer,
  setRefusedInput,
  subscribeRefusedInputs,
  type AddressSlice,
  type CardScalars,
  type DeepReadonly,
  type NodeData,
  type RefusedInput,
  type RendererContext,
  type RendererDefinition,
  type RendererState,
  type SurfaceIntent,
  type TableRow,
} from './catalog.js';
export { SurfaceView, type SurfaceViewProps } from './SurfaceView.js';
