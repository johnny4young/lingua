import type { SqlEngineKind } from './sqlConnections';
import { splitSqlStatements, statementAtOffset } from './sqlStatements';

export interface SqlFunctionInfo {
  name: string;
  schemaName?: string;
  kind?: 'scalar' | 'aggregate' | 'table' | 'macro' | 'table_macro';
  params?: string;
  returnType?: string;
  description?: string;
  overloads?: number;
}

export type SqlFunctionEntry = string | SqlFunctionInfo;

export interface SqlCompletionTable {
  name: string;
  sqlName?: string;
  schemaName?: string;
  rowCount?: number;
  columns?: ReadonlyArray<{ name: string; type: string }>;
}

interface SqlScopeColumn {
  name: string;
  type: string;
  /** Present and true only when a mixed-case identifier came from the catalog or a quoted token. */
  quoted?: true;
}

const HAS_UPPERCASE = /[A-Z]/;

interface SqlScopeCte {
  name: string;
  quoted?: boolean;
  columns: ReadonlyArray<SqlScopeColumn>;
}

export interface SqlStatementScope {
  /** Map from lowercase alias or table reference to resolved catalog table or CTE. */
  relationsByAlias: ReadonlyMap<
    string,
    | { kind: 'table'; table: SqlCompletionTable }
    | { kind: 'cte'; cte: SqlScopeCte }
  >;
  /** Lowercase catalog table names referenced in FROM/JOIN/UPDATE/INTO. */
  referencedTableKeys: ReadonlySet<string>;
  /** CTEs declared in WITH (...) of the active statement. */
  ctes: ReadonlyArray<SqlScopeCte>;
}

const NON_ALIAS_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'FETCH',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'CROSS',
  'NATURAL',
  'ASOF',
  'SEMI',
  'ANTI',
  'POSITIONAL',
  'LATERAL',
  'ON',
  'USING',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'WINDOW',
  'QUALIFY',
  'PIVOT',
  'UNPIVOT',
  'SAMPLE',
  'TABLESAMPLE',
  'SET',
  'VALUES',
  'RETURNING',
  'INTO',
  'UPDATE',
  'DELETE',
  'INSERT',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AND',
  'OR',
  'NOT',
  'AS',
]);

/**
 * Replaces comments and single-quoted string contents with spaces of equal
 * length so character offsets remain 1:1 with the source statement, and
 * reports whether `cursorOffset` sits inside a string literal or comment.
 */
export function scanSqlMask(
  sql: string,
  cursorOffset: number
): { masked: string; insideLiteralOrComment: boolean } {
  // UTF-16 units, not code points, so indexes match `sql[i]` and editor offsets.
  const chars = sql.split('');
  let i = 0;
  let insideLiteralOrComment = false;
  const n = sql.length;

  const blankRange = (start: number, end: number) => {
    for (let k = start; k < end; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
  };

  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Line comment: -- ...
    if (ch === '-' && next === '-') {
      const start = i;
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      if (cursorOffset >= start + 2 && cursorOffset <= i) {
        insideLiteralOrComment = true;
      }
      blankRange(start, i);
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      const closed = i < n;
      const innerEnd = i;
      if (closed) i += 2;
      if (cursorOffset >= start + 2 && (closed ? cursorOffset <= innerEnd : cursorOffset <= n)) {
        insideLiteralOrComment = true;
      }
      blankRange(start, i);
      continue;
    }

    // Single-quoted string: '...' with '' or \' escapes
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < n) {
        if (sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          break;
        }
        i += 1;
      }
      const closed = i < n && sql[i] === "'";
      const innerEnd = i;
      if (closed) i += 1;
      if (cursorOffset >= start + 1 && (closed ? cursorOffset <= innerEnd : cursorOffset <= n)) {
        insideLiteralOrComment = true;
      }
      blankRange(start, i);
      continue;
    }

    // Double-quoted identifier: skip over so `--` or `'` inside `"a--b"` is not misread.
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    i += 1;
  }

  return { masked: chars.join(''), insideLiteralOrComment };
}

function unquoteIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  if (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/``/g, '`');
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\]\]/g, ']');
  }
  return trimmed;
}

function matchCatalogTable(
  rawRef: string,
  tables: ReadonlyArray<SqlCompletionTable>
): SqlCompletionTable | undefined {
  const parts = rawRef
    .split('.')
    .map((part) => unquoteIdentifier(part))
    .filter((part) => part.length > 0);
  if (parts.length === 0) return undefined;
  if (parts.length >= 2) {
    const schema = parts[parts.length - 2]!.toLowerCase();
    const tableName = parts[parts.length - 1]!.toLowerCase();
    return tables.find((candidate) => {
      const candidateSchema = (candidate.schemaName ?? 'main').toLowerCase();
      const candidateSql = (candidate.sqlName ?? candidate.name).toLowerCase();
      return (
        (candidateSchema === schema && candidateSql === tableName) ||
        candidate.name.toLowerCase() === `${schema}.${tableName}`
      );
    });
  }
  const bare = parts[0]!.toLowerCase();
  return tables.find(
    (candidate) =>
      candidate.name.toLowerCase() === bare ||
      (candidate.sqlName ?? candidate.name).toLowerCase() === bare
  );
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function inferSimpleSelectColumns(
  body: string,
  tables: ReadonlyArray<SqlCompletionTable>,
  priorCtes: ReadonlyMap<string, SqlScopeCte>
): ReadonlyArray<SqlScopeColumn> {
  const selectMatch = /\bSELECT\s+(?:DISTINCT\s+)?/i.exec(body);
  if (!selectMatch) return [];
  const listStart = selectMatch.index + selectMatch[0].length;
  // Find top-level FROM
  let depth = 0;
  let fromIndex = -1;
  let fromTableRef: string | null = null;
  for (let i = listStart; i < body.length; i++) {
    const ch = body[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && /^FROM\b/i.test(body.slice(i)) && (i === 0 || /\s/.test(body[i - 1]!))) {
      fromIndex = i;
      const rest = body.slice(i + 4);
      const refMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*|"[^"]+")(?:\s*\.\s*([A-Za-z_][A-Za-z0-9_]*|"[^"]+"))?/.exec(rest);
      if (refMatch) {
        fromTableRef = refMatch[2] ? `${refMatch[1]}.${refMatch[2]}` : refMatch[1]!;
      }
      break;
    }
  }
  const selectClause = (fromIndex >= 0 ? body.slice(listStart, fromIndex) : body.slice(listStart)).trim();
  if (!selectClause) return [];

  const sourceColumns = new Map<string, SqlScopeColumn>();
  if (fromTableRef) {
    const cleanFrom = unquoteIdentifier(fromTableRef).toLowerCase();
    const priorCte = priorCtes.get(cleanFrom);
    if (priorCte) {
      for (const col of priorCte.columns) {
        sourceColumns.set(col.name.toLowerCase(), col);
      }
    } else {
      const matched = matchCatalogTable(fromTableRef, tables);
      for (const col of matched?.columns ?? []) {
        sourceColumns.set(col.name.toLowerCase(), {
          name: col.name,
          type: col.type,
          ...(HAS_UPPERCASE.test(col.name) ? { quoted: true } : {}),
        });
      }
    }
  }

  if (selectClause === '*') {
    return Array.from(sourceColumns.values());
  }

  // Split top-level comma items
  const items: string[] = [];
  let itemStart = 0;
  depth = 0;
  for (let i = 0; i < selectClause.length; i++) {
    const ch = selectClause[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      items.push(selectClause.slice(itemStart, i));
      itemStart = i + 1;
    }
  }
  items.push(selectClause.slice(itemStart));

  const cols: SqlScopeColumn[] = [];
  const seen = new Set<string>();
  for (const rawItem of items) {
    const item = rawItem.trim();
    if (!item) continue;
    if (item === '*') {
      for (const [key, col] of sourceColumns.entries()) {
        if (!seen.has(key)) {
          seen.add(key);
          cols.push(col);
        }
      }
      continue;
    }
    const asMatch = /\bAS\s+([A-Za-z_][A-Za-z0-9_]*|"[^"]+")\s*$/i.exec(item);
    if (asMatch) {
      const rawAlias = asMatch[1]!;
      const name = unquoteIdentifier(rawAlias);
      const key = name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        const wasQuoted = rawAlias.startsWith('"') && HAS_UPPERCASE.test(name);
        cols.push({
          name,
          type: sourceColumns.get(key)?.type ?? 'EXPR',
          ...(wasQuoted ? { quoted: true } : {}),
        });
      }
      continue;
    }
    const bareMatch = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*|"[^"]+")\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*|"[^"]+")$/.exec(item);
    if (bareMatch) {
      const rawIdent = bareMatch[1]!;
      const name = unquoteIdentifier(rawIdent);
      const key = name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        const sourceCol = sourceColumns.get(key);
        const wasQuoted = rawIdent.startsWith('"');
        const resolvedName = wasQuoted ? name : (sourceCol?.name ?? name);
        const needsQuote = (wasQuoted || sourceCol?.quoted === true) && HAS_UPPERCASE.test(resolvedName);
        cols.push({
          name: resolvedName,
          type: sourceCol?.type ?? 'COLUMN',
          ...(needsQuote ? { quoted: true } : {}),
        });
      }
    }
  }
  return cols;
}

function extractCtes(
  maskedSql: string,
  tables: ReadonlyArray<SqlCompletionTable>
): SqlScopeCte[] {
  const withMatch = /^\s*WITH\s+(?:RECURSIVE\s+)?/i.exec(maskedSql);
  if (!withMatch) return [];
  let cursor = withMatch[0].length;
  const ctes: SqlScopeCte[] = [];
  const byName = new Map<string, SqlScopeCte>();

  while (cursor < maskedSql.length) {
    const rest = maskedSql.slice(cursor);
    const header = /^\s*([A-Za-z_][A-Za-z0-9_]*|"[^"]+")\s*/.exec(rest);
    if (!header) break;
    const rawHeader = header[1]!;
    const cteName = unquoteIdentifier(rawHeader);
    const cteQuoted = rawHeader.startsWith('"');
    cursor += header[0].length;

    let explicitCols: SqlScopeColumn[] | null = null;
    // Optional CTE column list: cte_name (a, b) AS (...)
    if (maskedSql[cursor] === '(') {
      const closeCols = findMatchingParen(maskedSql, cursor);
      if (closeCols < 0) break;
      explicitCols = maskedSql
        .slice(cursor + 1, closeCols)
        .split(',')
        .map((part) => {
          const trimmed = part.trim();
          const colName = unquoteIdentifier(trimmed);
          const wasQuoted = /^["`[]/.test(trimmed) && HAS_UPPERCASE.test(colName);
          return {
            name: colName,
            type: 'COLUMN',
            ...(wasQuoted ? { quoted: true as const } : {}),
          };
        })
        .filter((part) => part.name.length > 0);
      cursor = closeCols + 1;
    }

    const asHeader = /^\s*AS\s*(?:(?:NOT\s+)?MATERIALIZED\s*)?\(/i.exec(maskedSql.slice(cursor));
    if (!asHeader) break;
    const openParen = cursor + asHeader[0].length - 1;
    const closeParen = findMatchingParen(maskedSql, openParen);
    const body = closeParen >= 0 ? maskedSql.slice(openParen + 1, closeParen) : maskedSql.slice(openParen + 1);
    const inferred = explicitCols ?? inferSimpleSelectColumns(body, tables, byName);
    const entry: SqlScopeCte = { name: cteName, quoted: cteQuoted, columns: inferred };
    ctes.push(entry);
    byName.set(cteName.toLowerCase(), entry);

    if (closeParen < 0) break;
    cursor = closeParen + 1;
    const comma = /^\s*,\s*/.exec(maskedSql.slice(cursor));
    if (!comma) break;
    cursor += comma[0].length;
  }

  return ctes;
}

const IDENT_TOKEN = `(?:[A-Za-z_][A-Za-z0-9_]*|"[^"]+"|\`[^\`]+\`|\\[[^\\]]+\\])`;
const TABLE_REF_PATTERN = new RegExp(
  `\\b(FROM|JOIN|UPDATE|INTO)\\s+(${IDENT_TOKEN}(?:\\s*\\.\\s*${IDENT_TOKEN})?)(?:\\s+(?:AS\\s+)?(${IDENT_TOKEN}))?`,
  'gi'
);
const COMMA_JOIN_PATTERN = new RegExp(
  `^\\s*,\\s*(${IDENT_TOKEN}(?:\\s*\\.\\s*${IDENT_TOKEN})?)(?:\\s+(?:AS\\s+)?(${IDENT_TOKEN}))?`,
  'i'
);

function maskNonEnclosingParens(masked: string, cursorOffset: number): string {
  const stack: number[] = [];
  const pairs: Array<{ open: number; close: number }> = [];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '(') stack.push(i);
    else if (masked[i] === ')' && stack.length > 0) {
      pairs.push({ open: stack.pop()!, close: i });
    }
  }
  if (pairs.length === 0) return masked;
  const chars = masked.split('');
  for (const { open, close } of pairs) {
    if (cursorOffset > open && cursorOffset <= close) continue;
    for (let k = open + 1; k < close; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
  }
  return chars.join('');
}

/**
 * Extracts CTEs, referenced catalog tables, and table/CTE aliases from the
 * statement containing `offset`.
 */
const MAX_COMPLETION_SCAN_CHARS = 64_000;

export function analyzeSqlStatementScope(
  fullSql: string,
  offset: number,
  tables: ReadonlyArray<SqlCompletionTable>,
  engine?: SqlEngineKind
): { scope: SqlStatementScope; statementMasked: string; statementOffset: number; insideLiteralOrComment: boolean } {
  const statements = splitSqlStatements(fullSql, engine);
  const picked = statementAtOffset(statements, offset);
  const rawStart = picked ? picked.statement.start : 0;
  const rawText = picked ? fullSql.slice(picked.statement.start, picked.statement.end) : fullSql;
  const statementText =
    rawText.length > MAX_COMPLETION_SCAN_CHARS
      ? rawText.slice(0, MAX_COMPLETION_SCAN_CHARS)
      : rawText;
  const statementOffset = Math.max(0, Math.min(statementText.length, offset - rawStart));

  const { masked, insideLiteralOrComment } = scanSqlMask(statementText, statementOffset);
  const ctes = extractCtes(masked, tables);
  const cteByName = new Map(ctes.map((cte) => [cte.name.toLowerCase(), cte]));
  const visibleScopeSql = maskNonEnclosingParens(masked, statementOffset);

  const relationsByAlias = new Map<
    string,
    { kind: 'table'; table: SqlCompletionTable } | { kind: 'cte'; cte: SqlScopeCte }
  >();
  const referencedTableKeys = new Set<string>();

  const registerRelation = (rawRef: string, rawAlias: string | undefined) => {
    const cleanRef = unquoteIdentifier(rawRef);
    const refLower = cleanRef.toLowerCase();
    const aliasCandidate = rawAlias ? unquoteIdentifier(rawAlias) : undefined;
    const validAlias =
      aliasCandidate && !NON_ALIAS_KEYWORDS.has(aliasCandidate.toUpperCase())
        ? aliasCandidate.toLowerCase()
        : undefined;

    const cte = cteByName.get(refLower);
    if (cte) {
      relationsByAlias.set(refLower, { kind: 'cte', cte });
      if (validAlias) relationsByAlias.set(validAlias, { kind: 'cte', cte });
      return;
    }

    const table = matchCatalogTable(rawRef, tables);
    if (table) {
      const tableKey = table.name.toLowerCase();
      referencedTableKeys.add(tableKey);
      relationsByAlias.set(tableKey, { kind: 'table', table });
      relationsByAlias.set((table.sqlName ?? table.name).toLowerCase(), { kind: 'table', table });
      if (validAlias) relationsByAlias.set(validAlias, { kind: 'table', table });
    }
  };

  TABLE_REF_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TABLE_REF_PATTERN.exec(visibleScopeSql)) !== null) {
    const clause = match[1]!.toUpperCase();
    registerRelation(match[2]!, match[3]);

    // Support comma-separated FROM tables: FROM events e, orgs o
    if (clause === 'FROM') {
      let tailCursor = match.index + match[0].length;
      while (tailCursor < visibleScopeSql.length) {
        const commaMatch = COMMA_JOIN_PATTERN.exec(visibleScopeSql.slice(tailCursor));
        if (!commaMatch) break;
        registerRelation(commaMatch[1]!, commaMatch[2]);
        tailCursor += commaMatch[0].length;
      }
    }
  }

  return {
    scope: { relationsByAlias, referencedTableKeys, ctes },
    statementMasked: masked,
    statementOffset,
    insideLiteralOrComment,
  };
}

/**
 * Checks whether the text right before the current word ends with `qualifier.`
 * (for example `e.`, `"events".`, or `main.events.`), ignoring numeric decimals
 * such as `1250.5`.
 */
export function extractDotQualifier(lineBeforeWord: string): string | null {
  if (!lineBeforeWord.endsWith('.')) return null;
  const withoutDot = lineBeforeWord.slice(-257, -1);
  // Reject numeric literals like `SELECT 1250.`
  if (/(?:^|[^A-Za-z0-9_"])\d+$/.test(withoutDot)) return null;
  const match = new RegExp(`(${IDENT_TOKEN}(?:\\.${IDENT_TOKEN})?)$`).exec(withoutDot);
  if (!match) return null;
  return match[1]!;
}

export function formatMarkdownInlineCode(text: string): string {
  const sanitized = text.replace(/[\r\n]+/g, ' ');
  return sanitized.includes('`') ? `\`\` ${sanitized} \`\`` : `\`${sanitized}\``;
}

export function normalizeFunctionEntry(entry: SqlFunctionEntry): SqlFunctionInfo {
  return typeof entry === 'string' ? { name: entry } : entry;
}

function formatFunctionSignature(fn: SqlFunctionInfo): string {
  if (fn.params === undefined) return `${fn.name}()`;
  const parts = fn.params
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const compactParams = parts.length > 4 ? `${parts.slice(0, 3).join(', ')}, …` : parts.join(', ');
  return `${fn.name}(${compactParams})`;
}

export interface SqlFunctionCopy {
  functionKinds?: Partial<
    Record<'function' | 'scalar' | 'aggregate' | 'table' | 'macro' | 'table_macro', string>
  >;
  formatOverloads?: (count: number) => string;
}

export function formatFunctionDetail(fn: SqlFunctionInfo, copy?: SqlFunctionCopy): string {
  const sig = fn.params !== undefined ? `(${formatCompactParams(fn.params)})` : '';
  const ret = fn.returnType ? ` → ${fn.returnType}` : '';
  const rawKind = fn.kind ?? 'function';
  const kind = copy?.functionKinds?.[rawKind] ?? rawKind.replace('_', ' ');
  return `${sig}${ret}${sig || ret ? ' · ' : ''}${kind}`;
}

function formatCompactParams(params: string): string {
  const parts = params
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 4 ? `${parts.slice(0, 3).join(', ')}, …` : parts.join(', ');
}

export function formatFunctionHoverMarkdown(fn: SqlFunctionInfo, copy?: SqlFunctionCopy): string {
  const signature = formatFunctionSignature(fn);
  const returnSuffix = fn.returnType ? ` → ${formatMarkdownInlineCode(fn.returnType)}` : '';
  const metaParts: string[] = [];
  if (fn.kind) {
    metaParts.push(copy?.functionKinds?.[fn.kind] ?? fn.kind.replace('_', ' '));
  }
  if (fn.overloads && fn.overloads > 1) {
    metaParts.push(
      copy?.formatOverloads ? copy.formatOverloads(fn.overloads) : `${fn.overloads} overloads`
    );
  }
  const metaLine = metaParts.length > 0 ? `\n\n*${metaParts.join(' · ')}*` : '';
  const descLine = fn.description ? `\n\n${fn.description}` : '';
  return `**${formatMarkdownInlineCode(signature)}**${returnSuffix}${metaLine}${descLine}`;
}
