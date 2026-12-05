/**
 * Read-only guard and relative-path rewriter for Desktop Local DuckDB when a
 * project or user directory is mounted into `allowed_directories`.
 *
 * DuckDB 1.4 checks `allowed_directories` lexically before expanding
 * `file_search_path`, so relative scans (`SELECT * FROM 'data/*.parquet'`,
 * `read_csv('events.csv')`) must be anchored to the mounted directory here.
 * At the same time:
 *   1. `COPY ... TO` is blocked unless it writes a generated `lingua_export_*`
 *      file inside the engine's private `filesDir`, keeping mounted folders
 *      strictly read-only.
 *   2. `ATTACH` (except `:memory:`), `EXPORT DATABASE` and `IMPORT DATABASE`
 *      are blocked while a folder is mounted.
 *   3. Every file/glob path targeting the mounted folder is returned so the
 *      engine can resolve symlinks (`realpath`) and block external escapes
 *      before DuckDB opens any file.
 */

import { isSqlLocalFileName } from './sqlLocal';

type TokenKind = 'word' | 'string' | 'ident' | 'dollar' | 'symbol';

interface SqlToken {
  kind: TokenKind;
  /** Uppercase keyword for `word`, unescaped string value for `string`/`dollar`, raw token otherwise. */
  value: string;
  start: number;
  end: number;
}

const FILE_READER_FUNCTIONS = new Set([
  'READ_PARQUET',
  'PARQUET_SCAN',
  'PARQUET_METADATA',
  'PARQUET_SCHEMA',
  'PARQUET_FILE_METADATA',
  'PARQUET_KV_METADATA',
  'READ_CSV',
  'READ_CSV_AUTO',
  'CSV_SNIFFER',
  'SNIFF_CSV',
  'READ_JSON',
  'READ_JSON_AUTO',
  'READ_JSON_OBJECTS',
  'READ_NDJSON',
  'READ_NDJSON_AUTO',
  'READ_NDJSON_OBJECTS',
  'READ_TEXT',
  'READ_BLOB',
  'GLOB',
]);

const DIRECT_FILE_KEYWORDS = new Set(['FROM', 'JOIN', 'DESCRIBE', 'SUMMARIZE']);
// `FROM` inside these calls separates arguments (`trim(BOTH '0' FROM '007')`); it never names a file.
const FROM_ARGUMENT_FUNCTIONS = new Set(['EXTRACT', 'TRIM', 'SUBSTRING', 'SUBSTR', 'OVERLAY']);
// Before these, a word names a table (`INSERT INTO trim (FROM 'x.csv')`), not a function.
const TABLE_NAME_PREFIXES = new Set(['INTO', 'TABLE', 'JOIN', 'FROM', 'UPDATE', 'AS', 'EXISTS']);
const QUERY_START_KEYWORDS = new Set(['SELECT', 'FROM', 'WITH', 'VALUES', 'TABLE']);
const FROM_CLAUSE_END_KEYWORDS = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'QUALIFY',
  'WINDOW',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'VALUES',
  'SET',
  'INTO',
  'RETURNING',
  'SAMPLE',
  'USING',
]);

const normalizeSlashes = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '');
const sqlLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;

function readQuotedLiteral(sql: string, quoteStart: number, backslashEscapes: boolean): { value: string; end: number } {
  const n = sql.length;
  let i = quoteStart + 1;
  let val = '';
  while (i < n) {
    const ch = sql[i]!;
    if (backslashEscapes && ch === '\\') {
      const next = sql[i + 1];
      if (next === undefined) {
        i += 1;
        break;
      }
      val += next;
      i += 2;
      continue;
    }
    if (ch === "'") {
      if (sql[i + 1] === "'") {
        val += "'";
        i += 2;
        continue;
      }
      i += 1;
      break;
    }
    val += ch;
    i += 1;
  }
  return { value: val, end: i };
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    // DuckDB prefixed string literals: E'...' (backslash escapes), B'...', X'...'.
    if ((ch === 'E' || ch === 'e' || ch === 'B' || ch === 'b' || ch === 'X' || ch === 'x') && sql[i + 1] === "'") {
      const start = i;
      const backslash = ch === 'E' || ch === 'e';
      const parsed = readQuotedLiteral(sql, i + 1, backslash);
      tokens.push({ kind: 'string', value: parsed.value, start, end: parsed.end });
      i = parsed.end;
      continue;
    }
    if (ch === "'") {
      const start = i;
      const parsed = readQuotedLiteral(sql, i, false);
      tokens.push({ kind: 'string', value: parsed.value, start, end: parsed.end });
      i = parsed.end;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      let val = '';
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        val += sql[i]!;
        i += 1;
      }
      tokens.push({ kind: 'ident', value: val, start, end: i });
      continue;
    }
    if (ch === '$') {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const start = i;
        const bodyStart = i + tag.length;
        const close = sql.indexOf(tag, bodyStart);
        if (close >= 0) {
          i = close + tag.length;
          tokens.push({ kind: 'dollar', value: sql.slice(bodyStart, close), start, end: i });
          continue;
        }
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i += 1;
      tokens.push({ kind: 'word', value: sql.slice(start, i).toUpperCase(), start, end: i });
      continue;
    }
    if ('(),[];:=.'.includes(ch)) {
      if (ch === ':' && sql[i + 1] === '=') {
        tokens.push({ kind: 'symbol', value: ':=', start: i, end: i + 2 });
        i += 2;
      } else {
        tokens.push({ kind: 'symbol', value: ch, start: i, end: i + 1 });
        i += 1;
      }
      continue;
    }
    i += 1;
  }

  return tokens;
}

function isAbsoluteOrScheme(raw: string): boolean {
  if (raw.startsWith('/') || raw.startsWith('\\')) return true;
  if (/^[A-Za-z]:[\\/]/.test(raw) || /^[A-Za-z]:$/.test(raw)) return true;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) return true;
  return false;
}

function assertNoParentTraversal(raw: string): void {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(raw)) {
    throw new Error('Permission Error: File path contains invalid control characters.');
  }
  const segments = raw.trim().split(/[\\/]/).filter((part) => part.length > 0);
  if (segments.some((part) => part === '..')) {
    throw new Error('Permission Error: File paths cannot contain parent traversal (..) segments.');
  }
}

function canonicalAbsoluteLiteral(raw: string): string {
  assertNoParentTraversal(raw);
  const trimmed = raw.trim().replaceAll('\\', '/');
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(trimmed);
  if (driveMatch) {
    const rest = (driveMatch[2] ?? '').split('/').filter((seg) => seg.length > 0 && seg !== '.');
    return rest.length > 0 ? `${driveMatch[1]}/${rest.join('/')}` : driveMatch[1]!;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  const parts = trimmed.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  return `/${parts.join('/')}`;
}

function isAllowedExportTarget(target: string, filesPrefix: string): boolean {
  try {
    const normalized = canonicalAbsoluteLiteral(target);
    const slash = normalized.lastIndexOf('/');
    if (slash <= 0) return false;
    const dir = normalized.slice(0, slash);
    const base = normalized.slice(slash + 1);
    return dir === filesPrefix && base.startsWith('lingua_export_') && isSqlLocalFileName(base);
  } catch {
    return false;
  }
}

function isInsidePrefix(candidate: string, prefix: string): boolean {
  const norm = normalizeSlashes(candidate);
  return norm === prefix || norm.startsWith(`${prefix}/`);
}

function resolveRelativeMountPath(raw: string, mountedPrefix: string): string {
  assertNoParentTraversal(raw);
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const segments = trimmed.split(/[\\/]/).filter((part) => part.length > 0 && part !== '.');
  if (segments.length === 0) return mountedPrefix;
  return `${mountedPrefix}/${segments.join('/')}`;
}

/** The function whose `FROM` only separates arguments, when the paren at `parenIndex` is its call; otherwise ''. */
function fromArgumentOwner(tokens: readonly SqlToken[], parenIndex: number): string {
  const owner = tokens[parenIndex - 1];
  if (owner?.kind !== 'word' || !FROM_ARGUMENT_FUNCTIONS.has(owner.value)) return '';
  const before = tokens[parenIndex - 2];
  if (before && ((before.kind === 'word' && TABLE_NAME_PREFIXES.has(before.value)) || (before.kind === 'symbol' && before.value === '.'))) return '';
  const first = tokens[parenIndex + 1];
  if (first?.kind === 'word' && QUERY_START_KEYWORDS.has(first.value)) return '';
  return owner.value;
}

export interface PreparedMountedSql {
  sql: string;
  /** Paths or glob patterns targeting the mounted folder that must pass symlink containment before execution. */
  referencedPaths: string[];
}

export function prepareMountedLocalSql(sql: string, mountedDir: string, filesDir: string): PreparedMountedSql {
  const mountedPrefix = normalizeSlashes(mountedDir);
  const filesPrefix = normalizeSlashes(filesDir);
  const tokens = tokenizeSql(sql);
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const referenced = new Set<string>();
  const handledTokenStarts = new Set<number>();

  // `rewrite: false` still validates the literal: a misread argument FROM costs a check, never a skipped one.
  const recordOrRewriteToken = (token: SqlToken, rewrite = true) => {
    if (handledTokenStarts.has(token.start)) return;
    handledTokenStarts.add(token.start);
    const raw = token.value;
    if (!raw.trim()) return;
    if (isAbsoluteOrScheme(raw)) {
      const canonical = canonicalAbsoluteLiteral(raw);
      if (!isInsidePrefix(canonical, filesPrefix)) {
        referenced.add(canonical);
      }
      return;
    }
    if (isSqlLocalFileName(raw.trim())) return;
    const resolved = resolveRelativeMountPath(raw, mountedPrefix);
    referenced.add(resolved);
    if (rewrite) replacements.push({ start: token.start, end: token.end, text: sqlLiteral(resolved) });
  };

  // Split into statements at top-level `;` to enforce write guards per statement.
  let stmtStart = 0;
  for (let idx = 0; idx <= tokens.length; idx += 1) {
    const isEnd = idx === tokens.length || (tokens[idx]!.kind === 'symbol' && tokens[idx]!.value === ';');
    if (!isEnd) continue;
    const stmt = tokens.slice(stmtStart, idx);
    stmtStart = idx + 1;
    if (stmt.length === 0) continue;

    let depth = 0;
    for (let j = 0; j < stmt.length; j += 1) {
      const tok = stmt[j]!;
      if (tok.kind === 'symbol' && tok.value === '(') {
        depth += 1;
        continue;
      }
      if (tok.kind === 'symbol' && tok.value === ')') {
        depth = Math.max(0, depth - 1);
        continue;
      }
      const name = tok.kind === 'word' || tok.kind === 'ident' ? tok.value.toUpperCase() : '';
      if (name === 'IMPORT_DATABASE' || name === 'EXPORT_DATABASE') {
        throw new Error('Permission Error: EXPORT DATABASE and IMPORT DATABASE are disabled while a folder is mounted.');
      }
      if (depth !== 0 || tok.kind !== 'word') continue;

      if ((tok.value === 'EXPORT' || tok.value === 'IMPORT') && stmt[j + 1]?.kind === 'word' && stmt[j + 1]?.value === 'DATABASE') {
        throw new Error('Permission Error: EXPORT DATABASE and IMPORT DATABASE are disabled while a folder is mounted.');
      }
      if (tok.value === 'ATTACH') {
        const target = stmt.slice(j + 1).find((item) => item.kind === 'string' || item.kind === 'dollar');
        if (!target || target.value.trim().toLowerCase() !== ':memory:') {
          throw new Error('Permission Error: Attached database files are disabled in Local SQL while a folder is mounted. Open .duckdb files as a connection instead.');
        }
      }
      if (tok.value === 'COPY') {
        let copyDepth = 0;
        let toIndex = -1;
        for (let k = j + 1; k < stmt.length; k += 1) {
          const inner = stmt[k]!;
          if (inner.kind === 'symbol' && inner.value === '(') copyDepth += 1;
          else if (inner.kind === 'symbol' && inner.value === ')') copyDepth = Math.max(0, copyDepth - 1);
          else if (copyDepth === 0 && inner.kind === 'word' && inner.value === 'TO') {
            toIndex = k;
            break;
          } else if (copyDepth === 0 && inner.kind === 'word' && inner.value === 'FROM') {
            break;
          }
        }
        if (toIndex >= 0) {
          const targetTok = stmt[toIndex + 1];
          if (!targetTok || targetTok.kind !== 'string' || !isAllowedExportTarget(targetTok.value, filesPrefix)) {
            throw new Error('Permission Error: Mounted folders are read-only in Local SQL. Use Export to save results.');
          }
        }
      }
    }
  }

  // Track `FROM` clause depth Stack so comma-separated table items (`FROM 'a.parquet', 'b.parquet'`) are all rewritten.
  const fromDepths: number[] = [];
  const parenOwners: string[] = [];
  let parenDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const next = tokens[i + 1];

    if (tok.kind === 'symbol') {
      if (tok.value === '(') {
        parenDepth += 1;
        parenOwners.push(fromArgumentOwner(tokens, i));
      } else if (tok.value === ')') {
        parenOwners.pop();
        while (fromDepths.length > 0 && fromDepths[fromDepths.length - 1]! >= parenDepth) {
          fromDepths.pop();
        }
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (tok.value === ';') {
        fromDepths.length = 0;
        parenOwners.length = 0;
        parenDepth = 0;
      } else if (tok.value === ',' && fromDepths.length > 0 && fromDepths[fromDepths.length - 1] === parenDepth) {
        let k = i + 1;
        while (k < tokens.length && tokens[k]!.kind === 'symbol' && tokens[k]!.value === '(') k += 1;
        const candidate = tokens[k];
        if (candidate && (candidate.kind === 'string' || candidate.kind === 'dollar')) {
          recordOrRewriteToken(candidate);
        }
      }
      continue;
    }

    if (tok.kind === 'word' && FROM_CLAUSE_END_KEYWORDS.has(tok.value)) {
      if (fromDepths.length > 0 && fromDepths[fromDepths.length - 1] === parenDepth) {
        fromDepths.pop();
      }
    }

    if (tok.kind === 'word' && tok.value === 'FROM' && parenOwners[parenDepth - 1]) {
      let k = i + 1;
      while (k < tokens.length && tokens[k]!.kind === 'symbol' && tokens[k]!.value === '(') k += 1;
      const candidate = tokens[k];
      if (candidate && (candidate.kind === 'string' || candidate.kind === 'dollar')) recordOrRewriteToken(candidate, false);
      continue;
    }
    if (tok.kind === 'word' && DIRECT_FILE_KEYWORDS.has(tok.value)) {
      if (tok.value === 'FROM') {
        if (fromDepths[fromDepths.length - 1] !== parenDepth) fromDepths.push(parenDepth);
      }
      let k = i + 1;
      while (k < tokens.length && tokens[k]!.kind === 'symbol' && tokens[k]!.value === '(') k += 1;
      const candidate = tokens[k];
      if (candidate && (candidate.kind === 'string' || candidate.kind === 'dollar')) {
        recordOrRewriteToken(candidate);
        continue;
      }
    }

    if (tok.kind === 'word' && FILE_READER_FUNCTIONS.has(tok.value) && next?.kind === 'symbol' && next.value === '(') {
      let depth = 1;
      let bracketDepth = 0;
      const argTokens: SqlToken[] = [];
      let j = i + 2;
      while (j < tokens.length && depth > 0) {
        const cur = tokens[j]!;
        if (cur.kind === 'symbol' && cur.value === '(') depth += 1;
        else if (cur.kind === 'symbol' && cur.value === ')') {
          depth -= 1;
          if (depth === 0) break;
        } else if (cur.kind === 'symbol' && cur.value === '[') {
          bracketDepth += 1;
        } else if (cur.kind === 'symbol' && cur.value === ']') {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (depth === 1 && bracketDepth === 0 && cur.kind === 'symbol' && cur.value === ',') {
          break;
        }
        argTokens.push(cur);
        j += 1;
      }

      if (argTokens.length === 1 && (argTokens[0]!.kind === 'string' || argTokens[0]!.kind === 'dollar')) {
        recordOrRewriteToken(argTokens[0]!);
        continue;
      }

      const isBracketList =
        argTokens.length >= 2 &&
        argTokens[0]!.kind === 'symbol' &&
        argTokens[0]!.value === '[' &&
        argTokens[argTokens.length - 1]!.kind === 'symbol' &&
        argTokens[argTokens.length - 1]!.value === ']';
      const isListValueCall =
        argTokens.length >= 3 &&
        argTokens[0]!.kind === 'word' &&
        argTokens[0]!.value === 'LIST_VALUE' &&
        argTokens[1]!.kind === 'symbol' &&
        argTokens[1]!.value === '(' &&
        argTokens[argTokens.length - 1]!.kind === 'symbol' &&
        argTokens[argTokens.length - 1]!.value === ')';

      const inner = isBracketList ? argTokens.slice(1, -1) : isListValueCall ? argTokens.slice(2, -1) : null;
      if (
        inner &&
        inner.length > 0 &&
        inner.every((item) => item.kind === 'string' || item.kind === 'dollar' || (item.kind === 'symbol' && item.value === ','))
      ) {
        for (const item of inner) {
          if (item.kind === 'string' || item.kind === 'dollar') recordOrRewriteToken(item);
        }
        continue;
      }

      throw new Error('Permission Error: File reader paths must be string literals when a folder is mounted.');
    }
  }

  if (replacements.length === 0) {
    return { sql, referencedPaths: [...referenced] };
  }

  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  let rewritten = sql;
  for (const edit of sorted) {
    rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
  }
  return { sql: rewritten, referencedPaths: [...referenced] };
}
