// Both the task editor and the runtime supply the same option map. Other
// options (including credentials and controller state) are irrelevant here.
type IntervalOption = {
  type: string;
  value?: boolean;
  values?: { minutes?: string };
};

const INTERVAL_NOTIFY_SPECS = [
  {
    taskName: 'fishing_coastal',
    toggleKey: 'CoastalFishing_IntervalNotify',
    minutesKey: 'CoastalFishing_IntervalMinutes',
    mode: 'coastal' as const,
  },
  {
    taskName: 'fishing_inland_lake',
    toggleKey: 'InlandLakeFishing_IntervalNotify',
    minutesKey: 'InlandLakeFishing_IntervalMinutes',
    mode: 'inland_lake' as const,
  },
  {
    taskName: 'fishing_bazaar_bridge',
    toggleKey: 'BazaarFishing_IntervalNotify',
    minutesKey: 'BazaarFishing_IntervalMinutes',
    mode: 'bazaar_bridge' as const,
  },
] as const;

type ProgressSpec = (typeof INTERVAL_NOTIFY_SPECS)[number];

export function fishingProgressSpec(taskName: string) {
  return INTERVAL_NOTIFY_SPECS.find(spec => spec.taskName === taskName);
}

// An invalid value pauses progress just like a disabled interval, but needs a different hint.
export function fishingInterval(options: Readonly<Record<string, IntervalOption>>, spec: ProgressSpec) {
  const toggle = options[spec.toggleKey];
  if (toggle?.value !== true) return 'off';
  const input = options[spec.minutesKey];
  const raw = input?.values?.minutes;
  const value = raw === undefined ? '30' : raw;
  // Mirror FishingMode::interval in maapetit-app, including legacy zero padding.
  const minutes = typeof value === 'string' && /^\+?[0-9]+$/.test(value) ? Number(value) : 0;
  return minutes >= 1 && minutes <= 9999 ? minutes : 'invalid';
}
