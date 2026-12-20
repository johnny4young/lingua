export interface RollingWindow {
  readonly size: number;
  readonly values: number[];
}

export function createRollingWindow(size: number): RollingWindow {
  return { size, values: [] };
}

export function pushWindow(window: RollingWindow, value: number): void {
  window.values.push(value);
  if (window.values.length > window.size) {
    window.values.shift();
  }
}

export function windowMedian(window: RollingWindow): number {
  if (window.values.length === 0) return 0;
  const sorted = [...window.values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}
