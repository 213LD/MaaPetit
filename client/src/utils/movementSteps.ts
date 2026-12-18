import type { OptionValue } from '@/types/interface';

export const directions = ['forward', 'backward', 'left', 'right', 'wait', 'off'] as const;
export type Direction = typeof directions[number];
export type MovementStep = [Direction, string];

// Keep duration text while editing, including incomplete decimals.
export function parseSteps(value: string): MovementStep[] | null {
  try {
    const steps = JSON.parse(value);
    if (!Array.isArray(steps) || !steps.every(step =>
      Array.isArray(step) && step.length === 2 && directions.includes(step[0]) &&
      typeof step[1] === 'string',
    )) return null;
    return steps;
  } catch {
    return null;
  }
}

export function validStep([direction, seconds]: MovementStep): boolean {
  if (direction === 'off') return true;
  return /^(?:0|[1-9][0-9]?)(?:[.][0-9]{1,2})?$/.test(seconds.trim()) &&
    Number(seconds) >= 0.01 && Number(seconds) <= 30;
}

export function movementStepsSummary(value: string): { count: number; time: number } | null {
  const steps = parseSteps(value);
  if (!steps || !steps.every(validStep)) return null;
  const total = steps.reduce(
    (sum, [direction, seconds]) => direction === 'off' ? sum : sum + Number(seconds),
    0,
  );
  return { count: steps.length, time: Number(total.toFixed(2)) };
}

// Upgrade saved per-step options before the store drops obsolete keys.
export function migrateRecoverySteps(values: Record<string, OptionValue>, defaults: string) {
  if (values.AutoRecovery_Movements || !Object.keys(values).some(key =>
    /^AutoRecovery_Step[1-4](Seconds)?$/.test(key),
  )) return values;
  const steps = parseSteps(defaults);
  if (!steps) return values;
  const updated = { ...values };
  steps.forEach((step, i) => {
    const key = 'AutoRecovery_Step' + (i + 1);
    const direction = updated[key];
    const duration = updated[key + 'Seconds'];
    if (direction?.type === 'select' && directions.some(d => d === direction.caseName)) {
      step[0] = direction.caseName as Direction;
    }
    if (duration?.type === 'input') step[1] = duration.values.seconds ?? step[1];
    delete updated[key];
    delete updated[key + 'Seconds'];
  });
  updated.AutoRecovery_Movements = { type: 'input', values: { steps: JSON.stringify(steps) } };
  return updated;
}
