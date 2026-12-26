/**
 * Val Town importer (`val-town`).
 *
 * Converts Val Town API v2 JSON exports (single val with `code` or `files`,
 * `{ data: [...] }` list response, or bare array of vals) and local `vt` CLI
 * export payloads (`{ vals: [...] }`, `{ name, files: [...] }`, or
 * `{ files: [...] }`) into Lingua editor tabs or an HTTP val Deno project.
 *
 * Security / privacy posture:
 * - 100% offline in the renderer; zero network requests.
 * - Live secret values from `env` / `envVars` / `secrets` maps in exports are
 *   NEVER imported into code or preview state. Only validated variable names
 *   survive as empty placeholders, with a lossy warning surfaced to the user.
 */

import type { ImporterAdapter, ImporterLossyWarning, ImporterPreviewOutcome } from './types';

export const VAL_TOWN_MAX_SOURCE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const VAL_TOWN_MAX_VALS = 20;

type ValTownValKind = 'http' | 'cron' | 'email' | 'script';

export interface ValTownParsedVal {
  readonly name: string;
  readonly filename: string;
  readonly relativePath: string;
  readonly language: 'typescript' | 'javascript';
  readonly kind: ValTownValKind;
  readonly code: string;
  readonly rawCode: string;
  readonly lineCount: number;
  readonly envPlaceholders: ReadonlyArray<string>;
  readonly sourceRecordIndex: number;
  readonly hasExplicitFileHttpType: boolean;
  readonly hasDefaultExport: boolean;
  readonly hasHttpHandlerSignature: boolean;
  readonly usesDirectServe: boolean;
  readonly usesOutboundNet: boolean;
  readonly esmTownImports: ReadonlyArray<string>;
  readonly schedule?: string;
}

export interface ValTownImporterPreview {
  readonly kind: 'val-town';
  readonly format: 'api-v2' | 'vt-export';
  readonly vals: ReadonlyArray<ValTownParsedVal>;
  readonly totalValsFound: number;
  readonly envPlaceholders: ReadonlyArray<string>;
  readonly esmTownImports: ReadonlyArray<string>;
  readonly omittedFilesByRecord: Readonly<Record<number, ReadonlyArray<string>>>;
  readonly strippedSecretCount: number;
  readonly warnings: ReadonlyArray<ImporterLossyWarning>;
}

export interface ValTownImporterResult {
  readonly vals: ReadonlyArray<ValTownParsedVal>;
  readonly envPlaceholders: ReadonlyArray<string>;
}

export const VALID_VAL_TOWN_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const STRICT_UPPER_ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/u;
const VAL_TOWN_TYPES = new Set([
  'http',
  'http-val',
  'cron',
  'interval',
  'email',
  'script',
  'rpc',
  'express',
]);
const VAL_TOWN_PRIVACIES = new Set(['public', 'unlisted', 'private']);
const CODE_FILE_EXT_PATTERN = /\.(?:ts|tsx|mts|js|jsx|mjs)$/iu;
const JSX_IMPORT_SOURCE_PATTERN = /@jsxImportSource\b/u;
const ENV_REF_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly prefix: string;
  readonly suffix?: string;
}> = [
  {
    pattern: /\bDeno\.env\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)/gu,
    prefix: 'Deno.env.get(',
    suffix: ')',
  },
  {
    pattern: /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/gu,
    prefix: 'process.env.',
  },
  {
    pattern: /\bprocess\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/gu,
    prefix: 'process.env[',
    suffix: ']',
  },
];
export const WINDOWS_RESERVED_SEGMENT_PATTERN =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const CLOUD_BINDING_PATTERN =
  /(?:esm\.town\/v\/std\/(?:sqlite|blob|email)|@std\/(?:sqlite|blob|email)|val\.town\/v\/std\/(?:sqlite|blob|email)|\bsqlite\.execute\s*\(|\bblob\.getJSON\s*\(|\bemail\s*\(\s*\{)/u;
const DENO_ENV_ACCESS_PATTERN = /\b(?:Deno|process)\.env\b/u;
const DENO_NET_API_PATTERN =
  /\bnew\s+WebSocket\s*\(|\bDeno\.(?:connect|connectTls|resolveDns|createHttpClient)\s*\(/u;
const FETCH_CALL_PATTERN = /(?:(?<![.\w$])|(?<![.\w$])(?:globalThis|window|self)\.)fetch\s*\(/gu;
const DIRECT_SERVE_PATTERN = /\bDeno\.(?:serve|listen|listenTls)\s*\(/u;
const DEFAULT_EXPORT_PATTERN = /\bexport\s+default\b|\bexport\s*\{[^}]*\bas\s+default\b/u;
const HTTP_FUNC_OR_ARROW_HANDLER_PATTERN =
  /\bexport\s+default\s+(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(\s*[A-Za-z_$][\w$]*\s*:\s*Request\b|\bexport\s+default\s+(?:async\s+)?\(\s*[A-Za-z_$][\w$]*\s*:\s*Request\b[^)]*\)\s*(?::\s*[^=]+)?=>|\bexport\s+default\s+[A-Za-z_$][\w$]*\.fetch\b/u;

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
  'export',
  'default',
  'extends',
  'instanceof',
]);

interface ScannedStringToken {
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

export interface StrippedJsSource {
  readonly withoutComments: string;
  readonly withoutCommentsOrStrings: string;
  readonly stringTokens: ReadonlyArray<ScannedStringToken>;
}

const utf8Encoder = new TextEncoder();

/**
 * Single-pass, ReDoS-free JS/TS comment, string, template, and regex stripper.
 * Single/double strings stop at unescaped newlines so JSX text apostrophes
 * (e.g. `<p>Don't</p>`) cannot swallow following lines; same-line JSX text
 * after an apostrophe remains a best-effort limitation.
 */
export function stripValTownJsCommentsAndStrings(source: string): StrippedJsSource {
  const len = source.length;
  const noComments: string[] = [];
  const noStrings: string[] = [];
  const stringTokens: ScannedStringToken[] = [];

  type TemplateFrame = {
    start: number;
    hasInterpolation: boolean;
    valueChars: string[];
    braceDepth: number;
  };
  const templateStack: TemplateFrame[] = [];
  let inTemplate = false;
  let lastTokenKind: 'operator' | 'value' = 'operator';
  let i = 0;

  while (i < len) {
    const ch = source[i]!;

    if (inTemplate) {
      const top = templateStack[templateStack.length - 1]!;
      if (ch === '\\' && i + 1 < len) {
        const next = source[i + 1]!;
        noComments.push(ch, next);
        noStrings.push(' ', next === '\n' ? '\n' : ' ');
        top.valueChars.push(next);
        i += 2;
        continue;
      }
      if (ch === '`') {
        noComments.push('`');
        noStrings.push(' ');
        templateStack.pop();
        if (!top.hasInterpolation) {
          stringTokens.push({
            start: top.start,
            end: i + 1,
            value: top.valueChars.join(''),
          });
        }
        inTemplate = false;
        lastTokenKind = 'value';
        i += 1;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        noComments.push('$', '{');
        noStrings.push(' ', ' ');
        top.hasInterpolation = true;
        top.braceDepth = 1;
        inTemplate = false;
        lastTokenKind = 'operator';
        i += 2;
        continue;
      }
      noComments.push(ch);
      noStrings.push(ch === '\n' ? '\n' : ' ');
      top.valueChars.push(ch);
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      while (i < len && source[i] !== '\n') {
        noComments.push(' ');
        noStrings.push(' ');
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      noComments.push(' ', ' ');
      noStrings.push(' ', ' ');
      i += 2;
      while (i < len) {
        const cur = source[i]!;
        if (cur === '*' && source[i + 1] === '/') {
          noComments.push(' ', ' ');
          noStrings.push(' ', ' ');
          i += 2;
          break;
        }
        const replacement = cur === '\n' ? '\n' : ' ';
        noComments.push(replacement);
        noStrings.push(replacement);
        i += 1;
      }
      continue;
    }

    // Single or double quoted string (terminates at unescaped newline)
    if (ch === "'" || ch === '"') {
      const start = i;
      const quote = ch;
      const valueChars: string[] = [];
      noComments.push(ch);
      noStrings.push(' ');
      i += 1;
      let closed = false;
      while (i < len) {
        const cur = source[i]!;
        if (cur === '\n' || cur === '\r') {
          break;
        }
        if (cur === '\\' && i + 1 < len) {
          const next = source[i + 1]!;
          noComments.push(cur, next);
          noStrings.push(' ', next === '\n' ? '\n' : ' ');
          valueChars.push(next);
          i += 2;
          continue;
        }
        noComments.push(cur);
        noStrings.push(' ');
        i += 1;
        if (cur === quote) {
          closed = true;
          break;
        }
        valueChars.push(cur);
      }
      if (closed) {
        stringTokens.push({ start, end: i, value: valueChars.join('') });
        lastTokenKind = 'value';
      } else {
        lastTokenKind = 'operator';
      }
      continue;
    }

    // Template literal start
    if (ch === '`') {
      noComments.push('`');
      noStrings.push(' ');
      templateStack.push({
        start: i,
        hasInterpolation: false,
        valueChars: [],
        braceDepth: 0,
      });
      inTemplate = true;
      i += 1;
      continue;
    }

    // Regex literal vs division operator (never treat JSX `</`, `< /tag>`, or `} />` as a regex start)
    if (ch === '/') {
      let prevNonSpace = i - 1;
      while (
        prevNonSpace >= 0 &&
        (source[prevNonSpace] === ' ' || source[prevNonSpace] === '\t')
      ) {
        prevNonSpace -= 1;
      }
      const prevNonSpaceChar = prevNonSpace >= 0 ? source[prevNonSpace] : '';
      const isSelfClosingJsx =
        source[i + 1] === '>' && (prevNonSpaceChar === '}' || prevNonSpaceChar === '>');
      const isClosingJsx =
        (i > 0 && source[i - 1] === '<') ||
        (prevNonSpaceChar === '<' &&
          /^[ \t]*(?:[A-Za-z_$][\w$.:-]*[ \t]*)?>/u.test(source.slice(i + 1)));
      if (lastTokenKind === 'operator' && !isSelfClosingJsx && !isClosingJsx) {
        noComments.push('/');
        noStrings.push(' ');
        i += 1;
        let inClass = false;
        let closed = false;
        while (i < len) {
          const cur = source[i]!;
          if (cur === '\n' || cur === '\r') break;
          if (cur === '\\' && i + 1 < len && source[i + 1] !== '\n' && source[i + 1] !== '\r') {
            noComments.push(cur, source[i + 1]!);
            noStrings.push(' ', ' ');
            i += 2;
            continue;
          }
          noComments.push(cur);
          noStrings.push(' ');
          i += 1;
          if (cur === '[' && !inClass) {
            inClass = true;
          } else if (cur === ']' && inClass) {
            inClass = false;
          } else if (cur === '/' && !inClass) {
            closed = true;
            break;
          }
        }
        if (closed) {
          while (i < len && /[a-zA-Z]/u.test(source[i]!)) {
            noComments.push(source[i]!);
            noStrings.push(' ');
            i += 1;
          }
          lastTokenKind = 'value';
        } else {
          lastTokenKind = 'operator';
        }
        continue;
      }
      noComments.push('/');
      noStrings.push('/');
      lastTokenKind = 'operator';
      i += 1;
      continue;
    }

    // Template interpolation brace tracking
    if (templateStack.length > 0 && (ch === '{' || ch === '}')) {
      const top = templateStack[templateStack.length - 1]!;
      if (ch === '{') {
        top.braceDepth += 1;
        noComments.push('{');
        noStrings.push('{');
        lastTokenKind = 'operator';
        i += 1;
        continue;
      }
      top.braceDepth -= 1;
      if (top.braceDepth === 0) {
        noComments.push('}');
        noStrings.push(' ');
        inTemplate = true;
        i += 1;
        continue;
      }
      noComments.push('}');
      noStrings.push('}');
      lastTokenKind = 'operator';
      i += 1;
      continue;
    }

    // Identifiers and keywords
    if (/[A-Za-z_$]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/u.test(source[i]!)) {
        i += 1;
      }
      const word = source.slice(start, i);
      noComments.push(word);
      noStrings.push(word);
      lastTokenKind = REGEX_PRECEDING_KEYWORDS.has(word) ? 'operator' : 'value';
      continue;
    }

    // Numbers
    if (/[0-9]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z._]/u.test(source[i]!)) {
        i += 1;
      }
      const num = source.slice(start, i);
      noComments.push(num);
      noStrings.push(num);
      lastTokenKind = 'value';
      continue;
    }

    // Whitespace preserves previous token kind
    if (/\s/u.test(ch)) {
      noComments.push(ch);
      noStrings.push(ch);
      i += 1;
      continue;
    }

    // Increment / decrement preserve token kind when postfix
    if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-')) {
      noComments.push(ch, ch);
      noStrings.push(ch, ch);
      i += 2;
      continue;
    }

    noComments.push(ch);
    noStrings.push(ch);
    if (ch === ')' || ch === ']') {
      lastTokenKind = 'value';
    } else {
      lastTokenKind = 'operator';
    }
    i += 1;
  }

  return {
    withoutComments: noComments.join(''),
    withoutCommentsOrStrings: noStrings.join(''),
    stringTokens,
  };
}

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

function isHttpType(rawType: unknown): boolean {
  if (typeof rawType !== 'string') return false;
  const lower = rawType.toLowerCase();
  return lower === 'http' || lower === 'http-val' || lower === 'express';
}

function defaultExtensionForCode(language: 'typescript' | 'javascript', rawCode: string): string {
  if (JSX_IMPORT_SOURCE_PATTERN.test(rawCode)) {
    return language === 'javascript' ? '.jsx' : '.tsx';
  }
  return language === 'javascript' ? '.js' : '.ts';
}

function sanitizePathSegment(rawSegment: string): string | null {
  const trimmed = rawSegment.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return null;
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^-+/gu, '')
    .replace(/[-. ]+$/gu, '');
  if (cleaned.length === 0 || /^\.+$/u.test(cleaned)) return null;
  if (WINDOWS_RESERVED_SEGMENT_PATTERN.test(cleaned)) {
    return `_${cleaned}`;
  }
  return cleaned;
}

function sanitizeValFilename(rawName: string, language: 'typescript' | 'javascript'): string {
  const leaf = rawName
    .trim()
    .replace(/^@[^/]+\//u, '')
    .replace(/^.*[\\/]/u, '');
  const base = sanitizePathSegment(leaf) ?? 'val';
  const ext = language === 'javascript' ? '.js' : '.ts';
  if (CODE_FILE_EXT_PATTERN.test(base)) {
    return base;
  }
  return `${base}${ext}`;
}

function sanitizeValRelativePath(
  rawPath: string,
  language: 'typescript' | 'javascript',
  rawCode: string
): string {
  const normalized = rawPath
    .trim()
    .replace(/^@[^/]+\//u, '')
    .replace(/\\/gu, '/');
  const rawSegments = normalized.split('/');
  const cleanSegments: string[] = [];

  for (const seg of rawSegments) {
    const cleaned = sanitizePathSegment(seg);
    if (!cleaned) continue;
    cleanSegments.push(cleaned);
  }

  if (cleanSegments.length === 0) {
    cleanSegments.push('val');
  }

  const lastIndex = cleanSegments.length - 1;
  const lastSegment = cleanSegments[lastIndex]!;
  if (!CODE_FILE_EXT_PATTERN.test(lastSegment)) {
    cleanSegments[lastIndex] = `${lastSegment}${defaultExtensionForCode(language, rawCode)}`;
  }

  return cleanSegments.join('/');
}

function allocateUniquePath(basePath: string, used: Set<string>): string {
  const lower = basePath.toLowerCase();
  if (!used.has(lower)) {
    used.add(lower);
    return basePath;
  }
  const slashIdx = basePath.lastIndexOf('/');
  const dir = slashIdx >= 0 ? basePath.slice(0, slashIdx + 1) : '';
  const leaf = slashIdx >= 0 ? basePath.slice(slashIdx + 1) : basePath;
  const extMatch = leaf.match(/(\.[^.]+)$/u);
  const ext = extMatch?.[1] ?? '';
  const stem = ext ? leaf.slice(0, -ext.length) : leaf;
  let suffix = 2;
  while (used.has(`${dir}${stem}-${suffix}${ext}`.toLowerCase())) {
    suffix += 1;
  }
  const unique = `${dir}${stem}-${suffix}${ext}`;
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

function hasDefaultExportFetchObject(codeWithoutCommentsOrStrings: string): boolean {
  const pattern = /\bexport\s+default\s*\{/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(codeWithoutCommentsOrStrings)) !== null) {
    const braceStart = match.index + match[0].length - 1;
    let depth = 0;
    let bodyStart = braceStart + 1;
    let bodyEnd = -1;
    for (let idx = braceStart; idx < codeWithoutCommentsOrStrings.length; idx += 1) {
      const ch = codeWithoutCommentsOrStrings[idx];
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          bodyEnd = idx;
          break;
        }
      }
    }
    const body =
      bodyEnd > bodyStart
        ? codeWithoutCommentsOrStrings.slice(bodyStart, bodyEnd)
        : codeWithoutCommentsOrStrings.slice(bodyStart);
    if (/(?:^|[,;\s])(?:async\s+)?fetch\s*(?:\(|:)/u.test(body)) {
      return true;
    }
  }
  return false;
}

function hasOutboundFetchCall(codeWithoutCommentsOrStrings: string): boolean {
  FETCH_CALL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FETCH_CALL_PATTERN.exec(codeWithoutCommentsOrStrings)) !== null) {
    const prefixStart = Math.max(0, match.index - 24);
    const before = codeWithoutCommentsOrStrings.slice(prefixStart, match.index);
    if (/\bfunction\s*$/u.test(before)) {
      continue;
    }

    // Balance parentheses from `(` to distinguish `fetch(...)` calls from
    // object/class method definitions like `{ fetch(req: Request) { ... } }`.
    const openParen = match.index + match[0].length - 1;
    let depth = 0;
    let closeParen = -1;
    for (let idx = openParen; idx < codeWithoutCommentsOrStrings.length; idx += 1) {
      const ch = codeWithoutCommentsOrStrings[idx];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          closeParen = idx;
          break;
        }
      }
    }
    if (closeParen !== -1) {
      const after = codeWithoutCommentsOrStrings.slice(closeParen + 1, closeParen + 120);
      if (/^\s*(?::\s*[^={;]+)?\{/u.test(after)) {
        continue;
      }
    }
    return true;
  }
  return false;
}

function collectEsmTownImports(stripped: StrippedJsSource, target: Set<string>): void {
  const { withoutCommentsOrStrings, stringTokens } = stripped;
  for (const token of stringTokens) {
    if (!/^https?:\/\//iu.test(token.value)) continue;
    let parsed: URL;
    try {
      parsed = new URL(token.value);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'esm.town' && host !== 'www.esm.town') continue;

    const contextStart = Math.max(0, token.start - 512);
    const before = withoutCommentsOrStrings.slice(contextStart, token.start);
    const isDynamicImport = /\bimport\s*\(\s*$/u.test(before);
    const isSideEffectImport = /\bimport\s*$/u.test(before);
    const isStaticFrom = /\b(?:import|export)\b[^;]*\bfrom\s*$/u.test(before);
    if (!isDynamicImport && !isSideEffectImport && !isStaticFrom) continue;

    target.add(`${parsed.origin}${parsed.pathname}`);
  }
}

function inferKind(
  rawType: unknown,
  hasSchedule: boolean,
  usesDirectServe: boolean,
  hasHttpHandlerSignature: boolean
): ValTownValKind {
  if (typeof rawType === 'string') {
    const lower = rawType.toLowerCase();
    if (lower === 'http' || lower === 'http-val' || lower === 'express') return 'http';
    if (lower === 'cron' || lower === 'interval') return 'cron';
    if (lower === 'email') return 'email';
    if (lower === 'script' || lower === 'rpc') return 'script';
  }
  if (hasSchedule) return 'cron';
  if (usesDirectServe || hasHttpHandlerSignature) {
    return 'http';
  }
  return 'script';
}

function collectCodeEnvPlaceholders(stripped: StrippedJsSource, target: Set<string>): void {
  const { withoutComments, withoutCommentsOrStrings } = stripped;
  for (const { pattern, prefix, suffix } of ENV_REF_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(withoutComments)) !== null) {
      if (!withoutCommentsOrStrings.startsWith(prefix, match.index)) {
        continue;
      }
      if (
        suffix
          ? withoutCommentsOrStrings[match.index + match[0].length - 1] !== suffix
          : !withoutCommentsOrStrings.startsWith(match[0], match.index)
      ) {
        continue;
      }
      const key = match[1];
      if (key && key !== 'PORT' && VALID_VAL_TOWN_ENV_KEY_PATTERN.test(key)) {
        target.add(key);
      }
    }
  }
}

function collectPayloadEnvKeys(record: Record<string, unknown>, placeholders: Set<string>): number {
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
            if (VALID_VAL_TOWN_ENV_KEY_PATTERN.test(key)) {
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
          if (key && VALID_VAL_TOWN_ENV_KEY_PATTERN.test(key)) {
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
        if (VALID_VAL_TOWN_ENV_KEY_PATTERN.test(trimmedKey)) {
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
      (v) =>
        typeof v === 'string' && /(?:^https?:\/\/[^/]*(?:val\.town|val\.run)(?:\/|$))/iu.test(v)
    );
  const hasAuthor = isRecord(value.author) && typeof value.author.username === 'string';
  const hasValidType =
    typeof value.type === 'string' && VAL_TOWN_TYPES.has(value.type.toLowerCase());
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
  const safeKeys = envPlaceholders.filter((k) => VALID_VAL_TOWN_ENV_KEY_PATTERN.test(k));
  if (safeKeys.length > 0) {
    headerLines.push(
      `// Val Town env placeholders (live secrets are never imported; standalone desktop Deno tabs deny env access — pass --allow-env in a Deno project): ${safeKeys.join(', ')}`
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
  hasExplicitFileHttpType: boolean;
  schedule?: string;
  record: Record<string, unknown>;
  sourceRecordIndex: number;
}

function recordOmittedFile(
  omittedByRecord: Map<number, Set<string>>,
  recordIndex: number,
  rawPath: string
): void {
  const safe = sanitizeSingleLineText(rawPath);
  if (!safe) return;
  let set = omittedByRecord.get(recordIndex);
  if (!set) {
    set = new Set<string>();
    omittedByRecord.set(recordIndex, set);
  }
  set.add(safe);
}

function pushApiV2Entry(
  entry: Record<string, unknown>,
  sourceRecordIndex: number,
  out: RawExtractedVal[],
  omittedByRecord: Map<number, Set<string>>
): void {
  const entryName = String(entry.name);
  const schedule = asNonEmptyString(entry.schedule ?? entry.interval) ?? undefined;
  if (typeof entry.code === 'string') {
    out.push({
      name: entryName,
      pathHint: entryName,
      code: entry.code,
      type: entry.type,
      hasExplicitFileHttpType: false,
      schedule,
      record: entry,
      sourceRecordIndex,
    });
    return;
  }
  if (Array.isArray(entry.files)) {
    for (const file of entry.files) {
      if (!isVtFileEntry(file)) continue;
      if (!CODE_FILE_EXT_PATTERN.test(file.path)) {
        recordOmittedFile(omittedByRecord, sourceRecordIndex, file.path);
        continue;
      }
      out.push({
        name: `${entryName}/${file.path}`,
        pathHint: file.path,
        code: file.content,
        type: file.type ?? entry.type,
        hasExplicitFileHttpType: isHttpType(file.type),
        schedule,
        record: entry,
        sourceRecordIndex,
      });
    }
  }
}

function extractRawItems(parsed: unknown): {
  format: 'api-v2' | 'vt-export';
  items: RawExtractedVal[];
  rootRecord: Record<string, unknown> | null;
  omittedByRecord: Map<number, Set<string>>;
} | null {
  const omittedByRecord = new Map<number, Set<string>>();

  if (Array.isArray(parsed)) {
    const valItems = parsed.filter(
      (entry): entry is Record<string, unknown> => isRecord(entry) && isApiV2ValObject(entry)
    );
    if (valItems.length === 0) return null;
    const items: RawExtractedVal[] = [];
    for (let idx = 0; idx < valItems.length; idx += 1) {
      pushApiV2Entry(valItems[idx]!, idx, items, omittedByRecord);
    }
    return items.length > 0 ? { format: 'api-v2', rootRecord: null, items, omittedByRecord } : null;
  }

  if (!isRecord(parsed)) return null;

  // API v2 paginated list: `{ data: [ ...vals ] }`
  if (Array.isArray(parsed.data)) {
    const valItems = parsed.data.filter(
      (entry): entry is Record<string, unknown> => isRecord(entry) && isApiV2ValObject(entry)
    );
    if (valItems.length > 0) {
      const items: RawExtractedVal[] = [];
      for (let idx = 0; idx < valItems.length; idx += 1) {
        pushApiV2Entry(valItems[idx]!, idx, items, omittedByRecord);
      }
      if (items.length > 0) {
        return { format: 'api-v2', rootRecord: parsed, items, omittedByRecord };
      }
    }
  }

  // Single API v2 val object (either `code` or `files[]`)
  if (isApiV2ValObject(parsed)) {
    const items: RawExtractedVal[] = [];
    pushApiV2Entry(parsed, 0, items, omittedByRecord);
    if (items.length > 0) {
      return { format: 'api-v2', rootRecord: parsed, items, omittedByRecord };
    }
  }

  // Local `vt` export archive: `{ vals: [...] }` or `{ name?, files: [{ path, content }] }`
  if (isVtExportObject(parsed)) {
    const items: RawExtractedVal[] = [];

    if (Array.isArray(parsed.vals)) {
      let recordIndex = 0;
      for (const entry of parsed.vals) {
        if (!isRecord(entry)) continue;
        const currentIndex = recordIndex;
        recordIndex += 1;
        const entryName = asNonEmptyString(entry.name) ?? 'val';
        const schedule = asNonEmptyString(entry.schedule ?? entry.interval) ?? undefined;
        if (typeof entry.code === 'string') {
          items.push({
            name: entryName,
            pathHint: entryName,
            code: entry.code,
            type: entry.type,
            hasExplicitFileHttpType: false,
            schedule,
            record: entry,
            sourceRecordIndex: currentIndex,
          });
        } else if (Array.isArray(entry.files)) {
          for (const file of entry.files) {
            if (!isVtFileEntry(file)) continue;
            if (!CODE_FILE_EXT_PATTERN.test(file.path)) {
              recordOmittedFile(omittedByRecord, currentIndex, file.path);
              continue;
            }
            items.push({
              name: `${entryName}/${file.path}`,
              pathHint: file.path,
              code: file.content,
              type: file.type ?? entry.type,
              hasExplicitFileHttpType: isHttpType(file.type),
              schedule,
              record: entry,
              sourceRecordIndex: currentIndex,
            });
          }
        }
      }
    } else if (Array.isArray(parsed.files)) {
      const prefix = asNonEmptyString(parsed.name);
      const schedule = asNonEmptyString(parsed.schedule ?? parsed.interval) ?? undefined;
      for (const file of parsed.files) {
        if (!isVtFileEntry(file)) continue;
        if (!CODE_FILE_EXT_PATTERN.test(file.path)) {
          recordOmittedFile(omittedByRecord, 0, file.path);
          continue;
        }
        items.push({
          name: prefix ? `${prefix}/${file.path}` : file.path,
          pathHint: file.path,
          code: file.content,
          type: file.type ?? parsed.type,
          hasExplicitFileHttpType: isHttpType(file.type),
          schedule,
          record: parsed,
          sourceRecordIndex: 0,
        });
      }
    }

    if (items.length > 0) {
      return { format: 'vt-export', rootRecord: parsed, items, omittedByRecord };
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
      return extracted !== null && extracted.items.some((item) => item.code.trim().length > 0);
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
    const esmTownImportSet = new Set<string>();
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
      for (const dropped of nonEmptyItems.slice(VAL_TOWN_MAX_VALS)) {
        recordOmittedFile(
          extracted.omittedByRecord,
          dropped.sourceRecordIndex,
          dropped.pathHint || dropped.name
        );
      }
    }

    const usedFilenames = new Set<string>();
    const usedRelativePathsByRecord = new Map<number, Set<string>>();
    const recordEnvCache = new Map<Record<string, unknown>, Set<string>>();
    const vals: ValTownParsedVal[] = [];

    for (const item of boundedItems) {
      const rawCode = item.code.replace(/\r\n|\r/gu, '\n');
      const stripped = stripValTownJsCommentsAndStrings(rawCode);

      const perValEnv = new Set<string>(rootEnvPlaceholders);
      collectCodeEnvPlaceholders(stripped, perValEnv);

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

      const perValEsmImports = new Set<string>();
      collectEsmTownImports(stripped, perValEsmImports);
      for (const spec of perValEsmImports) {
        esmTownImportSet.add(spec);
      }

      const language = inferLanguage(item.pathHint, rawCode);
      const safeSchedule = item.schedule ? sanitizeSingleLineText(item.schedule) : undefined;
      const usesDirectServe = DIRECT_SERVE_PATTERN.test(stripped.withoutCommentsOrStrings);
      const usesOutboundNet =
        hasOutboundFetchCall(stripped.withoutCommentsOrStrings) ||
        DENO_NET_API_PATTERN.test(stripped.withoutCommentsOrStrings);
      const hasDefaultExport = DEFAULT_EXPORT_PATTERN.test(stripped.withoutCommentsOrStrings);
      const hasHttpHandlerSignature =
        HTTP_FUNC_OR_ARROW_HANDLER_PATTERN.test(stripped.withoutCommentsOrStrings) ||
        hasDefaultExportFetchObject(stripped.withoutCommentsOrStrings);
      const kind = inferKind(
        item.type,
        Boolean(safeSchedule),
        usesDirectServe,
        hasHttpHandlerSignature
      );

      if (kind === 'cron' || safeSchedule) {
        warnings.add('val-town-cron-schedule');
      }
      if (CLOUD_BINDING_PATTERN.test(stripped.withoutComments)) {
        warnings.add('val-town-cloud-binding');
      }
      if (usesOutboundNet) {
        warnings.add('val-town-deno-net');
      }
      if (DENO_ENV_ACCESS_PATTERN.test(stripped.withoutCommentsOrStrings)) {
        warnings.add('val-town-deno-env');
      }
      if (usesDirectServe || (kind === 'http' && hasDefaultExport)) {
        warnings.add('val-town-deno-serve');
      }

      const envList = [...perValEnv].sort();
      const annotatedCode = withEnvHeader(rawCode, envList, safeSchedule);
      const filename = allocateUniquePath(sanitizeValFilename(item.name, language), usedFilenames);

      let recordUsedPaths = usedRelativePathsByRecord.get(item.sourceRecordIndex);
      if (!recordUsedPaths) {
        recordUsedPaths = new Set<string>();
        usedRelativePathsByRecord.set(item.sourceRecordIndex, recordUsedPaths);
      }
      const relativePath = allocateUniquePath(
        sanitizeValRelativePath(item.pathHint, language, rawCode),
        recordUsedPaths
      );

      vals.push({
        name: item.name,
        filename,
        relativePath,
        language,
        kind,
        code: annotatedCode,
        rawCode,
        lineCount: annotatedCode.split('\n').length,
        envPlaceholders: envList,
        sourceRecordIndex: item.sourceRecordIndex,
        hasExplicitFileHttpType: item.hasExplicitFileHttpType,
        hasDefaultExport,
        hasHttpHandlerSignature,
        usesDirectServe,
        usesOutboundNet,
        esmTownImports: [...perValEsmImports].sort(),
        ...(safeSchedule ? { schedule: safeSchedule } : {}),
      });
    }

    if (esmTownImportSet.size > 0) {
      warnings.add('val-town-esm-town-imports');
    }
    if (strippedSecretCount > 0) {
      warnings.add('val-town-secrets-stripped');
    }
    if (allEnvPlaceholders.size > 0) {
      warnings.add('val-town-env-placeholders');
    }

    const omittedFilesByRecord: Record<number, ReadonlyArray<string>> = {};
    for (const [recordIndex, files] of extracted.omittedByRecord.entries()) {
      if (files.size > 0) {
        omittedFilesByRecord[recordIndex] = [...files].sort();
      }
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
        esmTownImports: [...esmTownImportSet].sort(),
        omittedFilesByRecord,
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
