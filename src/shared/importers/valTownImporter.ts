/**
 * Val Town importer (`val-town`).
 *
 * Converts Val Town API v2 JSON exports (single val with `code` or `files`,
 * `{ data: [...] }` list response, or bare array of vals) and local `vt` CLI
 * export payloads (`{ vals: [...] }`, `{ name, files: [...] }`, or
 * `{ files: [...] }`) into Deno-ready Lingua editor tabs.
 *
 * Security / privacy posture:
 * - 100% offline in the renderer; zero network requests.
 * - Live secret values from `env` / `envVars` / `secrets` maps in exports are
 *   NEVER imported into code or preview state. Only validated variable names
 *   survive as empty placeholders, with a lossy warning surfaced to the user.
 */

import type {
  ImporterAdapter,
  ImporterLossyWarning,
  ImporterPreviewOutcome,
} from './types';

export const VAL_TOWN_MAX_SOURCE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const VAL_TOWN_MAX_VALS = 20;

type ValTownValKind = 'http' | 'cron' | 'email' | 'script';

interface ValTownParsedVal {
  readonly name: string;
  readonly filename: string;
  readonly language: 'typescript' | 'javascript';
  readonly kind: ValTownValKind;
  readonly code: string;
  readonly lineCount: number;
  readonly envPlaceholders: ReadonlyArray<string>;
  readonly schedule?: string;
}

export interface ValTownImporterPreview {
  readonly kind: 'val-town';
  readonly format: 'api-v2' | 'vt-export';
  readonly vals: ReadonlyArray<ValTownParsedVal>;
  readonly totalValsFound: number;
  readonly envPlaceholders: ReadonlyArray<string>;
  readonly strippedSecretCount: number;
  readonly warnings: ReadonlyArray<ImporterLossyWarning>;
}

export interface ValTownImporterResult {
  readonly vals: ReadonlyArray<ValTownParsedVal>;
  readonly envPlaceholders: ReadonlyArray<string>;
}

const VALID_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const STRICT_UPPER_ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/u;
const VAL_TOWN_TYPES = new Set(['http', 'http-val', 'cron', 'interval', 'email', 'script', 'rpc', 'express']);
const VAL_TOWN_PRIVACIES = new Set(['public', 'unlisted', 'private']);
const CODE_FILE_EXT_PATTERN = /\.(?:ts|tsx|mts|js|jsx|mjs)$/iu;
const ENV_REF_PATTERNS = [
  /\bDeno\.env\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)/gu,
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/gu,
  /\bprocess\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/gu,
];
const CLOUD_BINDING_PATTERN =
  /(?:esm\.town\/v\/std\/(?:sqlite|blob|email)|@std\/(?:sqlite|blob|email)|val\.town\/v\/std\/(?:sqlite|blob|email)|\bsqlite\.execute\s*\(|\bblob\.getJSON\s*\(|\bemail\s*\(\s*\{)/u;

const utf8Encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function sanitizeSingleLineText(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim();
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function sanitizeValFilename(rawName: string, language: 'typescript' | 'javascript'): string {
  const cleaned = rawName
    .trim()
    .replace(/^@[^/]+\//u, '')
    .replace(/^.*[\\/]/u, '')
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const base = cleaned.length > 0 ? cleaned : 'val';
  const ext = language === 'javascript' ? '.js' : '.ts';
  if (CODE_FILE_EXT_PATTERN.test(base)) {
    return base;
  }
  return `${base}${ext}`;
}

function allocateUniqueFilename(
  baseFilename: string,
  used: Set<string>
): string {
  const lower = baseFilename.toLowerCase();
  if (!used.has(lower)) {
    used.add(lower);
    return baseFilename;
  }
  const extMatch = baseFilename.match(/(\.[^.]+)$/u);
  const ext = extMatch?.[1] ?? '';
  const stem = ext ? baseFilename.slice(0, -ext.length) : baseFilename;
  let suffix = 2;
  while (used.has(`${stem}-${suffix}${ext}`.toLowerCase())) {
    suffix += 1;
  }
  const unique = `${stem}-${suffix}${ext}`;
  used.add(unique.toLowerCase());
  return unique;
}

function inferLanguage(pathOrName: string, code: string): 'typescript' | 'javascript' {
  if (/\.(?:js|jsx|mjs)$/iu.test(pathOrName)) return 'javascript';
  if (/\.(?:ts|tsx|mts)$/iu.test(pathOrName)) return 'typescript';
  if (/\b(?:interface|type)\s+\w+|:\s*(?:Request|Response|string|number|boolean)\b/u.test(code)) {
    return 'typescript';
  }
  return 'typescript';
}

function inferKind(rawType: unknown, code: string, hasSchedule: boolean): ValTownValKind {
  if (typeof rawType === 'string') {
    const lower = rawType.toLowerCase();
    if (lower === 'http' || lower === 'http-val' || lower === 'express') return 'http';
    if (lower === 'cron' || lower === 'interval') return 'cron';
    if (lower === 'email') return 'email';
    if (lower === 'script' || lower === 'rpc') return 'script';
  }
  if (hasSchedule) return 'cron';
  if (/\bDeno\.serve\b|export\s+default\s+(?:async\s+)?function\s*\(\s*\w+\s*:\s*Request\b/u.test(code)) {
    return 'http';
  }
  return 'script';
}

function collectCodeEnvPlaceholders(code: string, target: Set<string>): void {
  for (const pattern of ENV_REF_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(code)) !== null) {
      const key = match[1];
      if (key && key !== 'PORT' && VALID_ENV_KEY_PATTERN.test(key)) {
        target.add(key);
      }
    }
  }
}

function collectPayloadEnvKeys(
  record: Record<string, unknown>,
  placeholders: Set<string>
): number {
  let strippedValues = 0;
  for (const field of ['env', 'envVars', 'environment', 'secrets'] as const) {
    const raw = record[field];
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === 'string' && entry.trim().length > 0) {
          const eqIndex = entry.indexOf('=');
          if (eqIndex !== -1) {
            const key = entry.slice(0, eqIndex).trim();
            const val = entry.slice(eqIndex + 1).trim();
            if (VALID_ENV_KEY_PATTERN.test(key)) {
              placeholders.add(key);
            }
            if (val.length > 0) {
              strippedValues += 1;
            }
          } else {
            // Bare string entries without '=' must be strict UPPER_SNAKE env names
            // so raw secret tokens (e.g. "ghp_..." or "sk_live_...") are never echoed.
            const key = entry.trim();
            if (STRICT_UPPER_ENV_KEY_PATTERN.test(key)) {
              placeholders.add(key);
            } else {
              strippedValues += 1;
            }
          }
        } else if (isRecord(entry)) {
          const key = asNonEmptyString(entry.key ?? entry.name);
          if (key && VALID_ENV_KEY_PATTERN.test(key)) {
            placeholders.add(key);
          }
          if (hasNonEmptyValue(entry.value)) {
            strippedValues += 1;
          }
        }
      }
    } else if (isRecord(raw)) {
      for (const [key, val] of Object.entries(raw)) {
        const trimmedKey = key.trim();
        if (VALID_ENV_KEY_PATTERN.test(trimmedKey)) {
          placeholders.add(trimmedKey);
        }
        if (hasNonEmptyValue(val)) {
          strippedValues += 1;
        }
      }
    }
  }
  return strippedValues;
}

function isVtFileEntry(value: unknown): value is { path: string; content: string; type?: unknown } {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    value.path.trim().length > 0 &&
    typeof value.content === 'string'
  );
}

function isApiV2ValObject(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const hasName = typeof value.name === 'string' && value.name.trim().length > 0;
  if (!hasName) return false;
  const hasCode = typeof value.code === 'string';
  const hasCodeFiles =
    Array.isArray(value.files) &&
    value.files.some((f) => isVtFileEntry(f) && CODE_FILE_EXT_PATTERN.test(f.path));
  if (!hasCode && !hasCodeFiles) return false;

  const hasLinks =
    isRecord(value.links) &&
    (typeof value.links.html === 'string' ||
      typeof value.links.self === 'string' ||
      typeof value.links.endpoint === 'string');
  const hasValTownDomain =
    hasLinks &&
    Object.values(value.links as Record<string, unknown>).some(
      (v) => typeof v === 'string' && /(?:^https?:\/\/[^/]*(?:val\.town|val\.run)(?:\/|$))/iu.test(v)
    );
  const hasAuthor = isRecord(value.author) && typeof value.author.username === 'string';
  const hasValidType = typeof value.type === 'string' && VAL_TOWN_TYPES.has(value.type.toLowerCase());
  const hasValidPrivacy =
    typeof value.privacy === 'string' && VAL_TOWN_PRIVACIES.has(value.privacy.toLowerCase());
  const hasIdOrVersion = typeof value.id === 'string' || typeof value.version === 'number';

  if (hasValTownDomain) return true;
  if (hasAuthor && (hasValidType || hasValidPrivacy || hasIdOrVersion)) return true;
  if (hasValidType && hasValidPrivacy && hasIdOrVersion) return true;
  return false;
}

function isVtExportObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (Array.isArray(value.vals) && value.vals.length > 0) {
    return value.vals.some(
      (entry) =>
        isRecord(entry) &&
        (typeof entry.code === 'string' ||
          (Array.isArray(entry.files) &&
            entry.files.some((f) => isVtFileEntry(f) && CODE_FILE_EXT_PATTERN.test(f.path))))
    );
  }
  if (Array.isArray(value.files) && value.files.length > 0) {
    const hasCodeFile = value.files.some(
      (f) => isVtFileEntry(f) && CODE_FILE_EXT_PATTERN.test(f.path)
    );
    if (!hasCodeFile) return false;
    const explicitVtMarker =
      value.source === 'val-town' ||
      value.format === 'vt-export' ||
      typeof value.valId === 'string' ||
      (typeof value.projectId === 'string' && typeof value.branchId === 'string');
    const denoOrValTownContent =
      typeof value.name === 'string' &&
      value.files.some(
        (f) =>
          isVtFileEntry(f) &&
          CODE_FILE_EXT_PATTERN.test(f.path) &&
          /\bDeno\.serve\b|esm\.town|val\.town/u.test(f.content)
      );
    return explicitVtMarker || denoOrValTownContent;
  }
  return false;
}

function withEnvHeader(
  code: string,
  envPlaceholders: ReadonlyArray<string>,
  schedule?: string
): string {
  const headerLines: string[] = [];
  const safeKeys = envPlaceholders.filter((k) => VALID_ENV_KEY_PATTERN.test(k));
  if (safeKeys.length > 0) {
    headerLines.push(
      `// Val Town env placeholders (configure in Lingua Environment panel; live secrets are never imported): ${safeKeys.join(', ')}`
    );
  }
  if (schedule) {
    const safeSchedule = sanitizeSingleLineText(schedule);
    if (safeSchedule.length > 0) {
      headerLines.push(`// Original Val Town schedule: ${safeSchedule}`);
    }
  }
  if (headerLines.length === 0) return code;
  return `${headerLines.join('\n')}\n\n${code}`;
}

interface RawExtractedVal {
  name: string;
  pathHint: string;
  code: string;
  type?: unknown;
  schedule?: string;
  record: Record<string, unknown>;
}

function pushApiV2Entry(entry: Record<string, unknown>, out: RawExtractedVal[]): void {
  const entryName = String(entry.name);
  const schedule = asNonEmptyString(entry.schedule ?? entry.interval) ?? undefined;
  if (typeof entry.code === 'string') {
    out.push({
      name: entryName,
      pathHint: entryName,
      code: entry.code,
      type: entry.type,
      schedule,
      record: entry,
    });
    return;
  }
  if (Array.isArray(entry.files)) {
    for (const file of entry.files) {
      if (!isVtFileEntry(file) || !CODE_FILE_EXT_PATTERN.test(file.path)) continue;
      out.push({
        name: `${entryName}/${file.path}`,
        pathHint: file.path,
        code: file.content,
        type: file.type ?? entry.type,
        schedule,
        record: entry,
      });
    }
  }
}

function extractRawItems(parsed: unknown): {
  format: 'api-v2' | 'vt-export';
  items: RawExtractedVal[];
  rootRecord: Record<string, unknown> | null;
} | null {
  if (Array.isArray(parsed)) {
    const valItems = parsed.filter(
      (entry): entry is Record<string, unknown> => isRecord(entry) && isApiV2ValObject(entry)
    );
    if (valItems.length === 0) return null;
    const items: RawExtractedVal[] = [];
    for (const entry of valItems) pushApiV2Entry(entry, items);
    return items.length > 0 ? { format: 'api-v2', rootRecord: null, items } : null;
  }

  if (!isRecord(parsed)) return null;

  // API v2 paginated list: `{ data: [ ...vals ] }`
  if (Array.isArray(parsed.data)) {
    const valItems = parsed.data.filter(
      (entry): entry is Record<string, unknown> => isRecord(entry) && isApiV2ValObject(entry)
    );
    if (valItems.length > 0) {
      const items: RawExtractedVal[] = [];
      for (const entry of valItems) pushApiV2Entry(entry, items);
      if (items.length > 0) {
        return { format: 'api-v2', rootRecord: parsed, items };
      }
    }
  }

  // Single API v2 val object (either `code` or `files[]`)
  if (isApiV2ValObject(parsed)) {
    const items: RawExtractedVal[] = [];
    pushApiV2Entry(parsed, items);
    if (items.length > 0) {
      return { format: 'api-v2', rootRecord: parsed, items };
    }
  }

  // Local `vt` export archive: `{ vals: [...] }` or `{ name?, files: [{ path, content }] }`
  if (isVtExportObject(parsed)) {
    const items: RawExtractedVal[] = [];

    if (Array.isArray(parsed.vals)) {
      for (const entry of parsed.vals) {
        if (!isRecord(entry)) continue;
        const entryName = asNonEmptyString(entry.name) ?? 'val';
        const schedule = asNonEmptyString(entry.schedule ?? entry.interval) ?? undefined;
        if (typeof entry.code === 'string') {
          items.push({
            name: entryName,
            pathHint: entryName,
            code: entry.code,
            type: entry.type,
            schedule,
            record: entry,
          });
        } else if (Array.isArray(entry.files)) {
          for (const file of entry.files) {
            if (!isVtFileEntry(file) || !CODE_FILE_EXT_PATTERN.test(file.path)) continue;
            items.push({
              name: `${entryName}/${file.path}`,
              pathHint: file.path,
              code: file.content,
              type: file.type ?? entry.type,
              schedule,
              record: entry,
            });
          }
        }
      }
    } else if (Array.isArray(parsed.files)) {
      const prefix = asNonEmptyString(parsed.name);
      const schedule = asNonEmptyString(parsed.schedule ?? parsed.interval) ?? undefined;
      for (const file of parsed.files) {
        if (!isVtFileEntry(file) || !CODE_FILE_EXT_PATTERN.test(file.path)) continue;
        items.push({
          name: prefix ? `${prefix}/${file.path}` : file.path,
          pathHint: file.path,
          code: file.content,
          type: file.type ?? parsed.type,
          schedule,
          record: parsed,
        });
      }
    }

    if (items.length > 0) {
      return { format: 'vt-export', rootRecord: parsed, items };
    }
  }

  return null;
}

export const valTownImporterAdapter: ImporterAdapter<
  ValTownImporterPreview,
  ValTownImporterResult
> = {
  id: 'val-town',
  titleKey: 'importPreview.importer.valTown.title',
  descriptionKey: 'importPreview.importer.valTown.description',

  detect(source: string): boolean {
    const trimmed = source.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
    if (utf8Encoder.encode(trimmed).byteLength > VAL_TOWN_MAX_SOURCE_BYTES) return false;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const extracted = extractRawItems(parsed);
      return (
        extracted !== null &&
        extracted.items.some((item) => item.code.trim().length > 0)
      );
    } catch {
      return false;
    }
  },

  preview(source: string): ImporterPreviewOutcome<ValTownImporterPreview> {
    const trimmed = source.trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: 'empty-input' };
    }
    if (utf8Encoder.encode(trimmed).byteLength > VAL_TOWN_MAX_SOURCE_BYTES) {
      return { ok: false, reason: 'unsupported-feature', detail: 'oversized' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, reason: 'malformed', detail: 'malformed-json' };
    }

    const extracted = extractRawItems(parsed);
    if (!extracted || extracted.items.length === 0) {
      return { ok: false, reason: 'unrecognized-format' };
    }

    const warnings = new Set<ImporterLossyWarning>();
    const rootEnvPlaceholders = new Set<string>();
    const allEnvPlaceholders = new Set<string>();
    const seenEnvRecords = new Set<Record<string, unknown>>();
    let strippedSecretCount = 0;

    if (extracted.rootRecord) {
      seenEnvRecords.add(extracted.rootRecord);
      strippedSecretCount += collectPayloadEnvKeys(extracted.rootRecord, rootEnvPlaceholders);
      for (const key of rootEnvPlaceholders) {
        allEnvPlaceholders.add(key);
      }
    }

    // Filter out empty code items before enforcing the val cap so leading empty entries
    // cannot push valid vals out of the import window.
    const nonEmptyItems = extracted.items.filter((item) => item.code.trim().length > 0);
    if (nonEmptyItems.length === 0) {
      return { ok: false, reason: 'malformed', detail: 'no-code-vals' };
    }

    const totalValsFound = nonEmptyItems.length;
    const boundedItems = nonEmptyItems.slice(0, VAL_TOWN_MAX_VALS);
    if (totalValsFound > VAL_TOWN_MAX_VALS) {
      warnings.add('val-town-truncated');
    }

    const usedFilenames = new Set<string>();
    const recordEnvCache = new Map<Record<string, unknown>, Set<string>>();
    const vals: ValTownParsedVal[] = [];

    for (const item of boundedItems) {
      const rawCode = item.code.replace(/\r\n|\r/gu, '\n');

      const perValEnv = new Set<string>(rootEnvPlaceholders);
      collectCodeEnvPlaceholders(rawCode, perValEnv);

      if (item.record !== extracted.rootRecord) {
        let cached = recordEnvCache.get(item.record);
        if (!cached) {
          cached = new Set<string>();
          if (!seenEnvRecords.has(item.record)) {
            seenEnvRecords.add(item.record);
            strippedSecretCount += collectPayloadEnvKeys(item.record, cached);
          }
          recordEnvCache.set(item.record, cached);
        }
        for (const key of cached) {
          perValEnv.add(key);
        }
      }
      for (const key of perValEnv) {
        allEnvPlaceholders.add(key);
      }

      const language = inferLanguage(item.pathHint, rawCode);
      const safeSchedule = item.schedule ? sanitizeSingleLineText(item.schedule) : undefined;
      const kind = inferKind(item.type, rawCode, Boolean(safeSchedule));
      if (kind === 'cron' || safeSchedule) {
        warnings.add('val-town-cron-schedule');
      }
      if (CLOUD_BINDING_PATTERN.test(rawCode)) {
        warnings.add('val-town-cloud-binding');
      }

      const envList = [...perValEnv].sort();
      const annotatedCode = withEnvHeader(rawCode, envList, safeSchedule);
      const filename = allocateUniqueFilename(
        sanitizeValFilename(item.name, language),
        usedFilenames
      );
      vals.push({
        name: item.name,
        filename,
        language,
        kind,
        code: annotatedCode,
        lineCount: annotatedCode.split('\n').length,
        envPlaceholders: envList,
        ...(safeSchedule ? { schedule: safeSchedule } : {}),
      });
    }

    if (strippedSecretCount > 0) {
      warnings.add('val-town-secrets-stripped');
    }
    if (allEnvPlaceholders.size > 0) {
      warnings.add('val-town-env-placeholders');
    }

    const warningList = [...warnings];
    return {
      ok: true,
      preview: {
        kind: 'val-town',
        format: extracted.format,
        vals,
        totalValsFound,
        envPlaceholders: [...allEnvPlaceholders].sort(),
        strippedSecretCount,
        warnings: warningList,
      },
      warnings: warningList,
    };
  },

  import(preview: ValTownImporterPreview): ValTownImporterResult {
    return {
      vals: preview.vals.map((val) => ({
        ...val,
        envPlaceholders: [...val.envPlaceholders],
      })),
      envPlaceholders: [...preview.envPlaceholders],
    };
  },
};
