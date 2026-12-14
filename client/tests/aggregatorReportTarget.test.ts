import { expect, it } from 'vitest';
import { getVegetableReportTarget } from '@/components/aggregator/aggregatorUtils';

it('names vegetable listings using crops_data with related_name and caller fallback', () => {
  expect(getVegetableReportTarget({ id: '1', crops_data: '[{"crop":"草莓","price":150},{"crop":"水稻","price":10}]' }, '未命名')).toBe('草莓、水稻');
  expect(getVegetableReportTarget({ id: '2', related_name: '胡萝卜' }, '未命名')).toBe('胡萝卜');
  expect(getVegetableReportTarget({ id: '3', crops_data: 'invalid' }, '未命名')).toBe('未命名');
});
