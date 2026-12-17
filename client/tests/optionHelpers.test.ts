import { describe, expect, it } from 'vitest';
import type { OptionDefinition } from '@/types/interface';
import {
  isOptionModifiedFromDefault,
  splitPrimaryAndAdvancedOptions,
} from '@/utils/optionHelpers';

const OPTIONS: Record<string, OptionDefinition> = {
  MaxCatches: {
    type: 'select',
    default_case: 'unlimited',
    cases: [
      { name: 'unlimited', label: 'Unlimited' },
      { name: '20', label: '20' },
    ],
  },
  CustomStop: {
    type: 'switch',
    advanced: true,
    default_case: 'No',
    cases: [
      { name: 'Yes', label: 'Yes' },
      { name: 'No', label: 'No' },
    ],
  },
  NoCatchStop: {
    type: 'input',
    advanced: true,
    inputs: [{ name: 'minutes', default: '5' }],
  },
  AutoEat: {
    type: 'switch',
    advanced: true,
    default_case: 'Yes',
    cases: [
      { name: 'Yes', label: 'Yes' },
      { name: 'No', label: 'No' },
    ],
  },
  LineModel: {
    type: 'select',
    advanced: true,
    default_case: 'v7',
    cases: [
      { name: 'v7', label: 'v7' },
      { name: 'v6', label: 'v6' },
    ],
  },
};

describe('optionHelpers', () => {
  it('splits primary and advanced option keys while preserving order', () => {
    const result = splitPrimaryAndAdvancedOptions(
      ['MaxCatches', 'CustomStop', 'NoCatchStop', 'LineModel', 'AutoEat'],
      (key) => OPTIONS[key],
    );
    expect(result.primaryKeys).toEqual(['MaxCatches']);
    expect(result.advancedKeys).toEqual(['CustomStop', 'NoCatchStop', 'LineModel', 'AutoEat']);
  });

  it('detects whether select, switch, and input options differ from their defaults', () => {
    expect(
      isOptionModifiedFromDefault(OPTIONS.LineModel, { type: 'select', caseName: 'v7' }),
    ).toBe(false);
    expect(
      isOptionModifiedFromDefault(OPTIONS.LineModel, { type: 'select', caseName: 'v6' }),
    ).toBe(true);

    expect(
      isOptionModifiedFromDefault(OPTIONS.CustomStop, { type: 'switch', value: false }),
    ).toBe(false);
    expect(
      isOptionModifiedFromDefault(OPTIONS.CustomStop, { type: 'switch', value: true }),
    ).toBe(true);

    expect(
      isOptionModifiedFromDefault(OPTIONS.AutoEat, { type: 'switch', value: true }),
    ).toBe(false);
    expect(
      isOptionModifiedFromDefault(OPTIONS.AutoEat, { type: 'switch', value: false }),
    ).toBe(true);

    expect(
      isOptionModifiedFromDefault(OPTIONS.NoCatchStop, {
        type: 'input',
        values: { minutes: '5' },
      }),
    ).toBe(false);
    expect(
      isOptionModifiedFromDefault(OPTIONS.NoCatchStop, {
        type: 'input',
        values: { minutes: '10' },
      }),
    ).toBe(true);
  });
});
