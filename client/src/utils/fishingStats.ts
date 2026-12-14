/** Return a display-safe catch rate, rounded to the requested decimal places. */
export function calculateCatchRatePct(
  catches: number,
  casts: number,
  decimalPlaces = 0,
): number {
  if (casts <= 0) return 0;
  const scale = 10 ** Math.max(0, Math.floor(decimalPlaces));
  return Math.min(100, Math.round((catches / casts) * 100 * scale) / scale);
}
