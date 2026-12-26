/**
 * Splits SQL into statements for the split Run (statement under the cursor,
 * run all, per-statement gutter buttons). It understands what can hide a
 * semicolon: single-quoted strings ('' escapes), E'' strings (backslash
 * escapes), double-quoted identifiers, -- line comments, nested block
 * comments, and dollar-quoted bodies ($$ or $tag$). MySQL and ClickHouse
 * text is read by that server's quoting and comment rules instead.
 */

import type { SqlEngineKind, SqlRemoteEngine } from './sqlConnections';

export interface SqlStatement {
  /** Statement text without the trailing semicolon, trimmed of surrounding whitespace. */
  text: string;
  /** Offset of the first non-space character. */
  start: number;
  /** Offset just past the statement's semicolon, or its last character when there is none. */
  end: number;
  /** 1-based line of `start`. */
  startLine: number;
}

const DOLLAR_TAG = /\$([A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y;
// DuckDB continues an identifier through `$` and any non-ASCII character.
const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-\uFFFF]/;

interface Dialect {
  /** Quotes whose body takes backslash escapes. */
  escapes: string;
  /** Quotes that open a string rather than a name. */
  strings: string;
  /** MySQL needs whitespace, a control character or the end after `--`. */
  dashNeedsSpace: boolean;
  /** ClickHouse nests block comments and has `$tag$` heredocs. */
  clickhouse: boolean;
  /** SQL Server and SQLite read `[name]` as a name, and `#` starts no comment there. */
  brackets?: boolean;
  /** SQL Server nests block comments. */
  nestedComments?: boolean;
}

// MySQL's sql_mode decides how quotes end (ANSI_QUOTES, NO_BACKSLASH_ESCAPES), so every reading is checked.
const MYSQL_DIALECTS: readonly Dialect[] = [
  { escapes: `'"`, strings: `'"`, dashNeedsSpace: true, clickhouse: false },
  { escapes: "'", strings: `'"`, dashNeedsSpace: true, clickhouse: false },
  { escapes: '', strings: `'"`, dashNeedsSpace: true, clickhouse: false },
];
const BRACKET_DIALECTS: readonly Dialect[] = [{ escapes: '', strings: "'", dashNeedsSpace: false, clickhouse: false, brackets: true }];
// Both readings of a nested comment are checked, so text after it is masked whichever the server applies.
const SQLSERVER_DIALECTS: readonly Dialect[] = [...BRACKET_DIALECTS, { ...BRACKET_DIALECTS[0]!, nestedComments: true }];
const CLICKHOUSE_DIALECTS: readonly Dialect[] = [{ escapes: `'"\``, strings: "'", dashNeedsSpace: false, clickhouse: true }];

const dialectsFor = (engine: SqlEngineKind | undefined) => (engine === 'mysql' ? MYSQL_DIALECTS : engine === 'clickhouse' ? CLICKHOUSE_DIALECTS : null);

interface DialectToken {
  end: number;
  closed: boolean;
  kind: 'comment' | 'string' | 'name';
}

/** The comment, string or quoted name that starts at `i` as `dialect` reads it, or null when none does. */
function dialectToken(sql: string, i: number, dialect: Dialect): DialectToken | null {
  const ch = sql[i];
  const next = sql[i + 1];
  const after = sql[i + 2];
  if (dialect.brackets && ch === '[') {
    let j = i + 1;
    while (j < sql.length && (sql[j] !== ']' || sql[j + 1] === ']')) j += sql[j] === ']' ? 2 : 1;
    return { end: Math.min(j + 1, sql.length), closed: j < sql.length, kind: 'name' };
  }
  if ((ch === '#' && !dialect.brackets) || (ch === '-' && next === '-' && (!dialect.dashNeedsSpace || after === undefined || after <= ' ' || after === '\x7f'))) {
    let end = i + 1;
    while (end < sql.length && sql[end] !== '\n' && sql[end] !== '\r') end += 1;
    return { end, closed: true, kind: 'comment' };
  }
  if (ch === '/' && next === '*') {
    let depth = 1;
    let j = i + 2;
    while (j < sql.length && depth > 0) {
      if ((dialect.clickhouse || dialect.nestedComments) && sql[j] === '/' && sql[j + 1] === '*') {
        depth += 1;
        j += 2;
      } else if (sql[j] === '*' && sql[j + 1] === '/') {
        depth -= 1;
        j += 2;
      } else j += 1;
    }
    return { end: Math.min(j, sql.length), closed: depth === 0, kind: 'comment' };
  }
  if (ch === "'" || ch === '"' || ch === '`') {
    const escapes = dialect.escapes.includes(ch);
    let j = i + 1;
    while (j < sql.length) {
      if (escapes && sql[j] === '\\') {
        j += 2;
      } else if (sql[j] === ch && sql[j + 1] === ch) {
        j += 2;
      } else if (sql[j] === ch) {
        return { end: j + 1, closed: true, kind: dialect.strings.includes(ch) ? 'string' : 'name' };
      } else j += 1;
    }
    return { end: sql.length, closed: false, kind: dialect.strings.includes(ch) ? 'string' : 'name' };
  }
  if (dialect.clickhouse && ch === '$' && !IDENTIFIER_CHAR.test(sql[i - 1] ?? '')) {
    const heredoc = scanClickHouseHeredoc(sql, i);
    if (heredoc) return heredoc;
  }
  return null;
}

/** Engines whose servers end a line comment at `\n` only; the rest also end one at a lone `\r`. */
const LF_ONLY_COMMENTS: ReadonlySet<SqlEngineKind> = new Set(['mysql', 'clickhouse', 'sqlite', 'libsql', 'd1']);

const LONE_CR = /\r(?!\n)/g;
/** `sql` with each lone `\r` rewritten so a scanner ends line comments where `engine` does. Offsets stay. */
const asServerReads = (sql: string, engine: SqlEngineKind | undefined): string =>
  sql.replace(LONE_CR, engine && LF_ONLY_COMMENTS.has(engine) ? ' ' : '\n');

/** The comment, string or quoted name that starts at `index` under standard SQL / Postgres / DuckDB rules. */
function genericSqlToken(sql: string, index: number): DialectToken | null {
  const ch = sql[index];
  const next = sql[index + 1];
  if (ch === '-' && next === '-') {
    // End a line comment at either line break character.
    let end = index + 2;
    while (end < sql.length && sql[end] !== '\n' && sql[end] !== '\r') end += 1;
    return { end, closed: true, kind: 'comment' };
  }
  if (ch === '/' && next === '*') {
    let depth = 1;
    let i = index + 2;
    while (i < sql.length && depth > 0) {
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
    return { end: Math.min(i, sql.length), closed: depth === 0, kind: 'comment' };
  }
  if (ch === "'" || ((ch === 'E' || ch === 'e') && next === "'" && !IDENTIFIER_CHAR.test(sql[index - 1] ?? ''))) {
    const backslash = ch !== "'";
    let i = index + (backslash ? 2 : 1);
    while (i < sql.length) {
      if (backslash && sql[i] === '\\') {
        i += 2;
        continue;
      }
      if (sql[i] === "'") {
        if (sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        return { end: i + 1, closed: true, kind: 'string' };
      }
      i += 1;
    }
    return { end: sql.length, closed: false, kind: 'string' };
  }
  if (ch === '"') {
    let i = index + 1;
    while (i < sql.length) {
      if (sql[i] === '"') {
        if (sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        return { end: i + 1, closed: true, kind: 'name' };
      }
      i += 1;
    }
    return { end: sql.length, closed: false, kind: 'name' };
  }
  if (ch === '$' && !IDENTIFIER_CHAR.test(sql[index - 1] ?? '')) {
    DOLLAR_TAG.lastIndex = index;
    const tag = DOLLAR_TAG.exec(sql)?.[0];
    if (tag) {
      const close = sql.indexOf(tag, index + tag.length);
      return close === -1
        ? { end: sql.length, closed: false, kind: 'string' }
        : { end: close + tag.length, closed: true, kind: 'string' };
    }
  }
  return null;
}

/** Offset where the token that starts at `index` ends, or -1 when it is not a quoted or comment token. */
export function skipSqlToken(sql: string, index: number, engine?: SqlEngineKind): number {
  // MySQL and ClickHouse read quotes and comments by their own rules (backslash escapes, `#`, no `$tag$` on MySQL).
  const dialect = dialectsFor(engine)?.[0];
  return (dialect ? dialectToken(sql, index, dialect) : genericSqlToken(sql, index))?.end ?? -1;
}

function isCommentAt(sql: string, i: number, engine?: SqlEngineKind): boolean {
  const dialect = dialectsFor(engine)?.[0];
  if (dialect) return dialectToken(sql, i, dialect)?.kind === 'comment';
  return (sql[i] === '-' && sql[i + 1] === '-') || (sql[i] === '/' && sql[i + 1] === '*');
}

/** True when the slice holds something other than whitespace and comments. */
function hasCode(sql: string, from: number, to: number, engine?: SqlEngineKind): boolean {
  let i = from;
  while (i < to) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (isCommentAt(sql, i, engine)) {
      i = Math.min(skipSqlToken(sql, i, engine), to);
      continue;
    }
    return true;
  }
  return false;
}

/** Statements in source order; comment-only and empty pieces are dropped. */
export function splitSqlStatements(sql: string, engine?: SqlEngineKind): SqlStatement[] {
  const statements: SqlStatement[] = [];
  const read = asServerReads(sql, engine);
  let pieceStart = 0;
  // Lines are counted forward from the previous statement, keeping the split linear.
  let line = 1;
  let lineOffset = 0;
  const close = (pieceEnd: number, end: number) => {
    if (!hasCode(read, pieceStart, pieceEnd, engine)) return;
    const raw = sql.slice(pieceStart, pieceEnd);
    const leading = raw.length - raw.trimStart().length;
    const start = pieceStart + leading;
    for (; lineOffset < start; lineOffset += 1) if (sql[lineOffset] === '\n') line += 1;
    statements.push({ text: raw.trim(), start, end, startLine: line });
  };
  let i = 0;
  while (i < sql.length) {
    const skipped = skipSqlToken(read, i, engine);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    if (sql[i] === ';') {
      close(i, i + 1);
      pieceStart = i + 1;
    }
    i += 1;
  }
  close(sql.length, sql.trimEnd().length);
  return statements;
}

/**
 * The statement the cursor belongs to: the one containing it, else the
 * nearest one before it (a cursor after `;` or on a blank line below), else
 * the first one after it.
 */
export function statementAtOffset(
  statements: ReadonlyArray<SqlStatement>,
  offset: number
): { statement: SqlStatement; index: number } | null {
  let previous = -1;
  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index]!;
    if (offset >= statement.start && offset <= statement.end) return { statement, index };
    if (statement.end <= offset) previous = index;
  }
  if (previous !== -1) return { statement: statements[previous]!, index: previous };
  return statements[0] ? { statement: statements[0], index: 0 } : null;
}

const READ_LEAD = /^(select|from|values|table|with|summarize|describe|show|pivot|unpivot)\b/i;
const WRITE_WORD =
  /\b(insert|update|delete|merge|create|drop|alter|attach|detach|copy|truncate|rename|install|load|checkpoint|vacuum|set|reset|call|export|import|use|exec)\b/i;

/** The SQL without the whitespace and comments before and after it. */
export function trimSqlComments(sql: string): string {
  let start = -1;
  let end = 0;
  let i = 0;
  while (i < sql.length) {
    if (/\s/.test(sql[i]!)) {
      i += 1;
      continue;
    }
    const comment = sql.startsWith('--', i) || sql.startsWith('/*', i);
    const next = Math.max(skipSqlToken(sql, i), i + 1);
    if (!comment) {
      if (start === -1) start = i;
      end = next;
    }
    i = next;
  }
  return start === -1 ? '' : sql.slice(start, end);
}

/** Blanks out strings, quoted identifiers and comments so keyword checks see only code. */
export function sqlCodeOnly(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const skipped = skipSqlToken(sql, i);
    if (skipped !== -1) {
      out += ' ';
      i = skipped;
      continue;
    }
    out += sql[i];
    i += 1;
  }
  return out.trim();
}

/**
 * True only for a statement that reads: it starts with a read keyword and
 * has no write keyword anywhere outside strings and comments. Explain
 * runs ANALYZE (which executes the statement) only when this holds.
 */
export function isReadOnlySqlStatement(statement: string): boolean {
  const code = sqlCodeOnly(statement);
  return READ_LEAD.test(code) && !WRITE_WORD.test(code);
}

/** Whether any statement in `sql` may write or mutate state on Local DuckDB. */
export function isLocalWriteSql(sql: string): boolean {
  const parts = splitSqlStatements(sql, 'duckdb');
  if (parts.length === 0) return false;
  return parts.some((part) => {
    if (isReadOnlySqlStatement(part.text)) return false;
    const code = sqlCodeOnly(part.text).trim();
    return !(/^explain\b/i.test(code) && !isWriteSqlStatement(part.text));
  });
}

const EXPLAIN_ANALYZE = /^explain\s*(\([\s\S]*\banaly[sz]e\b|analy[sz]e\b)/i;
const REMOTE_READ_LEAD = /^(select|with|values|table|show|describe|desc|explain)\b/i;

/**
 * True when a statement may change data or the session on a database
 * connection: anything that does not lead with a read keyword, a write word
 * anywhere in the code (a CTE that deletes, FOR UPDATE), SELECT … INTO, EXECUTE
 * of a prepared statement, or EXPLAIN ANALYZE (or ANALYSE), which runs it.
 */
export function isWriteSqlStatement(statement: string): boolean {
  // MySQL runs the inside of /*! … */ as code, and sqlCodeOnly reads it as a comment.
  if (statement.includes('/*!')) return true;
  const code = sqlCodeOnly(statement);
  if (!REMOTE_READ_LEAD.test(code)) return true;
  return (
    WRITE_WORD.test(code) ||
    /\b(into|execute)\b/i.test(code) ||
    EXPLAIN_ANALYZE.test(code)
  );
}

/**
 * Code of a T-SQL batch with strings, `[names]`, `"names"` and comments
 * blanked; null when one never closes. T-SQL nests block comments and has no
 * backslash escapes.
 */
function tsqlCode(sql: string): string | null {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
      out += ' ';
    } else if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      if (depth > 0) return null;
      out += ' ';
    } else if (ch === "'" || ch === '[' || ch === '"') {
      const close = ch === '[' ? ']' : ch;
      i += 1;
      for (;;) {
        const at = sql.indexOf(close, i);
        if (at < 0) return null;
        i = at + 1;
        // A doubled closer stays inside: 'it''s', [a]]b].
        if (sql[i] === close) i += 1;
        else break;
      }
      out += ch === "'" ? " '' " : ' x ';
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** Any keyword that starts a T-SQL statement other than a query, or reaches outside the database. */
const TSQL_STATEMENT =
  /\b(insert|update|delete|merge|exec|execute|create|drop|alter|truncate|grant|revoke|deny|kill|shutdown|backup|restore|dbcc|commit|rollback|save|begin|declare|set|use|waitfor|reconfigure|checkpoint|bulk|into|receive|send|openquery|openrowset|opendatasource|openxml|writetext|updatetext)\b/i;

/**
 * True only for a SQL Server batch that is one SELECT or WITH query and
 * nothing else. SQL Server runs a whole batch without semicolons and has no
 * read-only transaction, so anything this cannot vouch for counts as a write.
 */
export function isSqlServerReadBatch(sql: string): boolean {
  const code = tsqlCode(sql);
  if (code === null) return false;
  const body = code.trim().replace(/;\s*$/, '');
  return /^(select|with)\b/i.test(body) && !body.includes(';') && !TSQL_STATEMENT.test(body);
}

const TSQL_TOP_LEVEL_STARTERS = new Set([
  'select',
  'with',
  'insert',
  'update',
  'delete',
  'merge',
  'create',
  'alter',
  'drop',
  'truncate',
  'grant',
  'revoke',
  'deny',
  'declare',
  'set',
  'begin',
  'commit',
  'rollback',
  'save',
  'if',
  'while',
  'try',
  'catch',
  'exec',
  'execute',
  'use',
  'print',
  'raiserror',
  'throw',
  'waitfor',
  'bulk',
  'dbcc',
  'backup',
  'restore',
  'checkpoint',
  'reconfigure',
  'kill',
  'shutdown',
  'go',
]);

const TSQL_TOKEN = /[()]|[A-Za-z_#@][A-Za-z0-9_#@$]*|[^()\sA-Za-z_#@]+/g;

/** True when a T-SQL batch has more than one top-level statement or cannot be proven single-statement. */
function isSqlServerMultiStatementWrite(code: string): boolean {
  const body = code.trim().replace(/;\s*$/, '');
  if (body.length === 0) return false;
  if (body.includes(';')) return true;

  let depth = 0;
  let statements = 0;
  let active: 'none' | 'with' | 'insert' | 'insert-values' | 'insert-select' | 'update' | 'delete' | 'merge' | 'merge-update' | 'other' = 'none';
  let prevWord = '';
  let onReferential = false;

  for (const match of body.matchAll(TSQL_TOKEN)) {
    const token = match[0]!;
    if (token === '(') {
      if (depth === 0) {
        prevWord = '';
        onReferential = false;
      }
      depth += 1;
      continue;
    }
    if (token === ')') {
      depth -= 1;
      if (depth < 0) return true;
      if (depth === 0) {
        prevWord = '';
        onReferential = false;
      }
      continue;
    }
    if (depth > 0) continue;

    if (!/^[A-Za-z_#@]/.test(token)) {
      prevWord = '';
      onReferential = false;
      continue;
    }

    const w = token.toLowerCase();
    if (!TSQL_TOP_LEVEL_STARTERS.has(w)) {
      if (active === 'insert' && (w === 'values' || w === 'default')) active = 'insert-values';
      prevWord = prevWord === 'union' && w === 'all' ? 'union-all' : w;
      onReferential = false;
      continue;
    }

    if (active === 'with' && (w === 'select' || w === 'insert' || w === 'update' || w === 'delete' || w === 'merge')) {
      active = w === 'select' ? 'other' : w;
      prevWord = w;
      onReferential = false;
      continue;
    }
    if (active === 'update' && w === 'set') {
      active = 'other';
      prevWord = w;
      continue;
    }
    if (active === 'insert' && w === 'select') {
      active = 'insert-select';
      prevWord = w;
      continue;
    }
    if (active === 'insert-select' && w === 'select' && (prevWord === 'union' || prevWord === 'union-all' || prevWord === 'intersect' || prevWord === 'except')) {
      prevWord = w;
      continue;
    }
    if (active === 'merge' || active === 'merge-update') {
      if (prevWord === 'then' && (w === 'update' || w === 'delete' || w === 'insert')) {
        active = w === 'update' ? 'merge-update' : 'merge';
        prevWord = w;
        continue;
      }
      if (active === 'merge-update' && w === 'set') {
        active = 'merge';
        prevWord = w;
        continue;
      }
    }
    if (prevWord === 'on' && (w === 'delete' || w === 'update')) {
      prevWord = w;
      onReferential = true;
      continue;
    }
    if (onReferential && w === 'set') {
      prevWord = w;
      onReferential = false;
      continue;
    }

    statements += 1;
    if (statements > 1) return true;
    active = w === 'with' || w === 'insert' || w === 'update' || w === 'delete' || w === 'merge' ? w : 'other';
    prevWord = w;
    onReferential = false;
  }

  return depth !== 0 || statements > 1;
}

const NON_ATOMIC_LEAD = /^(?:call|exec|execute|do)\b/i;

/**
 * True when a confirmed server cancel does not guarantee zero side effects:
 * ClickHouse writes, stored procedures / anonymous blocks, or multi-statement T-SQL batches.
 */
export function isNonAtomicWriteBatch(engine: SqlRemoteEngine | undefined, sql: string): boolean {
  if (engine === 'clickhouse') return isWriteSqlStatementOn('clickhouse', sql);
  if (engine === 'mysql') {
    const text = asServerReads(sql, 'mysql');
    return MYSQL_DIALECTS.some((dialect) => {
      const scan = dialectScan(text, dialect);
      if (scan.unclosed) return false;
      if (scan.statements > 1) return true;
      if (scan.comments.some(([start, end]) => /^\/\*M?!/.test(text.slice(start, end)))) return true;
      return NON_ATOMIC_LEAD.test(scan.code.replace(/^(?:;|\s)+/, ''));
    });
  }
  if (NON_ATOMIC_LEAD.test(sqlCodeOnly(sql).replace(/^(?:;|\s)+/, ''))) return true;
  if (engine === 'sqlserver') {
    const code = tsqlCode(sql);
    if (code === null || /\bexec(?:ute)?\b/i.test(code)) return true;
    return isSqlServerMultiStatementWrite(code);
  }
  return false;
}

/**
 * SQLite text as SQLite reads it, with strings, names and comments blanked:
 * block comments do not nest and there are no dollar or E'' strings, so a
 * Postgres-shaped token cannot hide a statement from the checks below.
 */
function sqliteCode(sql: string): { code: string; statements: number } {
  let code = '';
  let statements = 0;
  let pieceHasCode = false;
  let i = 0;
  const skipTo = (end: number) => {
    code += ' ';
    i = end;
  };
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      skipTo(end === -1 ? sql.length : end);
    } else if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      skipTo(end === -1 ? sql.length : end + 2);
    } else if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === close) {
          if (close !== ']' && sql[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      pieceHasCode = true;
      skipTo(Math.min(j + 1, sql.length));
    } else if (ch === ';') {
      if (pieceHasCode) statements += 1;
      pieceHasCode = false;
      code += ';';
      i += 1;
    } else {
      if (!/\s/.test(ch)) pieceHasCode = true;
      code += ch;
      i += 1;
    }
  }
  if (pieceHasCode) statements += 1;
  return { code: code.trim().replace(/;\s*$/, ''), statements };
}

/**
 * A write on the SQLite family (a file, libSQL, D1): anything but one statement
 * that leads with a read and holds no write word. D1's API has no read-only
 * mode, so there a read must also lead with SELECT, WITH or VALUES.
 */
function isSqliteWrite(statement: string, d1 = false): boolean {
  const { code, statements } = sqliteCode(statement);
  if (statements !== 1 || (d1 && !/^(select|with|values)\b/i.test(code))) return true;
  return !REMOTE_READ_LEAD.test(code) || WRITE_WORD.test(code) || /\b(into|execute)\b/i.test(code);
}

interface DialectScan {
  code: string;
  statements: number;
  unclosed: boolean;
  /** [start, end) of each string, heredoc included. */
  literals: Array<[number, number]>;
  names: Array<[number, number]>;
  comments: Array<[number, number]>;
}

/** MySQL or ClickHouse text under `dialect`, with strings, names and comments blanked. Line comments end at either line break. */
function dialectScan(sql: string, dialect: Dialect): DialectScan {
  let code = '';
  let statements = 0;
  let pieceHasCode = false;
  let unclosed = false;
  const literals: Array<[number, number]> = [];
  const names: Array<[number, number]> = [];
  const comments: Array<[number, number]> = [];
  let i = 0;
  const skipTo = (end: number) => {
    code += ' ';
    i = end;
  };
  while (i < sql.length) {
    const ch = sql[i]!;
    const token = dialectToken(sql, i, dialect);
    if (token) {
      if (!token.closed) unclosed = true;
      if (token.kind === 'string') literals.push([i, token.end]);
      if (token.kind === 'name') names.push([i, token.end]);
      if (token.kind === 'comment') comments.push([i, token.end]);
      else pieceHasCode = true;
      skipTo(token.end);
    } else if (ch === ';') {
      if (pieceHasCode) statements += 1;
      pieceHasCode = false;
      code += ';';
      i += 1;
    } else {
      if (!/\s/.test(ch)) pieceHasCode = true;
      code += ch;
      i += 1;
    }
  }
  if (pieceHasCode) statements += 1;
  return { code: code.trim().replace(/;\s*$/, ''), statements, unclosed, literals, names, comments };
}

const CLICKHOUSE_HEREDOC_TAG = /\$([A-Za-z0-9_]*)\$/y;

/** ClickHouse heredoc (`$tag$…$tag$`): tags allow ASCII word characters only; an unclosed tag consumes the rest. */
function scanClickHouseHeredoc(sql: string, start: number): DialectToken | null {
  CLICKHOUSE_HEREDOC_TAG.lastIndex = start;
  const match = CLICKHOUSE_HEREDOC_TAG.exec(sql);
  if (!match) return null;
  const tag = match[0];
  const close = sql.indexOf(tag, start + tag.length);
  return close === -1
    ? { end: sql.length, closed: false, kind: 'string' }
    : { end: close + tag.length, closed: true, kind: 'string' };
}

/** Reads on MySQL that still lock or change the session: shared locks, assignments and named locks. */
const MYSQL_SESSION_WRITE = /:=|\block\s+in\s+share\s+mode\b|\bfor\s+share\b|\b(get_lock|release_lock|release_all_locks)\s*\(/i;

/** A write on MySQL or ClickHouse: anything but one closed statement that leads with a read and holds no write word, under every reading of its quotes. */
function isDialectWrite(statement: string, dialects: readonly Dialect[], mysql: boolean): boolean {
  // MySQL and MariaDB run the inside of /*! … */ and /*M! … */ as code.
  if (/\/\*M?!/.test(statement)) return true;
  return dialects.some((dialect) => {
    const { code, statements, unclosed } = dialectScan(statement, dialect);
    if (unclosed || statements !== 1 || !REMOTE_READ_LEAD.test(code)) return true;
    return WRITE_WORD.test(code) || /\b(into|execute)\b/i.test(code) || EXPLAIN_ANALYZE.test(code) || (mysql && MYSQL_SESSION_WRITE.test(code));
  });
}

const MYSQL_TEMP_TABLE_WORD = /\b(?:temporary|call|execute)\b/i;
const MYSQL_ROW_STATEMENT = /^(?:select|with|insert|update|delete|replace)\b/i;

/**
 * Whether a MySQL or MariaDB statement may create a session temporary table, itself, through a
 * routine or prepared statement, or in an executable comment. Unclosed quote readings are skipped:
 * that SQL does not parse, and counting them would flag every `'it\'s temporary'`.
 */
export function mayCreateMysqlTemporaryTable(sql: string): boolean {
  if (/\/\*M?!/.test(sql)) return true;
  const text = asServerReads(sql, 'mysql');
  return MYSQL_DIALECTS.some((dialect) => {
    const { code, unclosed } = dialectScan(text, dialect);
    // A row statement cannot run CALL or EXECUTE; another quote reading only exposes its strings.
    return !unclosed && !MYSQL_ROW_STATEMENT.test(code) && MYSQL_TEMP_TABLE_WORD.test(code);
  });
}

/** Engines with no read-only session of their own: a read-only connection there runs only statements proven to read. */
export const provesReadsOnly = (engine: SqlEngineKind | undefined): boolean => engine === 'sqlserver' || engine === 'd1';

/** Whether a statement may write on `engine`, read as typed and as the server ends its line comments, so neither hides a write. */
export function isWriteSqlStatementOn(engine: SqlEngineKind | undefined, statement: string): boolean {
  const read = asServerReads(statement, engine);
  return writesAsRead(engine, statement) || (read !== statement && writesAsRead(engine, read));
}

/** SQL Server, the SQLite family, MySQL and ClickHouse get their own fail-closed checks; Explain on SQL Server plans without running. */
function writesAsRead(engine: SqlEngineKind | undefined, statement: string): boolean {
  if (engine === 'sqlserver') return !/^\s*explain\s/i.test(statement) && !isSqlServerReadBatch(statement);
  if (engine === 'd1') return isSqliteWrite(statement, true);
  if (engine === 'sqlite' || engine === 'libsql') return isSqliteWrite(statement);
  const dialects = dialectsFor(engine);
  if (dialects) return isDialectWrite(statement, dialects, engine === 'mysql');
  return isWriteSqlStatement(statement);
}

const ESTIMABLE_LEAD = /^(select|with|values|table|insert|update|delete|merge|replace)\b/i;

/**
 * True for one statement EXPLAIN can plan without running anything. The raw
 * text must start with a query or DML keyword, with no comment in front: the
 * engines disagree on where comments end (MySQL does not nest them), and a
 * comment there could turn `EXPLAIN …` into `EXPLAIN ANALYZE …`. A MySQL
 * executable comment anywhere is refused, since MySQL runs it as code.
 */
export function isEstimableSqlStatement(statement: string, engine?: SqlEngineKind): boolean {
  if (/\/\*M?!/.test(statement)) return false;
  return splitSqlStatements(statement, engine).length === 1 && ESTIMABLE_LEAD.test(statement.trimStart());
}

// Settings can carry credentials under any name (connection strings included), so every SET, RESET or PRAGMA is masked.
// So can logins (PASSWORD =, IDENTIFIED BY, CREATE or ALTER of a user, role, login or foreign server) and functions
// that take a remote user and password or a connection string, and SQL Server's login procedures. The lake functions are also plausible table names.
const SECRET_STATEMENT =
  /\b(secret|attach)\b|^\s*(set|reset|pragma)\b|\bpassword\s*=|\bidentified\b|\b(create|alter)\s+(user|role|login|server)\b|\bsp_(?:addlogin|password|addlinkedsrvlogin|addapprole|setapprole)\b|\b(remoteSecure|mysql|postgresql|s3|s3Cluster|s3Queue|gcs|azureBlobStorage(?:Cluster)?|ytsaurus|arrowFlight|mongodb|redis|jdbc|odbc|dblink(?:_connect(?:_u)?|_exec)?|openrowset|opendatasource)\s*\(|(?<!\.|\b(?:into|(?<!\bdesc(?:ribe)?\s+)table|exists|references|on|with)\s+)\b(paimon(?:S3|Azure)?|iceberg(?:S3|Azure)?|deltaLake(?:S3|Azure)?|hudi|cosn|oss)(?:Cluster)?\s*\(|\bremote\s*\((?!\s*,\s*\))/i;
const SECRET_LITERAL =
  /:\/\/[^\s'"/]*@|[?&;](token|key|sig|signature|password|access_token|accountkey|sharedaccesssignature|x-amz-[a-z-]+)=|(?:^|[^a-z0-9])(password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|contrase(?:ñ|n\u0303|ni?)a|senha)\s*=|\bbearer\s+\S|\beyJ[\w-]+\.[\w-]+\./i

// Latin letters outside ASCII, composed or not. Wider ranges would take in the `•••` mask.
const ACCENTED = '\\u00C0-\\u024F\\u0300-\\u036F';
const PLAIN_NAME = new RegExp(`^[\\w${ACCENTED}]+$`);
const NAME = `("[^"]+"|\`[^\`]+\`|\\[[^[\\]]+\\]|[\\w$@${ACCENTED}-]+)`;
// A value on a column named like a credential, as a grid's filter writes it, or assigned to such a variable.
const COMPARED_NAME = new RegExp(
  `${NAME}\\s*(?::?=|<>|!=|(?:\\bnot\\s+)?(?:\\blike\\s|\\bilike\\s|\\bin\\s*\\((?:\\s*'•••'\\s*,)*))\\s*$`,
  'i'
);
const DECLARED_NAME = new RegExp(
  `${NAME}\\s+(?:as\\s+)?(?:constant\\s+)?(?:\\[\\w+\\]|[\\w.]+(?:\\s+varying|%type)?)(?:\\s*\\(\\s*(?:max|\\d+)(?:\\s*,\\s*\\d+|\\s+(?:char|byte))?\\s*\\)|\\[\\d*\\])?` +
    `(?:\\s+(?:collate|charset|character\\s+set)\\s+[^\\s=]+|\\s+(?:not\\s+)?null){0,3}\\s*(:?=|\\bdefault)[\\s(]*$`,
  'i'
);
// `name type DEFAULT '…'` is also how CREATE and ALTER TABLE write a column.
// So those two forms count only after a DECLARE that none of the other words has closed; comments are skipped.
const DECLARE_SECTION = /--[^\n]*|\/\*[^]*?(?:\*\/|$)|\b(declare|begin|create|alter)\b/gi;
const CREDENTIAL_CLAUSE = /\b(?:credentials|secret_access_key)(?:\s+as)?\s*$/i;
const SECRET_COLUMN =
  /(?:^|_)(password|passwd|pwd|secret|token|apikey|api_key|jwt|bearer|credential|credentials|session|cookie|auth|contrase(?:ñ|ni?)a|secret[oa]|credencial(?:es)?|senha)(?:_|$)/;
// In Spanish `clave` is a password (`usu_clave`, `clave_api`) but also a code, as in `clave_producto`, and `palabra_clave` is a keyword.
const SECRET_CLAVE =
  /(?:^|_)clave(?:_(?:acceso|actual|admin|anterior|api|cifrada|encriptada|hash|maestra|nueva|privada|secreta|temporal|usuario))?_*$/;
const CODE_CLAVE = /(?:^|_)(?:palabras?|prod(?:uctos?)?|art(?:iculos?)?)_+clave_*$/;

/** How far back a literal looks for its column name. */
const SECRET_LOOKBACK = 200;
// A national, escape, hex, bit or charset prefix is part of the value, not of the comparison before it.
const STRING_PREFIX = /(?<![\w$])(?:[nexb]|_[a-z0-9]+\s*)$/i;
// Listed values count as one, so a long list cannot push its column out of the lookback.
const MASKED_LIST_ITEM = /'•••'\s*,\s*$/;

function isSecretName(name: string): boolean {
  const words = name.normalize('NFC').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^\w\u0080-\uFFFF]+/g, '_').toLowerCase();
  return SECRET_COLUMN.test(words) || (SECRET_CLAVE.test(words) && !CODE_CLAVE.test(words));
}

function followsSecretName(sqlBefore: string, declaring: boolean): boolean {
  const tail = sqlBefore.slice(-SECRET_LOOKBACK);
  if (CREDENTIAL_CLAUSE.test(tail) || isSecretName(COMPARED_NAME.exec(tail)?.[1] ?? '')) return true;
  const declared = DECLARED_NAME.exec(tail);
  if (!declared || !isSecretName(declared[1]!)) return false;
  return declared[2] === ':=' || declared[1]!.startsWith('@') || declaring;
}

// Whatever the lexer made of the text, comments, quoted names and desynced strings included.
const URL_CREDENTIALS = /:\/\/[^\s'"`/]*@/g;
const SECRET_PAIR =
  /((?:^|[^a-z0-9])(?:password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|token|contrase(?:ñ|n\u0303|ni?)a|senha|secreto|clave[_-]?api)\s*=\s*|[?&;](?:key|sig|signature|accountkey|sharedaccesssignature|x-amz-[a-z-]+)=)(?!\s*')(?:[^\s;&'"`,)*]+|(?=["`]))/gi;

const quotable = (name: string) => `(?:${name}|"${name}"|\`${name}\`|\\[${name}\\])`;
// Digits only end a word (`t2`, `oauth2_token`), so most random tokens are not taken for a name.
const nameOf = (digits: number) => `_*[a-z]+\\d{0,${digits}}(?:_+[a-z]+\\d{0,${digits}})*_*`;
// `contraseña` is the one accented word a column may hold; any other accent could be part of a value.
const COLUMN = `(?:${nameOf(2)}|(?:${nameOf(2)})?contraseña(?:_${nameOf(2)})?)`;
const QUALIFIER = `${quotable(COLUMN)}\\.`;
const FUNCTION_NAME = quotable(nameOf(3));
const CODE_VALUE =
  `(?:[$:?]\\d{1,3}|[:@][a-z_]\\w*|\\?|null|true|false|default|current_(?:timestamp|date|user)|\\[${COLUMN}\\]|(?:${QUALIFIER}){1,2}${quotable(COLUMN)})` +
  `(?:::${nameOf(3)}(?:\\.${nameOf(3)})?(?:\\[\\])?)*`;
// These read `codeOn` text: `\uE000` stands for a comment, `\uE001` for a string or an unusual name.
const AFTER_CODE_KEY = `(?<=(?:^|[\\s.(,])[\\w${ACCENTED}]+\\s*=\\s*)`;
// What `||` or `+` adds may be the secret, so those values stay masked.
const CODE_OPERAND = new RegExp(`${AFTER_CODE_KEY}${CODE_VALUE}(?=$|[\\s,;)*])(?![\\s\\uE000]*(?:[(+]|\\|\\|))`, 'iy');
const CODE_CALL = new RegExp(`${AFTER_CODE_KEY}(?:(?:(?:${QUALIFIER}){0,2}${FUNCTION_NAME})?\\s*\\()+(?:${CODE_VALUE}|\\d{1,3}|[\\uE000\\uE001])?`, 'iy');
const CODE_AFTER_CALL = /(?:$|[\s\uE000,;.)*!=<>/:\]}-])(?![\s\uE000]*(?:\+|\|\|))/y;
const GLUED_TEXT = /[\w@#$%^!~?][^\s;&'"`,)*]*/y;
// Looser than FUNCTION_NAME: it only finds strings to mask.
const CALL_NAME = new RegExp(`${AFTER_CODE_KEY}[\\s\\uE000]*[\\w$.\\uE001"\`[\\]]*\\s*(?=\\()`, 'y');
const QUALIFIED_NAME = new RegExp(`(?<![\\w$."'\`\\\\\\]])(?:${QUALIFIER}){1,2}(?:${FUNCTION_NAME}|${quotable(COLUMN)})(?![\\w$."'\`\\\\])`, 'gi');
// Known token prefixes, mixed case as in base64, names longer than a server allows, and `$$` left outside a dollar quote.
const KEY_PREFIX = /(?:^|[^a-z0-9_])(?:sk_|gh[pousr]_|xox|akia|asia)/i;
const RANDOM_NAME = /(?:^|\W)(?:eyJ|SG\b)|[a-z][A-Z][a-z][A-Z]|[A-Z][a-z][A-Z][a-z]|\w{64}|\$\$/;
const looksLikeCredential = (name: string) => KEY_PREFIX.test(name) || RANDOM_NAME.test(name);

// Fields that tell a connection string from SQL.
const CONNECTION_FIELD =
  /(?:^|;)\s*(?:server|data source|address|addr|network address|host|driver|dsn|provider|database|initial catalog|user|user id|username|uid|port)\s*=/i;
/** How far around a pair its connection string is looked for. */
const CONNECTION_REACH = 500;

/** True when the pair whose value starts at `start` is a field of a connection string, as in `Server=db; Password=a.b`. */
function inConnectionString(sql: string, start: number): boolean {
  const before = sql.slice(Math.max(0, start - CONNECTION_REACH), start).split(/[\r\n]/).at(-1)!;
  if (!/(?:^|;)\s*[\w -]+=\s*$/.test(before)) return false;
  return CONNECTION_FIELD.test(before + sql.slice(start, start + CONNECTION_REACH).split(/[\r\n]/, 1)[0]!);
}

type Reading = (sql: string, i: number) => DialectToken | null;

function dialectsOn(engine: SqlEngineKind | undefined): readonly Dialect[] | null {
  if (engine === 'sqlserver') return SQLSERVER_DIALECTS;
  return engine === 'sqlite' || engine === 'libsql' || engine === 'd1' ? BRACKET_DIALECTS : dialectsFor(engine);
}

function readingsOn(engine: SqlEngineKind | undefined): Reading[] {
  const readings = (dialectsOn(engine) ?? []).map((dialect): Reading => (sql, i) => dialectToken(sql, i, dialect));
  return readings.length === 0 || engine === 'libsql' || engine === 'd1' ? [...readings, genericSqlToken] : readings;
}

const lineCommentReadings = (sql: string) => [...new Set([sql, sql.replace(LONE_CR, ' ')])];

/** Tells a `"name"` that is part of `"t"."token"`: a name even where MySQL would read a lone one as a string. */
function qualifiedNameTest(sql: string): (start: number, end: number) => boolean {
  const inName = new Uint8Array(sql.length);
  for (const m of sql.matchAll(QUALIFIED_NAME)) if (!looksLikeCredential(m[0])) inName.fill(1, m.index, m.index + m[0].length);
  return (start, end) => inName[start] === 1 && inName[end - 1] === 1 && sql[start] === '"' && PLAIN_NAME.test(sql.slice(start + 1, end - 1));
}

/** `sql` as code under every reading of `engines` and both endings of a line comment, and the strings any of them finds. */
function codeOn(sql: string, engines: readonly (SqlEngineKind | undefined)[]): { code: string; strings: Span[] } {
  const isQualifiedName = qualifiedNameTest(sql);
  const opaque = new Uint8Array(sql.length);
  const strings: Span[] = [];
  const readings = engines.flatMap(readingsOn);
  for (const text of lineCommentReadings(sql)) {
    for (const read of readings) {
      for (let i = 0; i < text.length; ) {
        const token = read(text, i);
        const end = token?.end ?? i + 1;
        if (token?.kind === 'comment') {
          for (let k = i; k < end; k += 1) opaque[k] ||= 1;
        } else if (token && !isQualifiedName(i, end) && !(token.kind === 'name' && token.closed && PLAIN_NAME.test(text.slice(i + 1, end - 1)))) {
          opaque.fill(2, i, end);
          if (token.kind === 'string') strings.push([i, end]);
        }
        i = end;
      }
    }
  }
  let code = '';
  for (let i = 0; i < sql.length; i += 1) code += opaque[i] ? '\uE000\uE001'[opaque[i]! - 1] : sql[i];
  return { code, strings: strings.sort((a, b) => a[0] - b[0]) };
}

/** The offset of the `)` that closes each `(`. */
function closingParens(code: string): Map<number, number> {
  const closes = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === '(') open.push(i);
    else if (code[i] === ')' && open.length > 0) closes.set(open.pop()!, i);
  }
  return closes;
}

/** What follows a credential name: an unquoted value unless every reading sees code there, and the strings inside a call. */
function secretPairSpans(sql: string, engines: readonly (SqlEngineKind | undefined)[]): Span[] {
  const spans: Span[] = [];
  let read: (ReturnType<typeof codeOn> & { closes: Map<number, number> }) | undefined;
  let next = 0;
  for (const m of sql.matchAll(SECRET_PAIR)) {
    if (!read) {
      const found = codeOn(sql, engines);
      read = { ...found, closes: closingParens(found.code) };
    }
    const { code, strings, closes } = read;
    const start = m.index + m[1]!.length;
    let end = m.index + m[0].length;
    const value = code.slice(start, end);
    // `[name]` alone is a name only where brackets quote.
    const suspect = looksLikeCredential(value) || inConnectionString(sql, start) || (/(?<!\.)\[\w+\](?!\.)/.test(value) && !engines.every((engine) => dialectsOn(engine)?.[0]?.brackets));
    CODE_OPERAND.lastIndex = CODE_CALL.lastIndex = CALL_NAME.lastIndex = start;
    if (!suspect && CODE_OPERAND.test(code)) continue;
    const open = CALL_NAME.test(code) ? CALL_NAME.lastIndex : -1;
    const close = closes.get(open);
    if (close !== undefined) {
      while (next < strings.length && strings[next]![0] < open) next += 1;
      while (next < strings.length && strings[next]![0] < close) spans.push(strings[next++]!);
      CODE_AFTER_CALL.lastIndex = close + 1;
      // An argument that could be the value itself, as in `md5(hunter2)`, stops CODE_CALL short of `end`.
      if (!suspect && CODE_AFTER_CALL.test(code) && CODE_CALL.test(code) && CODE_CALL.lastIndex >= end) continue;
      // `p(a,b)w0rd` is one value.
      GLUED_TEXT.lastIndex = close + 1;
      if (open < end && GLUED_TEXT.test(sql)) end = GLUED_TEXT.lastIndex;
    }
    if (end > start) spans.push([start, end, '•••']);
  }
  return spans;
}

function maskSecretFragments(text: string, engines: readonly (SqlEngineKind | undefined)[]): string {
  const sql = text.replace(URL_CREDENTIALS, '://•••@');
  return replaceSpans(sql, mergeSpans(secretPairSpans(sql, engines)));
}

/** True when text still holds what `redactSqlSecrets` left in place of a value. */
export const hasMaskedSqlSecret = (sql: string): boolean => sql.includes('•••');

/**
 * Masks credentials before SQL is stored: literals by `engine`'s quoting rules, and unquoted values
 * after a credential name unless every reading of the text sees code there.
 */
export function redactSqlSecrets(sql: string, engine?: SqlEngineKind): string {
  return maskSpans(sql, secretSpansOn(sql, engine), [engine]);
}

/** A range to replace with `mask`, or with `'•••'` when it has none. */
type Span = [start: number, end: number, mask?: string];

/** What `engine` would mask in `sql`; spans may overlap. */
function secretSpansOn(sql: string, engine: SqlEngineKind | undefined): Span[] {
  const dialects = dialectsOn(engine);
  // Each ending of a line comment is judged on the original text: a second pass would read the first one's mask.
  return lineCommentReadings(sql).flatMap((text) => [
    ...(dialects ? dialectSecretSpans(text, dialects) : lexerSecretSpans(text)),
    // libSQL and D1 also keep what the generic lexer finds.
    ...(engine === 'libsql' || engine === 'd1' ? lexerSecretSpans(text) : []),
  ]);
}

function maskSpans(sql: string, spans: Span[], engines: readonly (SqlEngineKind | undefined)[]): string {
  return maskSecretFragments(replaceSpans(sql, mergeSpans(spans)), engines);
}

function mergeSpans(spans: Span[]): Span[] {
  const merged: Span[] = [];
  for (const [start, end, mask] of spans.sort((a, b) => a[0] - b[0])) {
    const open = merged.at(-1);
    if (open && start < open[1]) {
      open[1] = Math.max(open[1], end);
      // A range that takes in a literal is quoted.
      open[2] &&= mask;
    } else merged.push([start, end, mask]);
  }
  return merged;
}

function replaceSpans(sql: string, spans: readonly Span[]): string {
  let out = '';
  let at = 0;
  for (const [start, end, mask = "'•••'"] of spans) {
    out += sql.slice(at, start) + mask;
    at = end;
  }
  return out + sql.slice(at);
}

/** `sql` with `spans` blanked and every offset kept, so a comment between a column and its value hides neither. */
const blank = (sql: string, spans: readonly Span[]) =>
  replaceSpans(sql, spans.map(([start, end]): Span => [start, end, ' '.repeat(end - start)]));

/** The literals to mask, each judged by the masked text before it in `context`, which is `sql` with or without comments. */
function secretSpans(sql: string, context: string, literals: readonly Span[], secretStatement: boolean): Span[] {
  // Only the end of that text is read; keeping all of it made this quadratic.
  let before = '';
  let last = 0;
  let declaring = false;
  return literals.filter(([start, end]) => {
    const code = context.slice(last, start);
    for (const [, word] of code.matchAll(DECLARE_SECTION)) if (word) declaring = word.toLowerCase() === 'declare';
    const gap = code.replace(/\s+/g, ' ').slice(-SECRET_LOOKBACK).replace(STRING_PREFIX, '');
    before = (before + gap).slice(-SECRET_LOOKBACK);
    const token = sql.slice(start, end);
    const masked = secretStatement || SECRET_LITERAL.test(token) || followsSecretName(before, declaring);
    before = (masked ? `${before.replace(MASKED_LIST_ITEM, '')}'•••'` : before + token.slice(-SECRET_LOOKBACK)).slice(-SECRET_LOOKBACK);
    last = end;
    return masked;
  });
}

/** The comma-separated slots of every `(…)`, by the offset of its `(`; an unclosed one runs to the end. */
function slotsByParen(code: string): Map<number, Span[]> {
  const groups = new Map<number, Span[]>();
  const open: Array<{ close: string; slots: Span[] }> = [];
  for (const { 0: ch, index } of code.matchAll(/[()[\]{},]/g)) {
    const next: Span = [index + 1, code.length];
    const close = { '(': ')', '[': ']', '{': '}' }[ch];
    if (close) {
      open.push({ close, slots: [next] });
      if (ch === '(') groups.set(index, open.at(-1)!.slots);
      continue;
    }
    // A `)` also ends the brackets left open inside it.
    while (ch === ')' && open.length > 0 && open.at(-1)!.close !== ch) open.pop();
    const top = open.at(-1);
    if (!top || (ch !== ',' && ch !== top.close)) continue;
    top.slots.at(-1)![1] = index;
    if (ch === ',') top.slots.push(next);
    else open.pop();
  }
  return groups;
}

// What may stand between a column list and its first tuple: `INSERT` clauses, or a CTE's `AS (`. SETTINGS and OUTPUT
// stop at the next statement, which needs no `;`.
const COLUMNS_TO_TUPLE =
  /\s*(?:overriding\s+\w+\s+value\s+|format\s+|as\s+(?:(?:not\s+)?materialized\s+)?\(\s*|(?:settings|output)\b(?:(?!\b(?:select|insert|exec|default)\b)[^;]){0,2000}?)?\bvalues?\s*(?:row\s*)?(?=\()/iy;
const TUPLE_TO_TUPLE = /\s*(?:,\s*)?(?:row\s*)?(?=\()/iy;
// `(VALUES …) AS s (a, b)` names its columns after the tuples.
const OPENS_VALUES = /\s*values\s*(?:row\s*)?(?=\()/iy;
const VALUES_TO_COLUMNS = /\s*(?:as\s+)?(?:(?!(?:and|or|not|on|where|using)\b)[\w$\u0080-\uFFFF]+\s*)?(?=\()/iy;

// `INSERT … (columns) SELECT`, and the CTE form `name (columns) AS (SELECT`.
const COLUMNS_TO_INSERT_SELECT =
  /\s*(?:overriding\s+\w+\s+value\s+|(?:settings|output)\b(?:(?!\b(?:select|insert|exec|default|values?)\b)[^;]){0,2000}?)?(?:\(\s*)?(?=\bselect\b)/iy;
const COLUMNS_TO_CTE_SELECT = /\s*as\s*(?:(?:not\s+)?materialized\s*)?\(\s*(?=select\b)/iy;
const INSERT_LEAD = /\b(?:insert|replace)\b(?:[^;()]|\([^;()]*\))*$/i;
/** How far before a column list its `INSERT` is looked for. */
const INSERT_LOOKBACK = 300;
const SELECT_LEAD = /\bselect\b(?:\s+(?:all|distinct(?:\s+on\s*\([^()]*\))?))?(?:\s+top\s*\(?\s*\d+\s*\)?)?/iy;
const SELECT_PUNCTUATION =
  /[()[\]{},;]|\b(?:select|union|intersect|except|from|where|into|group|having|order|limit|on|returning|settings|format|insert|update|delete|merge|exec|execute|declare)\b/gi;

type SelectList = { items: Span[]; union?: SelectList };

/** What each `SELECT` lists, by the offset of the word, linked to the list a `UNION` adds. */
function selectLists(code: string): Map<number, SelectList> {
  const lists = new Map<number, SelectList>();
  type Frame = { list?: SelectList; open?: boolean; union?: boolean };
  let frames: Frame[] = [{}];
  let from = 0;
  const close = (frame: Frame, at: number) => {
    if (frame.open) frame.list!.items.at(-1)![1] = at;
    frame.open = false;
  };
  for (const { 0: found, index } of code.matchAll(SELECT_PUNCTUATION)) {
    // `DISTINCT ON (a, b)` is part of the lead, not of the list.
    if (index < from) continue;
    const word = found.toLowerCase();
    const frame = frames.at(-1)!;
    if ('([{'.includes(word)) frames.push({});
    else if (')]}'.includes(word)) {
      close(frame, index);
      if (frames.length > 1) frames.pop();
    } else if (word === ',') {
      if (!frame.open) continue;
      frame.list!.items.at(-1)![1] = index;
      frame.list!.items.push([index + 1, code.length]);
    } else if (word === ';') {
      for (const open of frames) close(open, index);
      frames = [{}];
    } else if (word === 'select') {
      close(frame, index);
      SELECT_LEAD.lastIndex = index;
      SELECT_LEAD.test(code);
      from = SELECT_LEAD.lastIndex;
      const list: SelectList = { items: [[from, code.length]] };
      if (frame.union) frame.list!.union = list;
      lists.set(index, list);
      frame.list = list;
      frame.open = true;
      frame.union = false;
    } else {
      close(frame, index);
      frame.union = /^(?:union|intersect|except)$/.test(word) && frame.list !== undefined;
    }
  }
  return lists;
}

const NUMERIC_VALUE = /^(?:0x[\da-f]+|\d{4,})$/i;
const isSecretKey = (key: string): boolean => isSecretName(key) || /(?:authorization|[\W_]key)\W*$/i.test(key);

/** Values whose position ties them to a credential name: `VALUES` tuples, `INSERT … SELECT` lists, `set_config('key', …)` and `headers('key' = …)`. */
function positionalSecretSpans(
  sql: string,
  { literals, quoted, comments }: Record<'literals' | 'quoted' | 'comments', readonly Span[]>
): Span[] {
  const context = blank(sql, comments);
  const code = blank(context, quoted);
  const groups = slotsByParen(code);
  const secret = new Uint8Array(sql.length);
  const numbers: Span[] = [];
  const mark = ([start, end]: Span) => secret.fill(1, start, end);
  const named = (test: (name: string) => boolean, start: number, end: number) => {
    const name = context.slice(start, end).trim();
    return name.length <= SECRET_LOOKBACK && test(name);
  };
  const after = (gap: RegExp, at: number) => {
    gap.lastIndex = at;
    return gap.test(code) ? gap.lastIndex : -1;
  };
  const endOf = (slots: readonly Span[]) => slots.at(-1)![1] + 1;
  const maskSlot = (column: Span, [start, end]: Span) => {
    mark([start, end]);
    const value = context.slice(start, end);
    if (!NUMERIC_VALUE.test(value.trim())) return;
    // Numbers follow the rule for `password = 1234`, which leaves ids in columns such as `session` alone.
    const name = context.slice(column[0], column[1]).replace(/[^\w\u0080-\uFFFF]+$/, '');
    const from = start + value.search(/\S/);
    if (`${name}=1`.search(SECRET_PAIR) !== -1) numbers.push([from, from + value.trim().length, '•••']);
  };
  const paired = new Set<number>();
  const maskTuples = (columns: readonly Span[], first: number) => {
    // `OUTPUT … INTO @log (a)` stands between the columns and the tuples: the first list is theirs.
    if (paired.has(first)) return;
    paired.add(first);
    const secrets = columns.map(([start, end]) => named(isSecretName, start, end));
    if (!secrets.includes(true)) return;
    for (let at = first; at !== -1; at = after(TUPLE_TO_TUPLE, endOf(groups.get(at)!))) {
      groups.get(at)!.forEach(([start, end], i) => {
        if (secrets[i]) maskSlot(columns[i]!, [start, end]);
      });
    }
  };
  let lists: Map<number, SelectList> | undefined;
  const maskSelect = (columns: readonly Span[], select: number) => {
    if (paired.has(select)) return;
    paired.add(select);
    const secrets = columns.map(([start, end]) => named(isSecretName, start, end));
    if (!secrets.includes(true)) return;
    lists ??= selectLists(code);
    for (let list = lists.get(select); list; list = list.union) {
      const { items } = list;
      // `t.*` stands for the columns the other items leave.
      const star = items.findIndex(([start, end]) => /(?:^|\.)\*$/.test(code.slice(start, end).trim()));
      items.forEach((item, i) => {
        const column = star === -1 || i < star ? i : i + columns.length - items.length;
        if (i !== star && secrets[column]) maskSlot(columns[column]!, item);
      });
    }
  };
  for (const [open, slots] of groups) {
    const tuple = after(COLUMNS_TO_TUPLE, endOf(slots));
    if (tuple !== -1) maskTuples(slots, tuple);
    const cte = after(COLUMNS_TO_CTE_SELECT, endOf(slots));
    const select = cte === -1 ? after(COLUMNS_TO_INSERT_SELECT, endOf(slots)) : cte;
    if (select !== -1 && (cte !== -1 || INSERT_LEAD.test(code.slice(Math.max(0, open - INSERT_LOOKBACK), open)))) maskSelect(slots, select);
    const listed = after(OPENS_VALUES, open + 1);
    const columns = listed === -1 ? -1 : after(VALUES_TO_COLUMNS, endOf(slots));
    if (columns !== -1) maskTuples(groups.get(columns)!, listed);
  }
  for (const call of code.matchAll(/\b(set_config|headers)\s*(?=\()/gi)) {
    const slots = groups.get(call.index + call[0].length)!;
    if (call[1]!.toLowerCase() === 'set_config') {
      if (slots[1] && named(isSecretKey, slots[0]![0], slots[0]![1])) mark(slots[1]);
      continue;
    }
    for (const [start, end] of slots) {
      const equals = code.slice(start, end).indexOf('=');
      if (equals !== -1 && named(isSecretKey, start, start + equals)) mark([start + equals, end]);
    }
  }
  return [...literals.filter(([start]) => secret[start] === 1), ...numbers];
}

/** Literals as the generic lexer finds them, and those inside a dollar-quoted body unless `sql` is one. */
function lexerSecretSpans(sql: string, isBody = false): Span[] {
  const literals: Span[] = [];
  const quoted: Span[] = [];
  const comments: Span[] = [];
  const inBodies: Span[] = [];
  for (let i = 0; i < sql.length; ) {
    const token = genericSqlToken(sql, i);
    const end = token?.end ?? i + 1;
    if (token?.kind === 'comment') comments.push([i, end]);
    else if (token) quoted.push([i, end]);
    if (token?.kind === 'string') literals.push([i, end]);
    if (token?.kind === 'string' && sql[i] === '$' && !isBody) {
      const from = sql.indexOf('$', i + 1) + 1;
      const body = sql.slice(from, token.closed ? end - (from - i) : end);
      for (const [start, stop, mask] of lexerSecretSpans(body, true)) inBodies.push([from + start, from + stop, mask]);
    }
    i = end;
  }
  const secretStatement = !isBody && SECRET_STATEMENT.test(sqlCodeOnly(sql));
  return [
    ...[...new Set([sql, blank(sql, comments)])].flatMap((context) => secretSpans(sql, context, literals, secretStatement)),
    ...positionalSecretSpans(sql, { literals, quoted, comments }),
    ...inBodies,
  ];
}

const sameSpans = (a: readonly Span[], b: readonly Span[]): boolean =>
  a.length === b.length && a.every(([start, end], i) => start === b[i]![0] && end === b[i]![1]);

/** Every span that is a string under any reading of the quotes; an unclosed one runs to the end. */
function dialectSecretSpans(sql: string, dialects: readonly Dialect[]): Span[] {
  const isQualifiedName = qualifiedNameTest(sql);
  const scans = dialects.map((dialect) => {
    const scan = dialectScan(sql, dialect);
    const literals = scan.literals.filter(([start, end]) => !isQualifiedName(start, end));
    return { ...scan, literals, quoted: [...scan.literals, ...scan.names].sort((a, b) => a[0] - b[0]) };
  });
  const inLiteral = new Uint8Array(sql.length);
  for (const scan of scans) for (const [start, end] of scan.literals) inLiteral.fill(1, start, end);
  const literals: Span[] = [];
  let i = 0;
  while (i < sql.length) {
    if (!inLiteral[i]) {
      i += 1;
      continue;
    }
    let end = i;
    while (end < sql.length && inLiteral[end]) end += 1;
    literals.push([i, end]);
    i = end;
  }
  const secretStatement = scans.some((scan) => SECRET_STATEMENT.test(scan.code));
  // The merged strings, then each reading that differs, so one reading's quotes cannot hide another's column.
  const readings = scans.map((scan) => scan.literals).filter((found) => !sameSpans(found, literals));
  const contexts = [...new Set([sql, ...scans.map((scan) => blank(sql, scan.comments))])];
  return [
    ...[literals, ...readings].flatMap((found) => contexts.flatMap((context) => secretSpans(sql, context, found, secretStatement))),
    ...scans.flatMap((scan) => positionalSecretSpans(sql, scan)),
  ];
}

/** The unquoted values `maskSecretFragments` replaces, found before any literal's mask can cut one short. */
function unquotedSecretSpans(sql: string, engines: readonly (SqlEngineKind | undefined)[]): Span[] {
  return [
    ...secretPairSpans(sql, engines),
    ...Array.from(sql.matchAll(URL_CREDENTIALS), (m): Span => [m.index + '://'.length, m.index + m[0].length - 1, '•••']),
  ];
}

function dollarQuoteCloses(sql: string, start: number): boolean {
  DOLLAR_TAG.lastIndex = start;
  const tag = DOLLAR_TAG.exec(sql)?.[0];
  return tag !== undefined && sql.indexOf(tag, start + tag.length) !== -1;
}

/** `redactSqlSecrets` under every server's quoting rules, for text whose connection is unknown. */
export function redactSqlSecretsOnAnyEngine(sql: string): string {
  const engines = ['mysql', 'clickhouse', 'sqlserver', undefined] as const;
  const values = unquotedSecretSpans(sql, engines);
  // 1 marks where a value starts, 2 the rest of it.
  const inValue = new Uint8Array(sql.length);
  for (const [from, to, mask] of values) {
    if (from === to || !mask) continue;
    inValue[from] ||= 1;
    inValue.fill(2, from + 1, to);
  }
  // `$$` inside an unquoted value, as in `p@$$w0rd`, is part of it, not a dollar quote; so is one that
  // starts a value and never closes. Reading them as quotes would mask the rest of the text. After `(`
  // or `|` it opens an argument or an operand, as in `crypt($$…$$)`.
  const opensNoQuote = ([start, end]: Span) =>
    sql[start] === '$' &&
    !'(|'.includes(sql[start - 1]!) &&
    (inValue[start] === 2 || (inValue[start] === 1 && end === sql.length && !dollarQuoteCloses(sql, start)));
  // Every engine reads the original text first, since one engine's mask changes what the next one reads.
  // Masking in turn afterwards reaches values that show only once a quote or comment opener is gone.
  const literals = engines.flatMap((engine) => secretSpansOn(sql, engine)).filter((span) => !opensNoQuote(span));
  const masked = maskSpans(sql, [...literals, ...values], engines);
  return masked === sql ? sql : engines.reduce((text, engine) => redactSqlSecrets(text, engine), masked);
}

/** `redactSqlSecretsOnAnyEngine` as it was when it also masked code after a credential name. */
export const redactSqlSecretsAndCode = (sql: string): string =>
  redactSqlSecretsOnAnyEngine(sql).replace(SECRET_PAIR, (pair, key: string) => (pair === key ? pair : `${key}•••`));

/** True when the code (outside strings and comments) already has a WHERE clause. */
export function hasWhereClause(sql: string): boolean {
  return /\bwhere\b/i.test(sqlCodeOnly(sql));
}
