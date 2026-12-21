/**
 * 工具描述是模型看到的全部使用说明：要写清何时用、怎么用，并且不夹带任何敏感值。
 */
import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { toolDefinitions, type CommandReceipt, type CommandSink } from '../src/tools.js';

const RECEIPT: CommandReceipt = { surfaceId: 'sf_1', revision: 1, anchorCallId: 'call_1' };
const SINK: CommandSink = { accept: async () => RECEIPT };

function definitions(): Record<string, ToolDefinition> {
  return Object.fromEntries(toolDefinitions(SINK).map((definition) => [definition.name, definition]));
}

const SENSITIVE = /\/home\/|\/Users\/|\/tmp\/|https?:\/\/|\bsk-[A-Za-z0-9]|api[_-]?key|bearer|password|secret/i;

describe('工具描述', () => {
  it('ui_present 写明何时使用：用户需要选择、确认、填写或核对时调用，并且不要用文字罗列选项、不要自己写界面代码', () => {
    const description = definitions().ui_present?.description ?? '';
    for (const cue of ['选择', '确认', '填写', '核对']) expect(description).toContain(cue);
    expect(description).toMatch(/不要用文字罗列选项/);
    expect(description).toMatch(/不要自己写界面代码/);
  });

  it('ui_update 与 ui_close 各自写明适用时机', () => {
    const tools = definitions();
    expect(tools.ui_update?.description).toMatch(/何时使用/);
    expect(tools.ui_update?.description).toMatch(/ui_present/);
    expect(tools.ui_close?.description).toMatch(/何时使用/);
  });

  it('ui_present 与 ui_close 写明：继续对话保留原卡，不要关闭', () => {
    const tools = definitions();
    expect(tools.ui_present?.description).toMatch(/继续对话时保留/);
    expect(tools.ui_close?.description).toMatch(/继续对话.*保留原卡/);
    expect(tools.ui_close?.description).toMatch(/不要关闭/);
    expect(tools.ui_close?.description).toMatch(/用户改过/);
    expect(tools.ui_close?.description).toMatch(/不要.*猜/);
    expect(tools.ui_update?.description).toMatch(/不要.*猜/);
  });

  it('三个描述都不夹带敏感值：没有绝对路径、地址、密钥或口令字样', () => {
    for (const definition of toolDefinitions(SINK)) {
      expect(definition.description).not.toMatch(SENSITIVE);
      expect(definition.description.length).toBeGreaterThan(20);
    }
  });
});

describe('参数 Schema', () => {
  const propertiesOf = (parameters: unknown): Record<string, unknown> => {
    if (typeof parameters !== 'object' || parameters === null || !('properties' in parameters)) return {};
    const { properties } = parameters;
    return typeof properties === 'object' && properties !== null ? Object.fromEntries(Object.entries(properties)) : {};
  };
  const typeOf = (schema: unknown): unknown => (typeof schema === 'object' && schema !== null && 'type' in schema ? schema.type : undefined);

  it('view 与 data 声明为对象，避免模型把视图整体写成字符串', () => {
    const properties = propertiesOf(definitions().ui_present?.parameters);
    const view = properties['view'];
    expect(typeOf(view)).toBe('object');
    expect(typeof view === 'object' && view !== null && 'required' in view ? view.required : undefined).toEqual(['modes', 'root', 'components', 'actions']);
    expect(typeOf(properties['data'])).toBe('object');
  });
});
