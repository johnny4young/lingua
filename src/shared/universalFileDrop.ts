import { isHarDocument } from './importers/harImporter';

type DroppedJsonSubtype =
  | 'capsule'
  | 'har'
  | 'postman'
  | 'linguanb'
  | 'ipynb'
  | 'json';

export interface DroppedJsonClassification {
  readonly subtype: DroppedJsonSubtype;
  readonly value: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deterministically classify a `.json` file payload without throwing.
 * Returns null when the text is not JSON, so callers never treat it as data.
 */
export function classifyDroppedJsonContent(text: string): DroppedJsonClassification | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return { subtype: classifyParsedJson(parsed), value: parsed };
}

function classifyParsedJson(parsed: unknown): DroppedJsonSubtype {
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
