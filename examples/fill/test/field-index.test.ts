import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTemplate, TEMPLATE_KEYS, type TemplateKey } from '../data/templates.js';

/** 字段索引分册：IUI_FIELD_INDEX 指定路径，缺省取工作区 cadence/plans 下的同一份。 */
const indexPath = process.env.IUI_FIELD_INDEX
  ?? resolve(import.meta.dirname, '../../../../cadence/plans/2026-12-18_计划文档_验收索引_九类单据字段_v1.0.md');

interface IndexRow {
  readonly key: string;
  readonly label: string;
  readonly status: string;
}

interface IndexGroup {
  readonly label: string;
  readonly declared: number;
  readonly rows: IndexRow[];
}

interface IndexTemplate {
  readonly key: TemplateKey;
  readonly name: string;
  readonly groups: IndexGroup[];
}

/** 解析索引分册：模板二级标题、分组三级标题、逐行「定位键 | 原始字段名 | 模板初始标记」。 */
export function parseFieldIndex(markdown: string): IndexTemplate[] {
  const templates: IndexTemplate[] = [];
  let template: IndexTemplate | undefined;
  let group: IndexGroup | undefined;
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim();
    const templateMatch = /^## +(.+?)（([a-z]+)）$/.exec(line);
    if (templateMatch) {
      const [, name, key] = templateMatch;
      if (key === undefined || name === undefined || !(TEMPLATE_KEYS as readonly string[]).includes(key)) continue;
      template = { key: key as TemplateKey, name, groups: [] };
      templates.push(template);
      group = undefined;
      continue;
    }
    if (template === undefined) continue;
    const groupMatch = /^### +(\d{2}) +(.+?)（(\d+) 项）$/.exec(line);
    if (groupMatch) {
      const [, ordinal, label, count] = groupMatch;
      if (label === undefined || count === undefined || ordinal === undefined) throw new Error(`分组标题无法解析：${line}`);
      group = { label, declared: Number(count), rows: [] };
      template.groups.push(group);
      continue;
    }
    const rowMatch = /^\| +([a-z]+\.\d{2}\.\d{2}) +\| +(.+?) +\| +([a-z]+) +\|$/.exec(line);
    if (rowMatch && group !== undefined) {
      const [, key, label, status] = rowMatch;
      if (key === undefined || label === undefined || status === undefined) throw new Error(`字段行无法解析：${line}`);
      group.rows.push({ key, label, status });
    }
  }
  return templates;
}

describe('字段索引一致性', () => {
  it('演示模板的定位键、名称、顺序与初始标记与字段索引逐项相同，合计 531 项', () => {
    if (!existsSync(indexPath)) {
      throw new Error(`找不到字段索引分册：${indexPath}；请用 IUI_FIELD_INDEX 指向该文件。一致性用例不得跳过。`);
    }
    const index = parseFieldIndex(readFileSync(indexPath, 'utf8'));
    expect(index.map((template) => template.key)).toEqual([...TEMPLATE_KEYS]);

    let total = 0;
    for (const indexed of index) {
      const template = getTemplate(indexed.key);
      expect(template.name, indexed.key).toBe(indexed.name);
      expect(template.groups.map((group) => group.label), indexed.key).toEqual(indexed.groups.map((group) => group.label));
      template.groups.forEach((group, groupIndex) => {
        const indexedGroup = indexed.groups[groupIndex]!;
        expect(indexedGroup.declared, `${indexed.key} ${group.label}`).toBe(group.rows.length);
        const actual = group.rows.map((row) => [row.key, row.label, row.status]);
        const expected = indexedGroup.rows.map((row) => [row.key, row.label, row.status]);
        // 定位键带模板、分组与行号：名称、顺序与初始标记逐项相同。
        expect(actual, `${indexed.key} ${group.label}`).toEqual(expected);
        total += actual.length;
      });
    }
    expect(total).toBe(531);
  });
});
