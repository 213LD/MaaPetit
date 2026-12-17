/**
 * 选项相关的工具函数
 */

import type { CaseItem, OptionDefinition, OptionValue } from '@/types/interface';

const YES_CASE_NAMES = ['Yes', 'yes', 'Y', 'y'] as const;

const NO_CASE_NAMES = ['No', 'no', 'N', 'n'] as const;

/**
 * 根据 Switch 的选中状态查找对应的 case
 * @param cases case 列表
 * @param isChecked switch 是否选中
 * @returns 匹配的 case，如果没有找到返回 undefined
 */
export function findSwitchCase(
  cases: CaseItem[] | undefined,
  isChecked: boolean,
): CaseItem | undefined {
  if (!cases) return undefined;

  const targetNames: readonly string[] = isChecked ? YES_CASE_NAMES : NO_CASE_NAMES;
  return cases.find((c) => targetNames.includes(c.name));
}

/**
 * 将任务的顶层 option key 列表按 `advanced` 标记拆分为常用项与高级项（均保持原声明顺序）。
 */
export function splitPrimaryAndAdvancedOptions(
  optionKeys: string[],
  getOptionDef: (optionKey: string) => OptionDefinition | null | undefined,
): { primaryKeys: string[]; advancedKeys: string[] } {
  const primaryKeys: string[] = [];
  const advancedKeys: string[] = [];
  for (const key of optionKeys) {
    if (getOptionDef(key)?.advanced === true) {
      advancedKeys.push(key);
    } else {
      primaryKeys.push(key);
    }
  }
  return { primaryKeys, advancedKeys };
}

/**
 * 判断某个选项当前值是否已被用户修改为非默认值（用于在折叠的「高级选项」标题上提示）。
 */
export function isOptionModifiedFromDefault(
  optionDef: OptionDefinition | null | undefined,
  value: OptionValue | undefined,
): boolean {
  if (!optionDef || !value) return false;
  const optType = optionDef.type ?? 'select';

  if (optType === 'select') {
    if (value.type !== 'select') return false;
    const selectDef = optionDef as Extract<OptionDefinition, { type?: 'select' }>;
    const defaultCase = selectDef.default_case ?? selectDef.cases[0]?.name ?? '';
    return value.caseName !== defaultCase;
  }

  if (optType === 'switch') {
    if (value.type !== 'switch') return false;
    const switchDef = optionDef as Extract<OptionDefinition, { type: 'switch' }>;
    const defaultCaseName = switchDef.default_case ?? switchDef.cases[0]?.name ?? '';
    const defaultChecked = (YES_CASE_NAMES as readonly string[]).includes(defaultCaseName);
    return value.value !== defaultChecked;
  }

  if (optType === 'checkbox') {
    if (value.type !== 'checkbox') return false;
    const checkboxDef = optionDef as Extract<OptionDefinition, { type: 'checkbox' }>;
    const expected = [...(checkboxDef.default_case ?? [])].sort();
    const actual = [...value.caseNames].sort();
    return expected.length !== actual.length || expected.some((v, idx) => v !== actual[idx]);
  }

  if (optType === 'input') {
    if (value.type !== 'input') return false;
    const inputDef = optionDef as Extract<OptionDefinition, { type: 'input' }>;
    return inputDef.inputs.some((item) => {
      const expected = String(item.default ?? '');
      const actual = String(value.values[item.name] ?? expected);
      return actual !== expected;
    });
  }

  if (optType === 'hotkey') {
    if (value.type !== 'hotkey') return false;
    const hotkeyDef = optionDef as Extract<OptionDefinition, { type: 'hotkey' }>;
    return hotkeyDef.hotkeys.some((item) => {
      const expected = String(item.default ?? '');
      const actual = String(value.values[item.name] ?? expected);
      return actual !== expected;
    });
  }

  return false;
}
