/**
 * 内置渲染器：模块加载时为组件目录的全部类型各登记一个渲染器。
 *
 * 公共入口（index.ts）导入本模块，宿主只要引入 @iui/react 就拿到全部内置组件。同一 type 只允许一个
 * 渲染器，所以宿主不能用 registerRenderer 覆盖内置实现；要换外观改主题。
 */
import { COMPONENT_TYPES } from '@iui/protocol';
import { registerRenderer, type RendererDefinition } from './catalog.js';
import { FORM } from './renderers/form.js';
import { INFO } from './renderers/info.js';
import { INPUTS } from './renderers/inputs.js';
import { LAYOUT } from './renderers/layout.js';
import { REVIEW } from './renderers/misc.js';

const BUILTIN: readonly RendererDefinition[] = [...LAYOUT, ...INFO, ...INPUTS, FORM, ...REVIEW];

for (const type of COMPONENT_TYPES) {
  const definition = BUILTIN.find((candidate) => candidate.type === type);
  if (definition === undefined) {
    // 目录里新增了类型却没有内置实现：在加载期就暴露，而不是让图鉴某一节悄悄落成安全文本。
    throw new Error(`组件目录里的 ${type} 没有内置渲染器`);
  }
  registerRenderer(definition);
}
