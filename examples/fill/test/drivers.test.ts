import { describe, expect, it } from 'vitest';
import { fieldId } from '../parity/drivers.js';

describe('字段定位键到原型 data-fid', () => {
  it('模板键不参与下标：组号与行号各减一', () => {
    expect(fieldId('basic.01.01')).toBe('0-0');
    expect(fieldId('basic.04.05')).toBe('3-4');
    expect(fieldId('modify.10.03')).toBe('9-2');
  });

  it('不是三段定位键时直接报错，不生成 NaN 下标', () => {
    expect(() => fieldId('basic')).toThrow('字段定位键不合法');
    expect(() => fieldId('01.01')).toThrow('字段定位键不合法');
    expect(() => fieldId('basic.01.01.01')).toThrow('字段定位键不合法');
  });
});
