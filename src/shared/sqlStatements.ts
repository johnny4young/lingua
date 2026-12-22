/**
 * Splits SQL into statements for the split Run (statement under the cursor,
 * run all, per-statement gutter buttons). It understands what can hide a
 * semicolon: single-quoted strings ('' escapes), E'' strings (backslash
 * escapes), double-quoted identifiers, -- line comments, nested block
 * comments, and dollar-quoted bodies ($$ or $tag$). MySQL and ClickHouse
 * text is read by that server's quoting and comment rules instead.
 */

import type { SqlEngineKind } from './sqlConnections';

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
  /** SQL Server nests block comments without ClickHouse heredocs. */
  nestedComments?: boolean;
}

// MySQL's sql_mode decides how quotes end (ANSI_QUOTES, NO_BACKSLASH_ESCAPES), so every reading is checked.
const MYSQL_DIALECTS: readonly Dialect[] = [
  { escapes: `'"`, strings: `'"`, dashNeedsSpace: true, clickhouse: false },
  { escapes: "'", strings: `'"`, dashNeedsSpace: true, clickhouse: false },
  { escapes: '', strings: `'"`, dashNeedsSpace: true, clickhouse: false },
];
const BRACKET_DIALECTS: readonly Dialect[] = [{ escapes: '', strings: "'", dashNeedsSpace: false, clickhouse: false, brackets: true }];
const SQLSERVER_NESTED_DIALECT: Dialect = {
  escapes: '',
  strings: "'",
  dashNeedsSpace: false,
  clickhouse: false,
  brackets: true,
  nestedComments: true,
};
const SQLSERVER_DIALECTS: readonly Dialect[] = [BRACKET_DIALECTS[0]!, SQLSERVER_NESTED_DIALECT];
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
}

/** MySQL or ClickHouse text under `dialect`, with strings, names and comments blanked. Line comments end at either line break. */
function dialectScan(sql: string, dialect: Dialect, exemptQualifiedDoubleQuotes = false): DialectScan {
  let code = '';
  let statements = 0;
  let pieceHasCode = false;
  let unclosed = false;
  const literals: Array<[number, number]> = [];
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
      if (
        token.kind === 'string' &&
        !(exemptQualifiedDoubleQuotes && token.closed && ch === '"' && isQualifiedDoubleQuotedIdentifier(sql, i, token.end))
      ) {
        literals.push([i, token.end]);
      }
      if (token.kind !== 'comment') pieceHasCode = true;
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
  return { code: code.trim().replace(/;\s*$/, ''), statements, unclosed, literals };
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
// So can logins (PASSWORD =, IDENTIFIED BY, CREATE or ALTER of a user, role, login or foreign server) and ClickHouse
// table functions that take a remote user and password.
const SECRET_STATEMENT =
  /\b(secret|attach)\b|^\s*(set|reset|pragma)\b|\bpassword\s*=|\bidentified\b|\b(create|alter)\s+(user|role|login|server)\b|\b(remoteSecure|mysql|postgresql|s3|s3Cluster|gcs|azureBlobStorage|mongodb|redis|jdbc|odbc)\s*\(|\bremote\s*\((?!\s*,\s*\))/i;
const SECRET_LITERAL =
  /:\/\/[^\s'"/]*@|[?&;](token|key|sig|signature|password|access_token|accountkey|sharedaccesssignature|x-amz-[a-z-]+)=|(?:^|[^a-z0-9])(password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|auth[_-]?token|access[_-]?token)\s*=|\bbearer\s+\S|\beyJ[\w-]+\.[\w-]+\./i

// A value on a column named like a credential, as a grid's filter writes it.
const COMPARED_COLUMN = /(?:"([^"]+)"|`([^`]+)`|\[([^[\]]+)\]|([\w$-]+))\s*(?:=|<>|!=|(?:\bnot\s+)?(?:\blike\s|\bilike\s|\bin\s*\((?:\s*'•••'\s*,)*))\s*$/i;
const SECRET_COLUMN = /(?:^|_)(password|passwd|pwd|secret|token|apikey|api_key|jwt|bearer|credential|credentials|session|cookie|auth)(?:_|$)/;

/** How far back a literal looks for its column name. */
const SECRET_LOOKBACK = 200;
// A national, hex, bit or charset prefix is part of the value, not of the comparison before it.
const STRING_PREFIX = /(?<![\w$])(?:[nxb]|_[a-z0-9]+\s*)$/i;
// Listed values count as one, so a long list cannot push its column out of the lookback.
const MASKED_LIST_ITEM = /'•••'\s*,\s*$/;
const CALL_SEG = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[a-z_][a-z0-9_]*)';
const CALL_NAME_SUFFIX = new RegExp(`(?:${CALL_SEG}\\s*\\.\\s*){0,2}${CALL_SEG}\\s*$`, 'i');

function followsSecretColumn(sqlBefore: string): boolean {
  const match = COMPARED_COLUMN.exec(sqlBefore.slice(-SECRET_LOOKBACK));
  const name = match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4];
  if (!name) return false;
  const column = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s.-]+/g, '_').toLowerCase();
  return SECRET_COLUMN.test(column);
}

function followsSecretColumnCall(sqlBeforeParen: string): boolean {
  return followsSecretColumn(sqlBeforeParen.replace(CALL_NAME_SUFFIX, ''));
}

// Whatever the lexer made of the text, comments, quoted names and desynced strings included.
const URL_CREDENTIALS = /:\/\/[^\s'"`/]*@/g;
const SECRET_PAIR =
  /((?:^|[^a-z0-9])(?:password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|token)\s*=\s*|[?&;](?:key|sig|signature|accountkey|sharedaccesssignature|x-amz-[a-z-]+)=)(?!\s*')[^\s;&'"`,)*]+/gi;

const SQL_SAFE_VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  'null',
  'true',
  'false',
  'default',
  'current_timestamp',
  'current_date',
  'current_user',
]);
const SQL_BIND_PARAM = /^(?:[$:?]\d+|[:@][a-z_][a-z0-9_]*|\?)$/i;
const SECRET_SEGMENT_PREFIX_CI = /^(?:sk_|gh[pousr]_|xox|akia|asia)/i;
const SECRET_SEGMENT_PREFIX_CS = /^(?:eyJ|SG(?:$|_))/;
const ALTERNATING_CASE = /[a-z][A-Z][a-z][A-Z]|[A-Z][a-z][A-Z][a-z]/;
const QUALIFIER_SEGMENT = /^[a-z_][a-z_]*\d{0,2}$/i;
const COLUMN_SEGMENT = /^[a-z_][a-z_]*$/i;
const FUNCTION_SEGMENT = /^[a-z_][a-z0-9_]*$/i;
const PG_TYPE_CAST = /(?:::[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?(?:\[\])?)+$/i;

type TokenScanner = (text: string, i: number) => DialectToken | null;
const ALL_REDACT_ENGINES: readonly (SqlEngineKind | undefined)[] = ['mysql', 'clickhouse', 'sqlserver', undefined];

const hasSecretSegmentPrefix = (segment: string): boolean =>
  SECRET_SEGMENT_PREFIX_CI.test(segment) || SECRET_SEGMENT_PREFIX_CS.test(segment);

function isHighEntropySegment(segment: string): boolean {
  if (segment.length > 63 || ALTERNATING_CASE.test(segment)) return true;
  return (segment.match(/[a-z][A-Z]/g)?.length ?? 0) >= 3;
}

function isSafeQualifierSegment(segment: string): boolean {
  return QUALIFIER_SEGMENT.test(segment) && !hasSecretSegmentPrefix(segment) && !isHighEntropySegment(segment);
}

function isSafeColumnSegment(segment: string): boolean {
  return COLUMN_SEGMENT.test(segment) && !hasSecretSegmentPrefix(segment) && !isHighEntropySegment(segment);
}

function isSafeFunctionSegment(segment: string): boolean {
  return FUNCTION_SEGMENT.test(segment) && !hasSecretSegmentPrefix(segment) && !isHighEntropySegment(segment);
}

function isSafeFunctionName(name: string): boolean {
  const parts = name.split('.');
  if (parts.length < 1 || parts.length > 3) return false;
  return parts.every(isSafeFunctionSegment);
}

function isSafeFunctionCallName(name: string, start: number, flags: Uint8Array): boolean {
  const parts = name.split('.');
  if (parts.length < 1 || parts.length > 3) return false;
  let offset = start;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.startsWith('[') && part.endsWith(']')) {
      if (!isSafeFunctionSegment(part.slice(1, -1)) || (flags[offset]! & 1) !== 0) return false;
    } else {
      if (!isSafeFunctionSegment(part)) return false;
      for (let k = offset; k < offset + part.length; k += 1) {
        if (flags[k] !== 0) return false;
      }
    }
    offset += part.length;
    if (i < parts.length - 1) {
      if (flags[offset] !== 0) return false;
      offset += 1;
    }
  }
  return true;
}

function isSafeQualifiedIdentifier(rhs: string): boolean {
  const parts = rhs.split('.');
  if (parts.length < 2 || parts.length > 3) return false;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!isSafeQualifierSegment(parts[i]!)) return false;
  }
  return isSafeColumnSegment(parts[parts.length - 1]!);
}

function stripSafeTypeCast(token: string): string | null {
  const match = PG_TYPE_CAST.exec(token);
  if (!match) return token;
  const castParts = match[0].slice(2).split('::');
  for (const part of castParts) {
    const clean = part.endsWith('[]') ? part.slice(0, -2) : part;
    if (!isSafeFunctionName(clean)) return null;
  }
  return token.slice(0, match.index);
}

function isSafePlainRhsValue(token: string): boolean {
  const base = stripSafeTypeCast(token);
  if (!base) return false;
  return SQL_BIND_PARAM.test(base) || SQL_SAFE_VALUE_KEYWORDS.has(base.toLowerCase()) || isSafeQualifiedIdentifier(base);
}

const hasValidTrailingDelimiter = (text: string, end: number): boolean => end >= text.length || /[\s,;)*]/.test(text[end]!);
const hasValidCallCloseDelimiter = (text: string, closeParen: number): boolean =>
  closeParen + 1 >= text.length || /[\s,;.)*!=<>+\-/:|]/.test(text[closeParen + 1]!);

function isValidChainNextSegment(sql: string, dotIndex: number, remaining: number): boolean {
  const afterDot = sql.slice(dotIndex + 1, dotIndex + 72);
  const quoted = /^"([a-z_][a-z0-9_]*)"/i.exec(afterDot);
  if (quoted) {
    const nextEnd = dotIndex + 1 + quoted[0].length;
    const nextAfter = sql[nextEnd];
    const name = quoted[1]!;
    if (nextAfter === '.') return remaining > 1 && isSafeQualifierSegment(name) && isValidChainNextSegment(sql, nextEnd, remaining - 1);
    if (nextAfter === '(') return isSafeFunctionSegment(name);
    return isSafeColumnSegment(name) && (nextAfter === undefined || /[\s,;.)*!=<>+-]/.test(nextAfter));
  }
  const plain = /^([a-z_][a-z0-9_]*)/i.exec(afterDot);
  if (plain) {
    const nextEnd = dotIndex + 1 + plain[0].length;
    const nextAfter = sql[nextEnd];
    const name = plain[1]!;
    if (nextAfter === '.') return remaining > 1 && isSafeQualifierSegment(name) && isValidChainNextSegment(sql, nextEnd, remaining - 1);
    if (nextAfter === '(') return isSafeFunctionSegment(name);
    return isSafeColumnSegment(name) && (nextAfter === undefined || /[\s,;.)*!=<>+-]/.test(nextAfter));
  }
  return false;
}

/** True when a closed `"ident"` token in MySQL belongs to a qualified chain like `"s"."token"`. */
function isQualifiedDoubleQuotedIdentifier(sql: string, start: number, end: number): boolean {
  if (end - start < 3 || sql[start] !== '"' || sql[end - 1] !== '"') return false;
  const inner = sql.slice(start + 1, end - 1);
  if (!isSafeQualifierSegment(inner) && !isSafeColumnSegment(inner) && !isSafeFunctionSegment(inner)) return false;
  const beforeChar = sql[start - 1];
  const afterChar = sql[end];
  // Preceded by `"qual".` or `qual.` as the column, function, or middle segment of a chain.
  if (beforeChar === '.') {
    const beforeDot = sql.slice(Math.max(0, start - 72), start - 1);
    const quotedPrev = /"([a-z_][a-z0-9_]*)"$/i.exec(beforeDot);
    let prevName: string | undefined;
    if (quotedPrev) {
      const prevOpen = start - 1 - quotedPrev[0].length;
      if (prevOpen === 0 || /[\s.(,=<>!+*%|-]/.test(sql[prevOpen - 1]!)) prevName = quotedPrev[1];
    } else {
      const plainPrev = /([a-z_][a-z_]*\d{0,2})$/i.exec(beforeDot);
      if (plainPrev) {
        const prevStart = start - 1 - plainPrev[0].length;
        if (prevStart === 0 || /[\s.(,=<>!+*%|-]/.test(sql[prevStart - 1]!)) prevName = plainPrev[1];
      }
    }
    if (prevName && isSafeQualifierSegment(prevName)) {
      if (afterChar === '.') return isSafeQualifierSegment(inner) && isValidChainNextSegment(sql, end, 1);
      if (afterChar === '(') return isSafeFunctionSegment(inner);
      if (afterChar === undefined || /[\s,;.)*!=<>+-]/.test(afterChar)) return isSafeColumnSegment(inner);
    }
  }
  // Followed by `."col"` or `.col` as the qualifier segment of a chain.
  if (afterChar === '.' && isSafeQualifierSegment(inner) && (beforeChar === undefined || /[\s.(,=<>!+*%|-]/.test(beforeChar))) {
    return isValidChainNextSegment(sql, end, 2);
  }
  return false;
}

function scannersForEngines(engines: readonly (SqlEngineKind | undefined)[]): TokenScanner[] {
  const dialects = new Set<Dialect>();
  let includeGeneric = false;
  for (const engine of engines) {
    if (engine === 'mysql') {
      for (const d of MYSQL_DIALECTS) dialects.add(d);
    } else if (engine === 'clickhouse') {
      for (const d of CLICKHOUSE_DIALECTS) dialects.add(d);
    } else if (engine === 'sqlserver') {
      for (const d of SQLSERVER_DIALECTS) dialects.add(d);
    } else if (engine === 'sqlite') {
      dialects.add(BRACKET_DIALECTS[0]!);
    } else if (engine === 'libsql' || engine === 'd1') {
      dialects.add(BRACKET_DIALECTS[0]!);
      includeGeneric = true;
    } else {
      includeGeneric = true;
    }
  }
  const scanners: TokenScanner[] = [];
  for (const dialect of dialects) scanners.push((text, i) => dialectToken(text, i, dialect));
  if (includeGeneric) scanners.push(genericSqlToken);
  return scanners;
}

/**
 * Bitmask per offset across all applicable readings: bit 1 = comment, string, unclosed tail,
 * or interior of a quoted name (hard opaque); bit 2 = opening delimiter of a closed quoted name.
 */
function buildOpaqueFlags(text: string, engines: readonly (SqlEngineKind | undefined)[]): Uint8Array {
  const flags = new Uint8Array(text.length);
  const scanners = scannersForEngines(engines);
  const readings = [...new Set([text, text.replace(LONE_CR, ' ')])];
  for (const reading of readings) {
    for (const scan of scanners) {
      let i = 0;
      while (i < reading.length) {
        const token = scan(reading, i);
        if (!token) {
          i += 1;
          continue;
        }
        if (token.closed && token.kind === 'name') {
          flags[i]! |= 2;
          for (let k = i + 1; k < token.end; k += 1) flags[k]! |= 1;
          i = token.end;
        } else {
          const end = token.closed ? token.end : reading.length;
          for (let k = i; k < end; k += 1) flags[k]! |= 1;
          i = end;
        }
      }
    }
  }
  return flags;
}

/** Single-pass O(n) map from each closed-code `(` offset to its matching `)` offset, or -1. */
function buildMatchingParens(text: string, flags: Uint8Array): Int32Array {
  const match = new Int32Array(text.length);
  match.fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (flags[i] !== 0) continue;
    const ch = text[i];
    if (ch === '(') stack.push(i);
    else if (ch === ')' && stack.length > 0) match[stack.pop()!] = i;
  }
  return match;
}

function nextOpenParenAfter(text: string, from: number, flags: Uint8Array): number {
  let p = from;
  while (p < text.length && /\s/.test(text[p]!)) p += 1;
  return text[p] === '(' && flags[p] === 0 ? p : -1;
}

function isSafeBracketedIdentifierChain(rhs: string, rhsStart: number, flags: Uint8Array): boolean {
  const base = stripSafeTypeCast(rhs);
  if (!base) return false;
  if (base.length < rhs.length) {
    for (let k = rhsStart + base.length; k < rhsStart + rhs.length; k += 1) {
      if (flags[k] !== 0) return false;
    }
  }
  const parts = base.split('.');
  if (parts.length < 1 || parts.length > 3) return false;
  let offset = rhsStart;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const isLast = i === parts.length - 1;
    if (part.startsWith('[') && part.endsWith(']')) {
      const inner = part.slice(1, -1);
      const valid = isLast ? isSafeColumnSegment(inner) : isSafeQualifierSegment(inner);
      if (!valid || (flags[offset]! & 1) !== 0) return false;
    } else {
      if (parts.length === 1) return false;
      const valid = isLast ? isSafeColumnSegment(part) : isSafeQualifierSegment(part);
      if (!valid) return false;
      for (let k = offset; k < offset + part.length; k += 1) {
        if (flags[k] !== 0) return false;
      }
    }
    offset += part.length;
    if (!isLast) {
      if (flags[offset] !== 0) return false;
      offset += 1;
    }
  }
  return true;
}

function matchMixedChainAfterDot(
  text: string,
  start: number,
  existingSegments: number,
  flags: Uint8Array
): { end: number; lastInner: string } | null {
  let pos = start;
  let count = existingSegments;
  while (pos < text.length && count < 3) {
    const ch = text[pos];
    let inner: string;
    if (ch === '"' || ch === '`') {
      const close = text.indexOf(ch, pos + 1);
      if (close === -1) return null;
      inner = text.slice(pos + 1, close);
      pos = close + 1;
    } else if (ch === '[') {
      const close = text.indexOf(']', pos + 1);
      if (close === -1 || (flags[pos]! & 1) !== 0) return null;
      inner = text.slice(pos + 1, close);
      pos = close + 1;
    } else {
      const plain = /^[a-z_][a-z0-9_]*/i.exec(text.slice(pos, pos + 66));
      if (!plain) return null;
      inner = plain[0];
      for (let k = pos; k < pos + inner.length; k += 1) {
        if (flags[k] !== 0) return null;
      }
      pos += inner.length;
    }
    count += 1;
    if (text[pos] === '.') {
      if (!isSafeQualifierSegment(inner) || flags[pos] !== 0) return null;
      pos += 1;
      continue;
    }
    return { end: pos, lastInner: inner };
  }
  return null;
}

function secretPairExemptAdvance(
  text: string,
  matchStart: number,
  prefix: string,
  rhsStart: number,
  rhsEnd: number,
  flags: Uint8Array,
  getCloseParen: (openParen: number) => number
): number {
  const hasLeadingDelim = !/^[a-z]/i.test(prefix);
  let keyStart = hasLeadingDelim ? matchStart + 1 : matchStart;
  if (hasLeadingDelim) {
    const lead = prefix[0]!;
    if (lead === '_') {
      // Expand snake_case identifiers like `refresh_token` back to their true boundary.
      let identStart = matchStart;
      while (identStart > 0 && /[a-z0-9_]/i.test(text[identStart - 1]!)) identStart -= 1;
      if (identStart > 0 && !/[\s.(,]/.test(text[identStart - 1]!)) return -1;
      keyStart = identStart;
    } else if (!/[\s.(,]/.test(lead)) {
      return -1;
    }
  }
  for (let k = keyStart; k < rhsStart; k += 1) {
    if (flags[k] !== 0) return -1;
  }
  if ((flags[rhsStart]! & 1) !== 0) return -1;

  const rhs = text.slice(rhsStart, rhsEnd);
  const openParenOffset = rhs.indexOf('(');
  if (openParenOffset > 0) {
    const openParen = rhsStart + openParenOffset;
    if (flags[openParen] !== 0) return -1;
    const fnName = rhs.slice(0, openParenOffset);
    if (!isSafeFunctionCallName(fnName, rhsStart, flags)) return -1;
    const closeParen = getCloseParen(openParen);
    if (closeParen !== -1 && hasValidCallCloseDelimiter(text, closeParen)) {
      // Resume at `(` so `SECRET_PAIR` can still match an inner `(password=secret)` argument.
      return openParen;
    }
    return -1;
  }

  let rhsAllPlain = true;
  for (let k = rhsStart; k < rhsEnd; k += 1) {
    if (flags[k] !== 0) {
      rhsAllPlain = false;
      break;
    }
  }

  // Handle function calls with whitespace before `(` (e.g. `gen_random_uuid ()`, `[md5] ('x')`).
  const spacedOpenParen = nextOpenParenAfter(text, rhsEnd, flags);
  if (spacedOpenParen !== -1) {
    if (!isSafeFunctionCallName(rhs, rhsStart, flags)) return -1;
    const closeParen = getCloseParen(spacedOpenParen);
    return closeParen !== -1 && hasValidCallCloseDelimiter(text, closeParen) ? spacedOpenParen : -1;
  }

  if (rhsAllPlain) {
    const concatIdx = rhs.indexOf('||');
    if (concatIdx > 0) {
      const parts = rhs.split('||');
      const endsWithConcat = parts[parts.length - 1] === '';
      const values = endsWithConcat ? parts.slice(0, -1) : parts;
      if (values.length > 0 && values.every(isSafePlainRhsValue)) {
        const after = text[rhsEnd];
        const delimOk = endsWithConcat
          ? after === "'" || after === '"' || after === '`' || hasValidTrailingDelimiter(text, rhsEnd)
          : hasValidTrailingDelimiter(text, rhsEnd);
        if (delimOk) return rhsEnd;
      }
      return -1;
    }
    if (hasValidTrailingDelimiter(text, rhsEnd) && isSafePlainRhsValue(rhs)) {
      return rhsEnd;
    }
  }

  if (rhs.includes('[') && hasValidTrailingDelimiter(text, rhsEnd) && isSafeBracketedIdentifierChain(rhs, rhsStart, flags)) {
    return rhsEnd;
  }

  if (rhsAllPlain && rhs.endsWith('.') && (text[rhsEnd] === '"' || text[rhsEnd] === '`')) {
    const qualifiers = rhs.slice(0, -1).split('.');
    if (qualifiers.length >= 1 && qualifiers.length <= 2 && qualifiers.every(isSafeQualifierSegment)) {
      const chain = matchMixedChainAfterDot(text, rhsEnd, qualifiers.length, flags);
      if (chain) {
        const callParen = nextOpenParenAfter(text, chain.end, flags);
        if (callParen !== -1) {
          if (!isSafeFunctionSegment(chain.lastInner)) return -1;
          const closeParen = getCloseParen(callParen);
          return closeParen !== -1 && hasValidCallCloseDelimiter(text, closeParen) ? callParen : -1;
        }
        if (isSafeColumnSegment(chain.lastInner)) {
          let end = chain.end;
          const tailCast = /^((?:::[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?(?:\[\])?)+)/i.exec(text.slice(end, end + 80));
          if (tailCast && stripSafeTypeCast(`x${tailCast[1]}`) === 'x') {
            let castPlain = true;
            for (let k = end; k < end + tailCast[1]!.length; k += 1) {
              if (flags[k] !== 0) {
                castPlain = false;
                break;
              }
            }
            if (castPlain) end += tailCast[1]!.length;
          }
          if (text.startsWith('||', end) && flags[end] === 0 && flags[end + 1] === 0) return end + 2;
          if (hasValidTrailingDelimiter(text, end)) return end;
        }
      }
    }
  }

  return -1;
}

function secretPairSpans(text: string, engines: readonly (SqlEngineKind | undefined)[]): Span[] {
  const re = new RegExp(SECRET_PAIR.source, SECRET_PAIR.flags);
  let match = re.exec(text);
  if (!match) return [];
  const flags = buildOpaqueFlags(text, engines);
  let matchingParens: Int32Array | null = null;
  const getCloseParen = (openParen: number): number => {
    matchingParens ??= buildMatchingParens(text, flags);
    return matchingParens[openParen] ?? -1;
  };
  const spans: Span[] = [];
  while (match) {
    const matchStart = match.index;
    const prefix = match[1]!;
    const rhsStart = matchStart + prefix.length;
    const rhsEnd = matchStart + match[0].length;
    const advance = secretPairExemptAdvance(text, matchStart, prefix, rhsStart, rhsEnd, flags, getCloseParen);
    if (advance !== -1) {
      re.lastIndex = advance;
    } else {
      // If an unquoted value contains `(...)` glued to trailing chars like `p(ass)w0rd`, mask through the glued tail.
      let maskEnd = rhsEnd;
      const openIdx = text.slice(rhsStart, rhsEnd).indexOf('(');
      if (openIdx > 0) {
        const closeParen = getCloseParen(rhsStart + openIdx);
        if (closeParen !== -1 && !hasValidCallCloseDelimiter(text, closeParen)) {
          let tail = closeParen + 1;
          while (tail < text.length && !/[\s;&'"`,)*]/.test(text[tail]!)) tail += 1;
          if (tail > maskEnd) {
            maskEnd = tail;
            re.lastIndex = maskEnd;
          }
        }
      }
      spans.push([rhsStart, maskEnd, '•••']);
    }
    match = re.exec(text);
  }
  return spans;
}

function maskSecretFragments(text: string, engines: readonly (SqlEngineKind | undefined)[]): string {
  const urlMasked = text.replace(URL_CREDENTIALS, '://•••@');
  const spans = secretPairSpans(urlMasked, engines);
  if (spans.length === 0) return urlMasked;
  let out = '';
  let at = 0;
  for (const [start, end] of spans) {
    out += urlMasked.slice(at, start) + '•••';
    at = end;
  }
  return out + urlMasked.slice(at);
}

/** True when text still holds what `redactSqlSecrets` left in place of a value. */
export const hasMaskedSqlSecret = (sql: string): boolean => sql.includes('•••');

/** Masks credentials before SQL is stored in History, snippets, or `.lingua/sql` exports. */
export function redactSqlSecrets(sql: string, engine?: SqlEngineKind): string {
  return maskSpans(sql, secretSpansOn(sql, engine), [engine]);
}

/** A range to replace with `mask`, or with `'•••'` when it has none. */
type Span = [start: number, end: number, mask?: string];

/** What `engine` would mask in `sql`; spans may overlap. */
function secretSpansOn(sql: string, engine: SqlEngineKind | undefined): Span[] {
  const family = engine === 'sqlite' || engine === 'libsql' || engine === 'd1';
  const dialects = engine === 'sqlserver' ? SQLSERVER_DIALECTS : family ? BRACKET_DIALECTS : dialectsFor(engine);
  // Each ending of a line comment is judged on the original text: a second pass would read the first one's mask.
  return [...new Set([sql, sql.replace(LONE_CR, ' ')])].flatMap((text) => [
    ...(dialects ? dialectSecretSpans(text, dialects) : lexerSecretSpans(text)),
    // libSQL and D1 also keep what the generic lexer finds.
    ...(engine === 'libsql' || engine === 'd1' ? lexerSecretSpans(text) : []),
  ]);
}

function maskSpans(sql: string, spans: Span[], engines: readonly (SqlEngineKind | undefined)[]): string {
  const merged: Span[] = [];
  for (const [start, end, mask] of spans.sort((a, b) => a[0] - b[0])) {
    const open = merged.at(-1);
    if (open && start < open[1]) {
      open[1] = Math.max(open[1], end);
      // A range that takes in a literal is quoted.
      open[2] &&= mask;
    } else merged.push([start, end, mask]);
  }
  let out = '';
  let at = 0;
  for (const [start, end, mask = "'•••'"] of merged) {
    out += sql.slice(at, start) + mask;
    at = end;
  }
  return maskSecretFragments(out + sql.slice(at), engines);
}

/** The literals to mask, each judged by the masked text before it. */
function secretSpans(sql: string, literals: readonly Span[], secretStatement: boolean, nextToken: TokenScanner): Span[] {
  // Only the end of that text is read; keeping all of it made this quadratic.
  let before = '';
  let last = 0;
  let secretCallDepth = 0;
  const appendBefore = (chunk: string) => {
    before = (chunk.length >= SECRET_LOOKBACK ? chunk.slice(-SECRET_LOOKBACK) : before + chunk).slice(-SECRET_LOOKBACK);
  };
  return literals.filter(([start, end]) => {
    let pos = last;
    let plainStart = pos;
    const flushPlain = (to: number) => {
      if (to > plainStart) appendBefore(sql.slice(Math.max(plainStart, to - SECRET_LOOKBACK), to));
      plainStart = to;
    };
    while (pos < start) {
      const tok = nextToken(sql, pos);
      if (tok && (tok.kind === 'comment' || tok.kind === 'name')) {
        flushPlain(pos);
        const nextPos = Math.min(tok.end, start);
        appendBefore(tok.kind === 'comment' ? ' ' : sql.slice(Math.max(pos, nextPos - SECRET_LOOKBACK), nextPos));
        pos = nextPos;
        plainStart = pos;
        continue;
      }
      const ch = sql[pos];
      if (ch === '(') {
        flushPlain(pos);
        if (secretCallDepth > 0) secretCallDepth += 1;
        else if (followsSecretColumnCall(before)) secretCallDepth = 1;
        appendBefore('(');
        pos += 1;
        plainStart = pos;
        continue;
      }
      if (ch === ')') {
        flushPlain(pos);
        if (secretCallDepth > 0) secretCallDepth -= 1;
        appendBefore(')');
        pos += 1;
        plainStart = pos;
        continue;
      }
      pos += 1;
    }
    flushPlain(start);
    const beforeLiteral = before.replace(STRING_PREFIX, '');
    const token = sql.slice(start, end);
    const masked = secretStatement || secretCallDepth > 0 || SECRET_LITERAL.test(token) || followsSecretColumn(beforeLiteral);
    before = (masked ? `${beforeLiteral.replace(MASKED_LIST_ITEM, '')}'•••'` : beforeLiteral + token.slice(-SECRET_LOOKBACK)).slice(
      -SECRET_LOOKBACK
    );
    last = end;
    return masked;
  });
}

/** Literals as the generic lexer finds them. */
function lexerSecretSpans(sql: string): Span[] {
  const literals: Span[] = [];
  let i = 0;
  while (i < sql.length) {
    const token = genericSqlToken(sql, i);
    if (!token) {
      i += 1;
      continue;
    }
    if (token.kind === 'string') literals.push([i, token.end]);
    i = token.end;
  }
  return secretSpans(sql, literals, SECRET_STATEMENT.test(sqlCodeOnly(sql)), genericSqlToken);
}

const sameSpans = (a: readonly Span[], b: readonly Span[]): boolean =>
  a.length === b.length && a.every(([start, end], i) => start === b[i]![0] && end === b[i]![1]);

/** Every span that is a string under any reading of the quotes; an unclosed one runs to the end. */
function dialectSecretSpans(sql: string, dialects: readonly Dialect[]): Span[] {
  const scans = dialects.map((dialect) => ({ dialect, scan: dialectScan(sql, dialect, true) }));
  const inLiteral = new Uint8Array(sql.length);
  for (const { scan } of scans) for (const [start, end] of scan.literals) inLiteral.fill(1, start, end);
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
  const secretStatement = scans.some(({ scan }) => SECRET_STATEMENT.test(scan.code));
  // Run every dialect with its own comment/token scanner even when literal spans match (e.g. nested vs flat comments).
  const perDialect = scans.flatMap(({ dialect, scan }) =>
    secretSpans(sql, scan.literals, secretStatement, (text, pos) => dialectToken(text, pos, dialect))
  );
  if (scans.length <= 1 || scans.some(({ scan }) => sameSpans(scan.literals, literals))) return perDialect;
  const defaultScanner: TokenScanner = (text, pos) => dialectToken(text, pos, dialects[0]!);
  return [...secretSpans(sql, literals, secretStatement, defaultScanner), ...perDialect];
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
  const values = unquotedSecretSpans(sql, ALL_REDACT_ENGINES);
  // 1 marks where a value starts, 2 the rest of it.
  const inValue = new Uint8Array(sql.length);
  for (const [from, to] of values) {
    if (from === to) continue;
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
  const literals = ALL_REDACT_ENGINES.flatMap((engine) => secretSpansOn(sql, engine)).filter((span) => !opensNoQuote(span));
  const masked = maskSpans(sql, [...literals, ...values], ALL_REDACT_ENGINES);
  return masked === sql ? sql : ALL_REDACT_ENGINES.reduce((text, engine) => redactSqlSecrets(text, engine), masked);
}

/** True when the code (outside strings and comments) already has a WHERE clause. */
export function hasWhereClause(sql: string): boolean {
  return /\bwhere\b/i.test(sqlCodeOnly(sql));
}
