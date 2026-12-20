/**
 * 警告 ID 的跨语言向量：实现必须与 vectors/warning-ids.json 逐项一致，Go 侧按同一向量实现。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { warningId } from '../packages/core/src/index.js';

interface WarningCase {
  name: string;
  issue: Parameters<typeof warningId>[0];
  id: string;
}

const file = JSON.parse(readFileSync(new URL('./vectors/warning-ids.json', import.meta.url), 'utf8')) as {
  cases: WarningCase[];
};

describe('警告 ID 跨语言向量', () => {
  it('至少覆盖十组', () => {
    expect(file.cases.length).toBeGreaterThanOrEqual(10);
  });
  it.each(file.cases.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    expect(warningId(item.issue)).toBe(item.id);
  });
});
