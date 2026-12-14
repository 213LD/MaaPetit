import { createDefaultOptionValue, isScopeCompatible, sanitizeOptionValue } from '@/stores/helpers';
import type {
  InputItem,
  InputOption,
  OptionDefinition,
  OptionValue,
  ProjectInterface,
  SelectedTask,
} from '@/types/interface';
import { getPretaskItem, isPretaskName } from '@/types/pretasks';
import { getMxuSpecialTask, isMxuSpecialTask } from '@/types/specialTasks';
import type { TFunction } from 'i18next';
import { findSwitchCase } from './optionHelpers';
import { parseSteps, validStep } from './movementSteps';

export interface InputOptionViolation {
  optionKey: string;
  kind: 'pattern' | 'min_filled';
  inputName?: string;
  inputLabel?: string;
  patternMsg?: string;
  minFilled?: number;
  minFilledMsg?: string;
  filledCount?: number;
  taskId?: string;
  taskName?: string;
}

export function getInputMinFilled(optionDef: InputOption): number {
  return optionDef.min_filled ?? 0;
}

export function normalizeInputFieldValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim();
}

export function getInputFieldPatternError(input: InputItem, rawValue: unknown): boolean {
  const value = normalizeInputFieldValue(rawValue);
  if (input.input_type === 'movement_steps') return !parseSteps(value)?.every(validStep);
  if (!input.verify || !value) return false;
  try {
    return !new RegExp(input.verify).test(value);
  } catch {
    return false;
  }
}

export function countFilledInputs(
  optionDef: InputOption,
  values: Record<string, string>,
): number {
  return optionDef.inputs.reduce((count, input) => {
    const raw = values[input.name] ?? input.default ?? '';
    return count + (normalizeInputFieldValue(raw) ? 1 : 0);
  }, 0);
}

function resolveInterfaceLabel(
  label: string | undefined,
  fallback: string,
  translations?: Record<string, string>,
): string {
  if (!label) return fallback;
  if (!label.startsWith('$')) return label;
  return translations?.[label.slice(1)] ?? label.slice(1);
}

export function formatInputOptionViolation(
  violation: InputOptionViolation,
  tasks: SelectedTask[],
  projectInterface: ProjectInterface | null,
  translations: Record<string, string> | undefined,
  t: TFunction,
): string {
  const selectedTask = violation.taskId
    ? tasks.find((task) => task.id === violation.taskId)
    : undefined;
  const specialTask = selectedTask ? getMxuSpecialTask(selectedTask.taskName) : undefined;
  const pretask =
    selectedTask && isPretaskName(selectedTask.taskName)
      ? getPretaskItem(projectInterface, selectedTask.taskName)
      : undefined;
  const taskDef = selectedTask
    ? specialTask?.taskDef ||
      (pretask
        ? {
            label: pretask.label || pretask.name || pretask.exec,
            name: pretask.name || pretask.exec,
          }
        : projectInterface?.task.find((item) => item.name === selectedTask.taskName))
    : undefined;
  const taskLabel =
    selectedTask?.customName ||
    (specialTask
      ? t(taskDef?.label || taskDef?.name || selectedTask?.taskName || violation.taskName || '')
      : resolveInterfaceLabel(
          taskDef?.label,
          taskDef?.name || selectedTask?.taskName || '',
          translations,
        ));
  const optionDef =
    specialTask?.optionDefs[violation.optionKey] || projectInterface?.option?.[violation.optionKey];
  const optionLabel = specialTask
    ? t(optionDef?.label || violation.optionKey)
    : resolveInterfaceLabel(optionDef?.label, violation.optionKey, translations);
  const scope = selectedTask
    ? t('taskList.checkboxTaskScope', { task: taskLabel })
    : t('taskList.checkboxGlobalScope');

  if (violation.kind === 'min_filled') {
    const reason = specialTask
      ? violation.minFilledMsg
        ? t(violation.minFilledMsg)
        : t('optionEditor.inputMinimumFilled', { min: violation.minFilled ?? 1 })
      : violation.minFilledMsg
        ? resolveInterfaceLabel(violation.minFilledMsg, violation.minFilledMsg, translations)
        : t('optionEditor.inputMinimumFilled', { min: violation.minFilled ?? 1 });
    return t('taskList.inputValidationFailed', {
      scope,
      option: optionLabel,
      reason,
    });
  }

  const fieldLabel = specialTask
    ? t(violation.inputLabel || violation.inputName || '')
    : resolveInterfaceLabel(violation.inputLabel, violation.inputName || '', translations);
  const reason = specialTask
    ? violation.patternMsg
      ? t(violation.patternMsg)
      : t('taskRuntime.inputFormatError')
    : violation.patternMsg
      ? resolveInterfaceLabel(violation.patternMsg, violation.patternMsg, translations)
      : t('taskRuntime.inputFormatError');
  const target = fieldLabel && fieldLabel !== optionLabel ? `${optionLabel} · ${fieldLabel}` : optionLabel;
  return t('taskList.inputValidationFailed', {
    scope,
    option: target,
    reason,
  });
}

function isOptionIncompatible(
  optionDef: OptionDefinition,
  controllerName?: string,
  resourceName?: string,
): boolean {
  return !isScopeCompatible(optionDef, controllerName, resourceName, 'deny');
}

function validateInputKeys(
  optionKeys: string[],
  optionValues: Record<string, OptionValue>,
  allOptions: Record<string, OptionDefinition>,
  controllerName: string | undefined,
  resourceName: string | undefined,
  context: Pick<InputOptionViolation, 'taskId' | 'taskName'>,
): InputOptionViolation[] {
  const violations: InputOptionViolation[] = [];
  const visited = new Set<string>();

  const visit = (optionKey: string) => {
    if (visited.has(optionKey)) return;
    visited.add(optionKey);

    const optionDef = allOptions[optionKey];
    if (!optionDef || isOptionIncompatible(optionDef, controllerName, resourceName)) return;

    const savedValue = optionValues[optionKey];
    const optionValue =
      (savedValue && sanitizeOptionValue(optionKey, savedValue, allOptions)) ||
      createDefaultOptionValue(optionDef);

    if (optionDef.type === 'input' && optionValue.type === 'input') {
      for (const input of optionDef.inputs) {
        const raw = optionValue.values[input.name] ?? input.default ?? '';
        if (getInputFieldPatternError(input, raw)) {
          violations.push({
            optionKey,
            kind: 'pattern',
            inputName: input.name,
            inputLabel: input.label,
            patternMsg: input.pattern_msg,
            ...context,
          });
        }
      }

      const minFilled = getInputMinFilled(optionDef);
      if (minFilled > 0) {
        const filledCount = countFilledInputs(optionDef, optionValue.values);
        if (filledCount < minFilled) {
          violations.push({
            optionKey,
            kind: 'min_filled',
            minFilled,
            minFilledMsg: optionDef.min_filled_msg,
            filledCount,
            ...context,
          });
        }
      }
      return;
    }

    if (optionDef.type === 'switch' && optionValue.type === 'switch') {
      findSwitchCase(optionDef.cases, optionValue.value)?.option?.forEach(visit);
      return;
    }

    if ((!optionDef.type || optionDef.type === 'select') && optionValue.type === 'select') {
      optionDef.cases
        .find((caseDef) => caseDef.name === optionValue.caseName)
        ?.option?.forEach(visit);
    }
  };

  optionKeys.forEach(visit);
  return violations;
}

/**
 * 校验一次启动中实际会使用到的 input 选项（verify 正则 + min_filled 至少填项）。
 */
export function validateInstanceInputOptions(
  tasks: SelectedTask[],
  projectInterface: ProjectInterface | null,
  controllerName?: string,
  resourceName?: string,
  globalOptionValues: Record<string, OptionValue> = {},
): InputOptionViolation[] {
  if (!projectInterface) return [];

  const violations: InputOptionViolation[] = [];
  const ordinaryTasks = tasks.filter(
    (task) => !isMxuSpecialTask(task.taskName) && !isPretaskName(task.taskName),
  );

  if (
    ordinaryTasks.length > 0 &&
    projectInterface.option &&
    projectInterface.global_option?.length
  ) {
    violations.push(
      ...validateInputKeys(
        projectInterface.global_option,
        globalOptionValues,
        projectInterface.option,
        controllerName,
        resourceName,
        {},
      ),
    );
  }

  for (const task of tasks) {
    const specialTask = getMxuSpecialTask(task.taskName);
    if (specialTask) {
      violations.push(
        ...validateInputKeys(
          specialTask.taskDef.option ?? [],
          task.optionValues,
          specialTask.optionDefs,
          controllerName,
          resourceName,
          { taskId: task.id, taskName: task.taskName },
        ),
      );
      continue;
    }

    if (isPretaskName(task.taskName)) {
      const pretask = getPretaskItem(projectInterface, task.taskName);
      if (pretask?.option && projectInterface.option) {
        violations.push(
          ...validateInputKeys(
            pretask.option,
            task.optionValues,
            projectInterface.option,
            controllerName,
            resourceName,
            { taskId: task.id, taskName: task.taskName },
          ),
        );
      }
      continue;
    }

    const taskDef = projectInterface.task.find((item) => item.name === task.taskName);
    if (!taskDef || !projectInterface.option) continue;

    const resourceOptionKeys =
      projectInterface.resource.find((item) => item.name === resourceName)?.option ?? [];
    const controllerOptionKeys =
      projectInterface.controller.find((item) => item.name === controllerName)?.option ?? [];
    const optionKeys = [
      ...new Set([...resourceOptionKeys, ...controllerOptionKeys, ...(taskDef.option ?? [])]),
    ];

    violations.push(
      ...validateInputKeys(
        optionKeys,
        task.optionValues,
        projectInterface.option,
        controllerName,
        resourceName,
        { taskId: task.id, taskName: task.taskName },
      ),
    );
  }

  return violations;
}
