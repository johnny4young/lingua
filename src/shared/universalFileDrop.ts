import { isHarDocument } from './importers/harImporter';

export type UniversalDropKind =
  | 'sql-data'
  | 'sql-query'
  | 'har'
  | 'ipynb'
  | 'linguanb'
  | 'json';

export type DroppedJsonSubtype =
  | 'capsule'
  | 'har'
  | 'postman'
  | 'linguanb'
  | 'ipynb'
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deterministically classify a `.json` file payload without throwing. */
export function classifyDroppedJsonContent(text: string): DroppedJsonSubtype {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'json';
  }
  if (!isRecord(parsed)) return 'json';

  if (parsed.format === 'linguanb' && isRecord(parsed.notebook)) {
    return 'linguanb';
  }
  if (parsed.kind === 'lingua-run-capsule' || (typeof parsed.schemaVersion === 'number' && isRecord(parsed.code) && isRecord(parsed.result))) {
    return 'capsule';
  }
  if (isHarDocument(parsed)) {
    return 'har';
  }
  if (isRecord(parsed.info) && typeof parsed.info.schema === 'string' && parsed.info.schema.includes('getpostman.com') && Array.isArray(parsed.item)) {
    return 'postman';
  }
  if (Array.isArray(parsed.cells) && typeof parsed.nbformat === 'number') {
    return 'ipynb';
  }
  return 'json';
}
