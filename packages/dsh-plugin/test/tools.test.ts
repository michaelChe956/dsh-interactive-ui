/**
 * 工具描述是模型看到的全部使用说明：要写清何时用、怎么用，并且不夹带任何敏感值。
 */
import { readFileSync } from 'node:fs';
import { parseStrictJSON, validateIntent, COMPONENT_TYPES } from '@iui/protocol';
import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { toolDefinitions, type CommandReceipt, type CommandSink } from '../src/tools.js';

const RECEIPT: CommandReceipt = { surfaceId: 'sf_1', revision: 1, anchorCallId: 'call_1' };
const SINK: CommandSink = { accept: async () => RECEIPT };

function definitions(): Record<string, ToolDefinition> {
  return Object.fromEntries(toolDefinitions(SINK).map((definition) => [definition.name, definition]));
}

function readPresentSkillSection(): string {
  const skill = readFileSync(new URL('../skills/dsh-interactive-ui/SKILL.md', import.meta.url), 'utf8');
  const section = skill.split(/^##[ \t]+ui_present\b[^\r\n]*\r?\n/m, 2)[1]?.split(/^##[ \t]+/m, 1)[0];
  if (section === undefined) throw new Error('通用 Skill 缺少 ui_present 章节');
  return section;
}

const SENSITIVE = /\/home\/|\/Users\/|\/tmp\/|https?:\/\/|\bsk-[A-Za-z0-9]|api[_-]?key|bearer|password|secret/i;

describe('工具描述', () => {
  it('ui_present 写明何时使用：用户需要选择、确认、填写或核对时调用，并且不要用文字罗列选项、不要自己写界面代码', () => {
    const description = definitions().ui_present?.description ?? '';
    for (const cue of ['选择', '确认', '填写', '核对']) expect(description).toContain(cue);
    expect(description).toMatch(/不要用文字罗列选项/);
    expect(description).toMatch(/不要自己写界面代码/);
  });

  it('ui_present 的工具描述与通用 Skill 都明确单对象参数边界', () => {
    const sources = [
      ['工具描述', definitions().ui_present?.description ?? ''],
      ['通用 Skill', readPresentSkillSection()],
    ] as const;

    for (const [source, text] of sources) {
      const prose = text.replace(/`/g, '');
      expect(prose, source).toMatch(/只提交一个\s*JSON\s*对象/);
      expect(prose, source).toMatch(/不使用代码围栏/);
      expect(prose, source).toMatch(/view\s*和\s*data[^。；\n]*直接传对象[^。；\n]*不要字符串化/);
      expect(prose, source).toMatch(/最外层对象闭合后不追加任何字符/);
    }
  });

  it('通用 Skill 的建卡示例可被真实协议接受且投影和写权限正确', () => {
    const examples = [...readPresentSkillSection().matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm)];
    expect(examples).toHaveLength(1);
    const example = examples[0]?.[1];
    if (example === undefined) throw new Error('缺少建卡示例正文');

    const parsed = parseStrictJSON(example);
    if (!parsed.ok) throw new Error(parsed.error.message);
    const args = parsed.value;
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      throw new Error('建卡示例的参数必须是普通对象');
    }
    expect([Object.prototype, null]).toContain(Object.getPrototypeOf(args));

    const result = validateIntent({ ...args, kind: 'present' }, {
      protocolMajors: ['1'],
      catalogVersions: ['base/1'],
      components: [...COMPONENT_TYPES],
      layouts: ['inline', 'fullscreen'],
      actions: [],
    });
    if (!result.ok) throw new Error(result.error.message);
    if (result.value.kind !== 'present') throw new Error('示例必须生成建卡意图');
    const { view, data } = result.value;
    if (view.template !== undefined) throw new Error('建卡示例必须使用内联组件');

    const component = (id: string) => view.components.find((item) => item.id === id);
    expect(view.root).toBe('main');
    expect(component('main')).toMatchObject({ type: 'Stack' });
    expect(component('intro')).toMatchObject({ bind: '/intro' });
    expect(component('option')).toMatchObject({ bind: '/option', writable: 'user' });
    expect(component('result')).toMatchObject({ bind: '/result', writable: 'ai' });
    expect(component('go')).toMatchObject({ actionId: 'proceed' });
    expect(view.actions).toEqual([expect.objectContaining({ id: 'proceed', kind: 'agent', read: ['/option'] })]);
    expect(Object.keys(data ?? {})).toEqual(expect.arrayContaining(['intro', 'option', 'result']));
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
