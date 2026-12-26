/** One-shot handoff for window-dropped import sources opened in Import Preview. */
export interface PendingImportSource {
  readonly text: string;
  readonly filename: string;
}

let pending: PendingImportSource | null = null;

export function setPendingImportSource(source: string, filename: string): void {
  pending = { text: source, filename };
}

export function peekPendingImportSource(): PendingImportSource | null {
  return pending;
}

export function takePendingImportSource(): PendingImportSource | null {
  const seed = pending;
  pending = null;
  return seed;
}
