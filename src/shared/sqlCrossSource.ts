/**
 * Declarative cross-source table function `remote('<connection>', 'SELECT ...')`
 * for Local DuckDB.
 *
 * Parses `remote(...)` table-function invocations in Local DuckDB SQL with a
 * full SQL lexer so comments, strings, dollar-quoted strings, and quoted
 * identifiers never false-match, validates each subquery with the target
 * engine's dialect-aware read-only classifier (`sqlStatements.ts`), resolves
 * target connections by id or unambiguous name, and rewrites each call into a
 * typed Local DuckDB subquery over a staged NDJSON buffer.
 */

import type { SqlEngineKind } from './sqlConnections';
import type { LocalCopyColumn } from './sqlCopyToLocal';
import { quoteSqlIdentifier } from './sqlQuote';
import {
  isDuckDbIdentifierChar,
  isDuckDbIdentifierStart,
  isDuckDbWhitespace,
  isWriteSqlStatementOn,
  matchDollarQuoteTag,
  splitSqlStatements,
  sqlCodeOnly,
} from './sqlStatements';

export const MAX_CROSS_SOURCE_CALLS = 8;
export const MAX_CROSS_SOURCE_ROWS = 100_000;
export const MAX_CROSS_SOURCE_BYTES = 64 * 1024 * 1024;

export interface RemoteTableCall {
  index: number;
  start: number;
  end: number;
  target: string;
  query: string;
}

export class CrossSourceQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrossSourceQueryError';
  }
}

type LexTokenKind = 'word' | 'string' | 'ident' | 'dollar' | 'symbol';

interface LexToken {
  kind: LexTokenKind;
  /** Uppercase keyword for `word`, unescaped string text for `string`/`dollar`, raw token otherwise. */
  value: string;
  start: number;
  end: number;
}

const LOCKING_READ_PATTERN =
  /\bfor\s+(?:no\s+key\s+|key\s+)?(?:update|share)\b|\block\s+in\s+share\s+mode\b|\b(?:updlock|xlock|tablockx|holdlock)\b/i;

function decodeEscape(sql: string, backslashIndex: number): { text: string; nextIndex: number } {
  const next = sql[backslashIndex + 1];
  if (next === undefined) return { text: '', nextIndex: backslashIndex + 1 };
  switch (next) {
    case 'n':
      return { text: '\n', nextIndex: backslashIndex + 2 };
    case 'r':
      return { text: '\r', nextIndex: backslashIndex + 2 };
    case 't':
      return { text: '\t', nextIndex: backslashIndex + 2 };
    case 'b':
      return { text: '\b', nextIndex: backslashIndex + 2 };
    case 'f':
      return { text: '\f', nextIndex: backslashIndex + 2 };
    case '\\':
      return { text: '\\', nextIndex: backslashIndex + 2 };
    case "'":
      return { text: "'", nextIndex: backslashIndex + 2 };
    case 'x': {
      const hex = sql.slice(backslashIndex + 2, backslashIndex + 4);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        return { text: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: backslashIndex + 4 };
      }
      return { text: next, nextIndex: backslashIndex + 2 };
    }
    case 'u': {
      const hex = sql.slice(backslashIndex + 2, backslashIndex + 6);
      if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
        return { text: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: backslashIndex + 6 };
      }
      return { text: next, nextIndex: backslashIndex + 2 };
    }
    case 'U': {
      const hex = sql.slice(backslashIndex + 2, backslashIndex + 10);
      if (/^[0-9A-Fa-f]{8}$/.test(hex)) {
        const cp = Number.parseInt(hex, 16);
        if (cp <= 0x10ffff) return { text: String.fromCodePoint(cp), nextIndex: backslashIndex + 10 };
      }
      return { text: next, nextIndex: backslashIndex + 2 };
    }
    default:
      return { text: next, nextIndex: backslashIndex + 2 };
  }
}

function readSingleQuoted(sql: string, quoteStart: number, backslashEscapes: boolean): { value: string; end: number } {
  const n = sql.length;
  let i = quoteStart + 1;
  let val = '';
  while (i < n) {
    const ch = sql[i]!;
    if (backslashEscapes && ch === '\\') {
      const decoded = decodeEscape(sql, i);
      val += decoded.text;
      i = decoded.nextIndex;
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

function lexDuckDbSql(sql: string): LexToken[] {
  const tokens: LexToken[] = [];
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i]!;
    if (isDuckDbWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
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
    if ((ch === 'E' || ch === 'e' || ch === 'B' || ch === 'b' || ch === 'X' || ch === 'x') && sql[i + 1] === "'") {
      const start = i;
      const parsed = readSingleQuoted(sql, i + 1, ch === 'E' || ch === 'e');
      tokens.push({ kind: 'string', value: parsed.value, start, end: parsed.end });
      i = parsed.end;
      continue;
    }
    if (ch === "'") {
      const start = i;
      const parsed = readSingleQuoted(sql, i, false);
      tokens.push({ kind: 'string', value: parsed.value, start, end: parsed.end });
      i = parsed.end;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i += 1;
      let val = '';
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            val += quote;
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
      const tag = matchDollarQuoteTag(sql, i, 'duckdb');
      if (tag) {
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
    if (isDuckDbIdentifierStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isDuckDbIdentifierChar(sql[i])) i += 1;
      tokens.push({ kind: 'word', value: sql.slice(start, i).toUpperCase(), start, end: i });
      continue;
    }
    tokens.push({ kind: 'symbol', value: ch, start: i, end: i + 1 });
    i += 1;
  }

  return tokens;
}

const isRemoteCallTokenAt = (tokens: ReadonlyArray<LexToken>, index: number): boolean => {
  const tok = tokens[index];
  const next = tokens[index + 1];
  const prev = index > 0 ? tokens[index - 1] : undefined;
  return (
    tok?.kind === 'word' &&
    tok.value === 'REMOTE' &&
    next?.kind === 'symbol' &&
    next.value === '(' &&
    !(prev?.kind === 'symbol' && prev.value === '.') &&
    // `CREATE TABLE remote (...)` and `INSERT INTO remote (...)` name a Local table.
    !(prev?.kind === 'word' && (prev.value === 'TABLE' || prev.value === 'INTO' || prev.value === 'EXISTS'))
  );
};

function isPersistentViewOrMacroDefinition(tokens: ReadonlyArray<LexToken>): boolean {
  if (tokens[0]?.kind !== 'word' || tokens[0].value !== 'CREATE') return false;
  const head = tokens.slice(1, 7).filter((tok) => tok.kind === 'word').map((tok) => tok.value);
  return head.includes('VIEW') || head.includes('MACRO') || head.includes('FUNCTION');
}

/** Fast lexer-accurate check for any `remote(...)` call outside strings, comments, and qualified identifiers. */
export function containsRemoteTableCall(sql: string): boolean {
  if (!/\bremote\b/i.test(sql)) return false;
  const tokens = lexDuckDbSql(sql);
  for (let i = 0; i < tokens.length; i += 1) {
    if (isRemoteCallTokenAt(tokens, i)) return true;
  }
  return false;
}

/**
 * Validates that a `remote(...)` subquery is a single read-only query under the
 * target engine's own quoting/comment/statement rules (`isWriteSqlStatementOn`).
 */
export function validateRemoteSubquery(subquery: string, engine?: SqlEngineKind): string | null {
  const trimmed = subquery.trim();
  if (!trimmed) {
    return 'remote(connection, query) requires a non-empty SELECT query.';
  }
  if (/\/\*M?!/.test(trimmed)) {
    return 'remote(connection, query) is read-only; executable block comments are not allowed.';
  }

  const statements = splitSqlStatements(trimmed, engine);
  if (statements.length === 0) {
    return 'remote(connection, query) requires a non-empty SELECT query.';
  }
  if (statements.length > 1) {
    return 'remote(connection, query) accepts a single read-only SELECT statement, not multiple statements.';
  }

  const single = statements[0]!.text;
  if (isWriteSqlStatementOn(engine, single)) {
    return 'remote(connection, query) is read-only; write, DDL, and administrative statements are blocked.';
  }

  const stripped = sqlCodeOnly(single, engine).replace(/^\(+/, '').trimStart();
  if (!/^(select|with|values|table)\b/i.test(stripped)) {
    return 'remote(connection, query) only allows read-only SELECT or WITH queries.';
  }
  if (LOCKING_READ_PATTERN.test(stripped)) {
    return 'remote(connection, query) is read-only; locking clauses (FOR UPDATE / FOR SHARE) are not allowed.';
  }

  return null;
}

/**
 * Extracts all `remote('<connection>', 'SELECT ...')` calls in a Local DuckDB SQL statement.
 * Throws `CrossSourceQueryError` when a call uses non-literal arguments, exceeds `MAX_CROSS_SOURCE_CALLS`,
 * defines a persistent VIEW/MACRO over ephemeral staging, or passes an empty subquery.
 * Engine-specific subquery validation runs once the target connection's engine is resolved.
 */
export function extractRemoteTableCalls(sql: string): RemoteTableCall[] {
  if (!/\bremote\b/i.test(sql)) return [];
  const tokens = lexDuckDbSql(sql);
  const calls: RemoteTableCall[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    if (!isRemoteCallTokenAt(tokens, i)) continue;

    const callStart = tokens[i]!.start;
    let depth = 1;
    let j = i + 2;
    const args: LexToken[][] = [[]];

    while (j < tokens.length && depth > 0) {
      const cur = tokens[j]!;
      if (cur.kind === 'symbol' && cur.value === '(') {
        depth += 1;
        args[args.length - 1]!.push(cur);
      } else if (cur.kind === 'symbol' && cur.value === ')') {
        depth -= 1;
        if (depth === 0) break;
        args[args.length - 1]!.push(cur);
      } else if (depth === 1 && cur.kind === 'symbol' && cur.value === ',') {
        args.push([]);
      } else {
        args[args.length - 1]!.push(cur);
      }
      j += 1;
    }

    if (depth !== 0 || j >= tokens.length) {
      throw new CrossSourceQueryError('Syntax Error: Unclosed remote(connection, query) call.');
    }
    const closeParen = tokens[j]!;

    if (args.length !== 2 || args[0]!.length !== 1 || args[1]!.length !== 1) {
      throw new CrossSourceQueryError(
        "remote(connection, query) expects exactly two string literal arguments, e.g. remote('app_prod', 'SELECT id, name FROM orgs')."
      );
    }

    const targetTok = args[0]![0]!;
    const queryTok = args[1]![0]!;
    if (
      (targetTok.kind !== 'string' && targetTok.kind !== 'dollar') ||
      (queryTok.kind !== 'string' && queryTok.kind !== 'dollar')
    ) {
      throw new CrossSourceQueryError(
        "remote(connection, query) arguments must be string literals, e.g. remote('app_prod', 'SELECT id, name FROM orgs')."
      );
    }

    const target = targetTok.value.trim();
    if (!target) {
      throw new CrossSourceQueryError('remote(connection, query) requires a non-empty connection name or id.');
    }

    const query = queryTok.value.trim();
    const subqueryProblem = validateRemoteSubquery(query);
    if (subqueryProblem) {
      throw new CrossSourceQueryError(subqueryProblem);
    }

    if (calls.length >= MAX_CROSS_SOURCE_CALLS) {
      throw new CrossSourceQueryError(
        `A single statement can call remote(...) at most ${MAX_CROSS_SOURCE_CALLS} times.`
      );
    }

    calls.push({
      index: calls.length,
      start: callStart,
      end: closeParen.end,
      target,
      query,
    });

    i = j;
  }

  if (calls.length > 0 && isPersistentViewOrMacroDefinition(tokens)) {
    throw new CrossSourceQueryError(
      'Cannot create a VIEW or MACRO over remote(...); materialize a table with CREATE TABLE ... AS SELECT ... instead.'
    );
  }

  return calls;
}

export type ResolvedConnectionTarget<T> =
  | { ok: true; connection: T }
  | { ok: false; reason: 'empty' | 'not-found' | 'ambiguous'; matches?: string[] };

/** Resolves a `remote('<target>', ...)` reference by exact id first, then exact name, then unambiguous case-insensitive name. */
export function resolveConnectionByTarget<T extends { id: string; name: string }>(
  connections: ReadonlyArray<T>,
  target: string
): ResolvedConnectionTarget<T> {
  const trimmed = target.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };

  const byId = connections.find((conn) => conn.id === trimmed);
  if (byId) return { ok: true, connection: byId };

  const exactName = connections.filter((conn) => conn.name.trim() === trimmed);
  if (exactName.length === 1) return { ok: true, connection: exactName[0]! };
  if (exactName.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous',
      matches: exactName.map((conn) => `${conn.name} (${conn.id})`),
    };
  }

  const lower = trimmed.toLowerCase();
  const ciName = connections.filter((conn) => conn.name.trim().toLowerCase() === lower);
  if (ciName.length === 1) return { ok: true, connection: ciName[0]! };
  if (ciName.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous',
      matches: ciName.map((conn) => `${conn.name} (${conn.id})`),
    };
  }

  return { ok: false, reason: 'not-found' };
}

const sqlLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Builds the typed Local DuckDB subquery replacing a `remote(...)` call. `filePathLiteral` is null when the remote query returned 0 rows. */
export function buildStagedRelationSql(
  columns: ReadonlyArray<LocalCopyColumn>,
  filePathLiteral: string | null
): string {
  if (columns.length === 0) {
    throw new CrossSourceQueryError('Remote subquery returned no columns.');
  }
  if (filePathLiteral === null) {
    const emptyProjection = columns
      .map((col) => `CAST(NULL AS ${col.type}) AS ${quoteSqlIdentifier(col.name)}`)
      .join(', ');
    return `(SELECT ${emptyProjection} WHERE FALSE)`;
  }

  const readerCols = columns.map((_, index) => `c${index}: 'VARCHAR'`).join(', ');
  const reader = `read_json(${sqlLiteral(filePathLiteral)}, format = 'newline_delimited', columns = {${readerCols}})`;
  const projections = columns
    .map((col, index) => {
      const expr =
        col.type === 'BLOB'
          ? `from_base64(c${index})`
          : col.type !== 'VARCHAR'
            ? `TRY_CAST(c${index} AS ${col.type})`
            : `c${index}`;
      return `${expr} AS ${quoteSqlIdentifier(col.name)}`;
    })
    .join(', ');
  return `(SELECT ${projections} FROM ${reader})`;
}

/** Replaces extracted `remote(...)` calls with their staged Local DuckDB relation subqueries. */
export function rewriteRemoteCalls(
  sql: string,
  calls: ReadonlyArray<RemoteTableCall>,
  relations: ReadonlyArray<string>
): string {
  if (calls.length === 0) return sql;
  let rewritten = sql;
  for (let idx = calls.length - 1; idx >= 0; idx -= 1) {
    const call = calls[idx]!;
    const relation = relations[call.index]!;
    rewritten = rewritten.slice(0, call.start) + relation + rewritten.slice(call.end);
  }
  return rewritten;
}
