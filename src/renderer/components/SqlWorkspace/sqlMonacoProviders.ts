import type { Monaco } from '@monaco-editor/react';
import {
  analyzeSqlStatementScope,
  extractDotQualifier,
  formatFunctionDetail,
  formatFunctionHoverMarkdown,
  formatMarkdownInlineCode,
  normalizeFunctionEntry,
  type SqlCompletionTable,
  type SqlFunctionCopy,
  type SqlFunctionEntry,
  type SqlFunctionInfo,
} from '../../../shared/sqlCompletionContext';
import type { SqlEngineKind } from '../../../shared/sqlConnections';
import { sqlDialect } from '../../../shared/sqlDialect';
import { quoteSqlIdentifier, quoteSqlTableReference } from './sqlResultFormatters';

type SqlCompletionProvider = Parameters<
  Monaco['languages']['registerCompletionItemProvider']
>[1];
type ProvideCompletionItems = NonNullable<
  SqlCompletionProvider['provideCompletionItems']
>;
type SqlCompletionModel = Parameters<ProvideCompletionItems>[0];
type SqlCompletionPosition = Parameters<ProvideCompletionItems>[1];
type SqlCompletionContext = Parameters<ProvideCompletionItems>[2];

type SqlHoverProvider = Parameters<Monaco['languages']['registerHoverProvider']>[1];
type ProvideHover = NonNullable<SqlHoverProvider['provideHover']>;
type SqlHoverModel = Parameters<ProvideHover>[0];
type SqlHoverPosition = Parameters<ProvideHover>[1];

const LOWER_SNAKE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const SAFE_ASCII_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SQL_RESERVED_IDENTIFIERS = new Set([
  'ALL',
  'ALTER',
  'ANALYZE',
  'AND',
  'ANTI',
  'ANY',
  'ARRAY',
  'AS',
  'ASC',
  'ASOF',
  'ASYMMETRIC',
  'AUTHORIZATION',
  'BETWEEN',
  'BINARY',
  'BOTH',
  'BY',
  'CASE',
  'CAST',
  'CHECK',
  'COLLATE',
  'COLUMN',
  'CONSTRAINT',
  'CREATE',
  'CROSS',
  'CURRENT_CATALOG',
  'CURRENT_DATE',
  'CURRENT_ROLE',
  'CURRENT_SCHEMA',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'CURRENT_USER',
  'DATABASE',
  'DEFAULT',
  'DEFERRABLE',
  'DELETE',
  'DESC',
  'DESCRIBE',
  'DISTINCT',
  'DO',
  'DROP',
  'ELSE',
  'END',
  'EXCEPT',
  'EXISTS',
  'EXPLAIN',
  'FALSE',
  'FETCH',
  'FILTER',
  'FOR',
  'FOREIGN',
  'FROM',
  'FULL',
  'GLOB',
  'GRANT',
  'GROUP',
  'HAVING',
  'ILIKE',
  'IN',
  'INDEX',
  'INITIALLY',
  'INNER',
  'INSERT',
  'INTERSECT',
  'INTERVAL',
  'INTO',
  'IS',
  'JOIN',
  'KEY',
  'LATERAL',
  'LEADING',
  'LEFT',
  'LIKE',
  'LIMIT',
  'LOCALTIME',
  'LOCALTIMESTAMP',
  'MERGE',
  'NATURAL',
  'NOT',
  'NULL',
  'OFFSET',
  'ON',
  'ONLY',
  'OR',
  'ORDER',
  'OUTER',
  'OVER',
  'PARTITION',
  'PIVOT',
  'PLACING',
  'POSITIONAL',
  'PRAGMA',
  'PRIMARY',
  'QUALIFY',
  'REFERENCES',
  'RETURNING',
  'REVOKE',
  'RIGHT',
  'SAMPLE',
  'SCHEMA',
  'SELECT',
  'SEMI',
  'SESSION_USER',
  'SET',
  'SHOW',
  'SIMILAR',
  'SOME',
  'SUMMARIZE',
  'SYMMETRIC',
  'TABLE',
  'TABLESAMPLE',
  'THEN',
  'TO',
  'TOP',
  'TRAILING',
  'TRUE',
  'TRUNCATE',
  'UNION',
  'UNIQUE',
  'UNPIVOT',
  'UPDATE',
  'USER',
  'USING',
  'VALUES',
  'VARIADIC',
  'VIEW',
  'WHEN',
  'WHERE',
  'WINDOW',
  'WITH',
]);

const SQL_KEYWORD_SUGGESTIONS: readonly string[] = [
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'LEFT JOIN',
  'INNER JOIN',
  'GROUP BY',
  'ORDER BY',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'DISTINCT',
  'AS',
  'ON',
  'AND',
  'OR',
  'INSERT INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE TABLE',
  'DROP TABLE',
  'WITH',
  'UNION',
  'UNION ALL',
];

function padSortIndex(index: number): string {
  return String(index).padStart(4, '0');
}

function isReservedSqlIdentifier(name: string, engine: SqlEngineKind | undefined): boolean {
  const upper = name.toUpperCase();
  if (SQL_RESERVED_IDENTIFIERS.has(upper)) return true;
  return sqlDialect(engine).keywords.some((kw) => !kw.includes(' ') && kw.toUpperCase() === upper);
}

function formatIdentifierInsert(
  name: string,
  engine: SqlEngineKind | undefined,
  preserveCase = true
): string {
  const validShape = preserveCase
    ? LOWER_SNAKE_IDENTIFIER.test(name)
    : SAFE_ASCII_IDENTIFIER.test(name);
  return validShape && !isReservedSqlIdentifier(name, engine)
    ? name
    : quoteSqlIdentifier(name, engine);
}

function unquoteSingleSegment(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).replaceAll('``', '`');
  }
  if (trimmed.length >= 2 && trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).replaceAll(']]', ']');
  }
  return trimmed;
}

function unquoteQualifierSegments(qualifier: string): string {
  const segments: string[] = [];
  let current = '';
  let quoteChar: '"' | '`' | ']' | null = null;
  for (let i = 0; i < qualifier.length; i++) {
    const ch = qualifier[i]!;
    if (quoteChar !== null) {
      current += ch;
      if (ch === quoteChar) {
        if (qualifier[i + 1] === quoteChar) {
          current += qualifier[i + 1]!;
          i += 1;
        } else {
          quoteChar = null;
        }
      }
      continue;
    }
    if (ch === '.') {
      segments.push(unquoteSingleSegment(current));
      current = '';
      continue;
    }
    if (ch === '"') quoteChar = '"';
    else if (ch === '`') quoteChar = '`';
    else if (ch === '[') quoteChar = ']';
    current += ch;
  }
  segments.push(unquoteSingleSegment(current));
  return segments.join('.').toLowerCase();
}

function escapeSnippetPlaceholderSql(text: string): string {
  return text.replaceAll("'", "''").replace(/[\\$}]/g, '\\$&');
}

function stripSurroundingIdentifierQuotes(
  beforeWord: string,
  afterWord: string
): { before: string; after: string } {
  const open = beforeWord.at(-1);
  const close = afterWord[0];
  if (
    (open === '"' && close === '"') ||
    (open === '`' && close === '`') ||
    (open === '[' && close === ']')
  ) {
    return { before: beforeWord.slice(0, -1), after: afterWord.slice(1) };
  }
  return { before: beforeWord, after: afterWord };
}

function resolveKeywordRange(
  keyword: string,
  lineBeforeWord: string,
  baseRange: { startLineNumber: number; endLineNumber: number; startColumn: number; endColumn: number }
) {
  if (!keyword.includes(' ') || !lineBeforeWord) return baseRange;
  const words = keyword.split(' ');
  for (let prefixLen = words.length - 1; prefixLen >= 1; prefixLen--) {
    const prefixPattern = new RegExp(
      `(?:^|\\s)(${words.slice(0, prefixLen).join('\\s+')}\\s+)$`,
      'i'
    );
    const match = prefixPattern.exec(lineBeforeWord);
    if (match?.[1]) {
      return {
        ...baseRange,
        startColumn: Math.max(1, baseRange.startColumn - match[1].length),
      };
    }
  }
  return baseRange;
}

interface SqlLanguageProviderConnection {
  id: string;
  name: string;
  engine: string;
  env?: string;
}

export interface SqlLanguageProviderCopy extends SqlFunctionCopy {
  table: string;
  cte: string;
  remoteDetail: string;
  remoteSnippetConnectionPlaceholder: string;
  remoteSnippetQueryPlaceholder: string;
  remoteDoc: string;
  remoteHover: string;
  formatRows: (count: number) => string;
  formatMoreColumns: (count: number) => string;
}

const DEFAULT_PROVIDER_COPY: SqlLanguageProviderCopy = {
  table: 'table',
  cte: 'CTE',
  remoteDetail: 'remote(connection, query) · cross-source table',
  remoteSnippetConnectionPlaceholder: 'connection',
  remoteSnippetQueryPlaceholder: 'SELECT * FROM table',
  remoteDoc:
    "Runs a read-only `SELECT` on a saved or session connection and joins the staged rows in Local DuckDB.\n\nExample: `FROM remote('app_prod', 'SELECT id, mrr_usd FROM orgs')`",
  remoteHover:
    "**`remote(connection, query)`** · cross-source table\n\nStreams a read-only `SELECT` from a saved or session connection into Local DuckDB without exposing connection secrets to SQL.",
  formatRows: (count) => `${count.toLocaleString()} ${count === 1 ? 'row' : 'rows'}`,
  formatMoreColumns: (count) => `+${count} more`,
};

export interface SqlLanguageProviderRefs {
  getTables: () => ReadonlyArray<SqlCompletionTable>;
  getDialect: () => {
    engine?: SqlEngineKind;
    functions?: ReadonlyArray<SqlFunctionEntry>;
  };
  getConnections?: () => ReadonlyArray<SqlLanguageProviderConnection>;
  getCopy?: () => SqlLanguageProviderCopy;
  isOwnedModel?: (model: unknown) => boolean;
}

export function createSqlCompletionProvider(
  monaco: Monaco,
  refs: SqlLanguageProviderRefs
): SqlCompletionProvider {
  return {
    triggerCharacters: ['.', "'"],
    provideCompletionItems: (
      completionModel: SqlCompletionModel,
      position: SqlCompletionPosition,
      context: SqlCompletionContext
    ) => {
      if (refs.isOwnedModel && !refs.isOwnedModel(completionModel)) {
        return { suggestions: [] };
      }
      const triggerChar = (context as { triggerCharacter?: string } | undefined)?.triggerCharacter;
      const word = completionModel.getWordUntilPosition(position);
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };

      const tables = refs.getTables();
      const { engine, functions } = refs.getDialect();
      const copy = refs.getCopy?.() ?? DEFAULT_PROVIDER_COPY;
      const fullSql =
        typeof completionModel.getValue === 'function' ? completionModel.getValue() : '';
      const cursorOffset =
        typeof completionModel.getOffsetAt === 'function'
          ? completionModel.getOffsetAt(position)
          : 0;
      const lineContent =
        typeof completionModel.getLineContent === 'function'
          ? completionModel.getLineContent(position.lineNumber)
          : '';
      const lineBeforeWord = lineContent.slice(0, Math.max(0, word.startColumn - 1));

      const { scope, insideLiteralOrComment } = analyzeSqlStatementScope(
        fullSql,
        cursorOffset,
        tables,
        engine
      );
      if (insideLiteralOrComment) {
        if (engine === undefined) {
          const lineBeforeCursor = lineContent.slice(0, Math.max(0, position.column - 1));
          const remoteArgMatch = /(?<![.\w$])remote\s*\(\s*'([^']*)$/i.exec(lineBeforeCursor);
          const connections = refs.getConnections?.() ?? [];
          if (remoteArgMatch && connections.length > 0) {
            const remoteKeywordOffset = Math.max(0, cursorOffset - remoteArgMatch[0].length);
            const keywordState = analyzeSqlStatementScope(
              fullSql,
              remoteKeywordOffset,
              [],
              engine
            );
            if (!keywordState.insideLiteralOrComment) {
              const lowerCounts = new Map<string, number>();
              for (const conn of connections) {
                const key = conn.name.toLowerCase();
                lowerCounts.set(key, (lowerCounts.get(key) ?? 0) + 1);
              }
              const typedArg = remoteArgMatch[1] ?? '';
              const startColumn = Math.max(1, position.column - typedArg.length);
              const argRange = {
                startLineNumber: position.lineNumber,
                endLineNumber: position.lineNumber,
                startColumn,
                endColumn: position.column,
              };
              return {
                suggestions: connections.map((conn, index) => {
                  const duplicateName = (lowerCounts.get(conn.name.toLowerCase()) ?? 0) > 1;
                  const targetValue = duplicateName ? conn.id : conn.name;
                  return {
                    label: duplicateName ? `${conn.name} (${conn.id})` : conn.name,
                    kind: monaco.languages.CompletionItemKind.Value,
                    insertText: targetValue.replaceAll("'", "''"),
                    detail: `${conn.engine}${conn.env ? ` · ${conn.env}` : ''}`,
                    sortText: `0_${padSortIndex(index)}_${conn.name.toLowerCase()}`,
                    range: argRange,
                  };
                }),
              };
            }
          }
        }
        return { suggestions: [] };
      }

      if (triggerChar === "'") {
        return { suggestions: [] };
      }

      const qualifier = extractDotQualifier(lineBeforeWord);
      if (qualifier !== null) {
        const cleanQualifier = unquoteQualifierSegments(qualifier);
        const relation =
          scope.relationsByAlias.get(cleanQualifier) ??
          scope.relationsByAlias.get(qualifier.toLowerCase());
        if (relation) {
          const ownerName = relation.kind === 'table' ? relation.table.name : relation.cte.name;
          const columns =
            relation.kind === 'table' ? (relation.table.columns ?? []) : relation.cte.columns;
          return {
            suggestions: columns.map((column, index) => ({
              label: column.name,
              kind: monaco.languages.CompletionItemKind.Field,
              insertText: formatIdentifierInsert(
                column.name,
                engine,
                relation.kind === 'table'
                  ? true
                  : 'quoted' in column && column.quoted === true
              ),
              detail: `${column.type} · ${ownerName}`,
              sortText: `0_${padSortIndex(index)}_${column.name.toLowerCase()}`,
              range,
            })),
          };
        }

        // Schema-qualified completion: `lingua_ledger.` or `analytics.`
        if (!qualifier.includes('.')) {
          const schemaTables = tables.filter(
            (table) => (table.schemaName ?? 'main').toLowerCase() === cleanQualifier
          );
          const schemaFunctions = (functions ?? [])
            .map(normalizeFunctionEntry)
            .filter((fn) => (fn.schemaName ?? 'main').toLowerCase() === cleanQualifier);
          if (schemaTables.length > 0 || schemaFunctions.length > 0) {
            return {
              suggestions: [
                ...schemaTables.map((table, index) => {
                  const rawName = table.sqlName ?? table.name;
                  return {
                    label: rawName,
                    kind: monaco.languages.CompletionItemKind.Struct,
                    insertText: formatIdentifierInsert(rawName, engine),
                    detail: `${copy.table} · ${cleanQualifier}`,
                    sortText: `0_${padSortIndex(index)}_${rawName.toLowerCase()}`,
                    range,
                  };
                }),
                ...schemaFunctions.map((fn, index) => ({
                  label: fn.name,
                  kind: monaco.languages.CompletionItemKind.Function,
                  insertText: formatIdentifierInsert(fn.name, engine),
                  detail: formatFunctionDetail(fn, copy),
                  ...(fn.description ? { documentation: { value: fn.description } } : {}),
                  sortText: `1_${padSortIndex(index)}_${fn.name.toLowerCase()}`,
                  range,
                })),
              ],
            };
          }
        }

        return { suggestions: [] };
      }

      const cteSuggestions = scope.ctes.map((cte) => ({
        label: cte.name,
        kind: monaco.languages.CompletionItemKind.Struct,
        insertText: formatIdentifierInsert(cte.name, engine, cte.quoted === true),
        detail: copy.cte,
        sortText: `1_0_${cte.name.toLowerCase()}`,
        range,
      }));

      const tableSuggestions = tables.map((table) => ({
        label: table.name,
        kind: monaco.languages.CompletionItemKind.Struct,
        insertText: quoteSqlTableReference(
          table.sqlName ?? table.name,
          table.schemaName,
          engine
        ),
        detail: copy.table,
        sortText: `1_1_${table.name.toLowerCase()}`,
        range,
      }));

      const columnDetails = new Map<
        string,
        {
          label: string;
          type: string;
          tables: string[];
          referenced: boolean;
          preserveCase: boolean;
        }
      >();
      // Collect CTE columns from CTEs referenced in FROM/JOIN first
      for (const cte of scope.ctes) {
        if (!scope.relationsByAlias.has(cte.name.toLowerCase())) continue;
        for (const column of cte.columns) {
          const key = column.name.toLowerCase();
          if (!columnDetails.has(key)) {
            columnDetails.set(key, {
              label: column.name,
              type: column.type,
              tables: [cte.name],
              referenced: true,
              preserveCase: column.quoted === true,
            });
          }
        }
      }
      for (const table of tables) {
        const isReferenced = scope.referencedTableKeys.has(table.name.toLowerCase());
        for (const column of table.columns ?? []) {
          const key = column.name.toLowerCase();
          const existing = columnDetails.get(key);
          if (existing) {
            if (!existing.tables.includes(table.name)) {
              existing.tables.push(table.name);
            }
            if (isReferenced) existing.referenced = true;
          } else {
            columnDetails.set(key, {
              label: column.name,
              type: column.type,
              tables: [table.name],
              referenced: isReferenced,
              preserveCase: true,
            });
          }
        }
      }

      const columnSuggestions = Array.from(columnDetails.values()).map((column) => ({
        label: column.label,
        kind: monaco.languages.CompletionItemKind.Field,
        insertText: formatIdentifierInsert(column.label, engine, column.preserveCase),
        detail:
          column.tables.length > 1
            ? `${column.type} · ${column.tables.join(', ')}`
            : `${column.type} · ${column.tables[0]}`,
        sortText: `${column.referenced ? '0' : '2'}_${column.label.toLowerCase()}`,
        range,
      }));

      const functionSuggestions = (functions ?? []).map((entry) => {
        const fn: SqlFunctionInfo = normalizeFunctionEntry(entry);
        const displayLabel = fn.schemaName ? `${fn.schemaName}.${fn.name}` : fn.name;
        const insertText = fn.schemaName
          ? quoteSqlTableReference(fn.name, fn.schemaName, engine)
          : SAFE_ASCII_IDENTIFIER.test(fn.name)
            ? fn.name
            : quoteSqlIdentifier(fn.name, engine);
        return {
          label: displayLabel,
          kind: monaco.languages.CompletionItemKind.Function,
          insertText,
          detail: formatFunctionDetail(fn, copy),
          ...(fn.description ? { documentation: { value: fn.description } } : {}),
          sortText: `3_${fn.schemaName ? '1' : '0'}_${displayLabel.toLowerCase()}`,
          range,
        };
      });

      const fnLowerSet = new Set(
        (functions ?? []).map((entry) => normalizeFunctionEntry(entry).name.toLowerCase())
      );
      const keywords = [
        ...new Set([...SQL_KEYWORD_SUGGESTIONS, ...sqlDialect(engine).keywords]),
      ].filter((kw) => !fnLowerSet.has(kw.toLowerCase()));
      const keywordSuggestions = keywords.map((keyword) => ({
        label: keyword,
        kind: monaco.languages.CompletionItemKind.Keyword,
        insertText: keyword,
        sortText: `4_${keyword.toLowerCase()}`,
        range: resolveKeywordRange(keyword, lineBeforeWord, range),
      }));

      const snippetRule = monaco.languages.CompletionItemInsertTextRule?.InsertAsSnippet;
      const crossSourceSuggestion =
        engine === undefined
          ? [
              {
                label: 'remote',
                kind: monaco.languages.CompletionItemKind.Function,
                insertText: snippetRule
                  ? `remote('\${1:${escapeSnippetPlaceholderSql(copy.remoteSnippetConnectionPlaceholder)}}', '\${2:${escapeSnippetPlaceholderSql(copy.remoteSnippetQueryPlaceholder)}}')`
                  : 'remote',
                ...(snippetRule ? { insertTextRules: snippetRule } : {}),
                detail: copy.remoteDetail,
                documentation: {
                  value: copy.remoteDoc,
                },
                sortText: '1_2_remote',
                range,
              },
            ]
          : [];

      return {
        suggestions: [
          ...cteSuggestions,
          ...tableSuggestions,
          ...crossSourceSuggestion,
          ...columnSuggestions,
          ...functionSuggestions,
          ...keywordSuggestions,
        ],
      };
    },
  };
}

function renderTableHoverMarkdown(
  table: SqlCompletionTable,
  copy: SqlLanguageProviderCopy
): string {
  const rowSuffix =
    typeof table.rowCount === 'number' ? ` · ${copy.formatRows(table.rowCount)}` : '';
  const cols = table.columns ?? [];
  const previewCols = cols
    .slice(0, 8)
    .map((c) => `${formatMarkdownInlineCode(c.name)} ${c.type}`)
    .join(', ');
  const moreCols = cols.length > 8 ? `, ${copy.formatMoreColumns(cols.length - 8)}` : '';
  const displayName =
    table.schemaName && table.schemaName !== 'main' && !table.name.includes('.')
      ? `${table.schemaName}.${table.sqlName ?? table.name}`
      : table.name;
  return `**${formatMarkdownInlineCode(displayName)}** · ${copy.table}${rowSuffix}${previewCols ? `\n\n${previewCols}${moreCols}` : ''}`;
}

export function createSqlHoverProvider(
  monaco: Monaco,
  refs: SqlLanguageProviderRefs
): SqlHoverProvider {
  return {
    provideHover: (hoverModel: SqlHoverModel, position: SqlHoverPosition) => {
      if (refs.isOwnedModel && !refs.isOwnedModel(hoverModel)) return null;
      if (typeof hoverModel.getWordAtPosition !== 'function') return null;
      const word = hoverModel.getWordAtPosition(position);
      if (!word || !word.word) return null;

      const fullSql = typeof hoverModel.getValue === 'function' ? hoverModel.getValue() : '';
      const offset =
        typeof hoverModel.getOffsetAt === 'function' ? hoverModel.getOffsetAt(position) : 0;
      const tables = refs.getTables();
      const { engine, functions } = refs.getDialect();
      const copy = refs.getCopy?.() ?? DEFAULT_PROVIDER_COPY;
      const { scope, insideLiteralOrComment } = analyzeSqlStatementScope(
        fullSql,
        offset,
        tables,
        engine
      );
      if (insideLiteralOrComment) return null;

      const lineContent =
        typeof hoverModel.getLineContent === 'function'
          ? hoverModel.getLineContent(position.lineNumber)
          : '';
      const rawBeforeWord = lineContent.slice(0, Math.max(0, word.startColumn - 1));
      const rawAfterWord = lineContent.slice(Math.max(0, word.endColumn - 1));
      const { before: beforeWord, after: afterWord } = stripSurroundingIdentifierQuotes(
        rawBeforeWord,
        rawAfterWord
      );
      const range = new monaco.Range(
        position.lineNumber,
        word.startColumn,
        position.lineNumber,
        word.endColumn
      );

      // Qualified column or schema-qualified table/function hover
      const qualifier = extractDotQualifier(beforeWord);
      if (qualifier !== null) {
        const cleanQualifier = unquoteQualifierSegments(qualifier);
        const relation =
          scope.relationsByAlias.get(cleanQualifier) ??
          scope.relationsByAlias.get(qualifier.toLowerCase());
        if (relation) {
          const ownerName = relation.kind === 'table' ? relation.table.name : relation.cte.name;
          const columns =
            relation.kind === 'table' ? (relation.table.columns ?? []) : relation.cte.columns;
          const col = columns.find((c) => c.name.toLowerCase() === word.word.toLowerCase());
          if (col) {
            return {
              range,
              contents: [
                {
                  value: `**${formatMarkdownInlineCode(`${ownerName}.${col.name}`)}** · ${formatMarkdownInlineCode(col.type)}`,
                },
              ],
            };
          }
        }
        if (!qualifier.includes('.')) {
          const wordLower = word.word.toLowerCase();
          const followedByParen = /^\s*\(/.test(afterWord);
          const schemaFn = (functions ?? [])
            .map(normalizeFunctionEntry)
            .find(
              (fn) =>
                (fn.schemaName ?? 'main').toLowerCase() === cleanQualifier &&
                fn.name.toLowerCase() === wordLower
            );
          const schemaTable = tables.find(
            (candidate) =>
              (candidate.schemaName ?? 'main').toLowerCase() === cleanQualifier &&
              ((candidate.sqlName ?? candidate.name).toLowerCase() === wordLower ||
                candidate.name.toLowerCase() === `${cleanQualifier}.${wordLower}`)
          );
          if (schemaFn && (followedByParen || !schemaTable)) {
            return {
              range,
              contents: [{ value: formatFunctionHoverMarkdown(schemaFn, copy) }],
            };
          }
          if (schemaTable) {
            return {
              range,
              contents: [{ value: renderTableHoverMarkdown(schemaTable, copy) }],
            };
          }
        }
        return null;
      }

      const tokenLower = word.word.toLowerCase();
      const followedByParen = /^\s*\(/.test(afterWord);

      if (engine === undefined && tokenLower === 'remote' && followedByParen) {
        return {
          range,
          contents: [{ value: copy.remoteHover }],
        };
      }

      // Function hover (prefer `main` over non-main when unqualified)
      const normalizedFns = (functions ?? []).map(normalizeFunctionEntry);
      const matchedFn =
        normalizedFns.find((fn) => !fn.schemaName && fn.name.toLowerCase() === tokenLower) ??
        normalizedFns.find((fn) => fn.name.toLowerCase() === tokenLower);
      if (matchedFn && (followedByParen || matchedFn.description || matchedFn.params !== undefined)) {
        return {
          range,
          contents: [{ value: formatFunctionHoverMarkdown(matchedFn, copy) }],
        };
      }

      // Table or alias hover
      const relation =
        scope.relationsByAlias.get(tokenLower) ??
        (() => {
          const table = tables.find(
            (candidate) =>
              candidate.name.toLowerCase() === tokenLower ||
              (candidate.sqlName ?? candidate.name).toLowerCase() === tokenLower
          );
          return table ? ({ kind: 'table', table } as const) : undefined;
        })();

      if (relation) {
        if (relation.kind === 'cte') {
          const previewCols = relation.cte.columns
            .slice(0, 8)
            .map((c) => `${formatMarkdownInlineCode(c.name)} ${c.type}`)
            .join(', ');
          const moreCols =
            relation.cte.columns.length > 8
              ? `, ${copy.formatMoreColumns(relation.cte.columns.length - 8)}`
              : '';
          return {
            range,
            contents: [
              {
                value: `**${formatMarkdownInlineCode(relation.cte.name)}** · ${copy.cte}${previewCols ? `\n\n${previewCols}${moreCols}` : ''}`,
              },
            ],
          };
        }
        return {
          range,
          contents: [{ value: renderTableHoverMarkdown(relation.table, copy) }],
        };
      }

      return null;
    },
  };
}
