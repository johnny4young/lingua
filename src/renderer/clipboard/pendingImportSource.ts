/**
 * One-shot handoff for an import source dropped outside the Import overlay
 * (e.g. a `.ipynb` file whose metadata does not specify a language).
 *
 * `handleUniversalFileDrop` stashes the raw source and filename here before
 * emitting `overlay.openImport`. `ImportPreviewOverlay` consumes and clears
 * the seed on mount (or while already mounted) so stale seeds never leak into
 * later opens from the palette or shortcut.
 */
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
