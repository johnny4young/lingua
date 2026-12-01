// Import-free leaf: the eager drop overlay reads these, so parsers must not ride along.
export type UniversalDropKind =
  | 'sql-data'
  | 'sql-query'
  | 'har'
  | 'ipynb'
  | 'linguanb'
  | 'json';

export const UNIVERSAL_DROP_MAX_TEXT_BYTES = 10 * 1024 * 1024;
export const UNIVERSAL_DROP_MAX_DATA_BYTES = 200 * 1024 * 1024;

export const UNIVERSAL_DROP_EXTENSIONS = [
  '.csv',
  '.parquet',
  '.sql',
  '.har',
  '.ipynb',
  '.linguanb',
  '.json',
] as const;

export function classifyDroppedFileName(fileName: string): UniversalDropKind | null {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith('.csv') || lower.endsWith('.parquet')) return 'sql-data';
  if (lower.endsWith('.sql')) return 'sql-query';
  if (lower.endsWith('.har')) return 'har';
  if (lower.endsWith('.ipynb')) return 'ipynb';
  if (lower.endsWith('.linguanb')) return 'linguanb';
  if (lower.endsWith('.json')) return 'json';
  return null;
}

export function maxDropBytesForKind(kind: UniversalDropKind): number {
  return kind === 'sql-data' ? UNIVERSAL_DROP_MAX_DATA_BYTES : UNIVERSAL_DROP_MAX_TEXT_BYTES;
}
