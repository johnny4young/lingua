import type { Monaco } from '@monaco-editor/react';
import {
  analyzeSqlStatementScope,
  extractDotQualifier,
  formatFunctionDetail,
  formatFunctionHoverMarkdown,
  formatMarkdownInlineCode,
  normalizeFunctionEntry,
  type SqlCompletionTable,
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

const SAFE_BARE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

function formatColumnInsert(name: string, engine: SqlEngineKind | undefined): string {
  return SAFE_BARE_IDENTIFIER.test(name) ? name : quoteSqlIdentifier(name, engine);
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

export interface SqlLanguageProviderRefs {
  getTables: () => ReadonlyArray<SqlCompletionTable>;
  getDialect: () => {
    engine?: SqlEngineKind;
    functions?: ReadonlyArray<SqlFunctionEntry>;
  };
  getConnections?: () => ReadonlyArray<SqlLanguageProviderConnection>;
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
        const cleanQualifier = qualifier.replace(/^["`[]|["`\]]$/g, '').toLowerCase();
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
              insertText: formatColumnInsert(column.name, engine),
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
                    insertText: SAFE_BARE_IDENTIFIER.test(rawName)
                      ? rawName
                      : quoteSqlIdentifier(rawName, engine),
                    detail: `table · ${cleanQualifier}`,
                    sortText: `0_${padSortIndex(index)}_${rawName.toLowerCase()}`,
                    range,
                  };
                }),
                ...schemaFunctions.map((fn, index) => ({
                  label: fn.name,
                  kind: monaco.languages.CompletionItemKind.Function,
                  insertText: formatColumnInsert(fn.name, engine),
                  detail: formatFunctionDetail(fn),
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
        insertText: formatColumnInsert(cte.name, engine),
        detail: 'CTE',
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
        detail: 'table',
        sortText: `1_1_${table.name.toLowerCase()}`,
        range,
      }));

      const columnDetails = new Map<
        string,
        { label: string; type: string; tables: string[]; referenced: boolean }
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
            });
          }
        }
      }

      const columnSuggestions = Array.from(columnDetails.values()).map((column) => ({
        label: column.label,
        kind: monaco.languages.CompletionItemKind.Field,
        insertText: formatColumnInsert(column.label, engine),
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
          : fn.name;
        return {
          label: displayLabel,
          kind: monaco.languages.CompletionItemKind.Function,
          insertText,
          detail: formatFunctionDetail(fn),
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
                  ? "remote('${1:connection}', '${2:SELECT * FROM table}')"
                  : 'remote',
                ...(snippetRule ? { insertTextRules: snippetRule } : {}),
                detail: 'remote(connection, query) · cross-source table',
                documentation: {
                  value:
                    "Runs a read-only `SELECT` on a saved or session connection and joins the staged rows in Local DuckDB.\n\nExample: `FROM remote('app_prod', 'SELECT id, mrr_usd FROM orgs')`",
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
      const beforeWord = lineContent.slice(0, Math.max(0, word.startColumn - 1));
      const afterWord = lineContent.slice(Math.max(0, word.endColumn - 1));
      const range = new monaco.Range(
        position.lineNumber,
        word.startColumn,
        position.lineNumber,
        word.endColumn
      );

      // Qualified column hover: `e.gross_amount`
      const qualifier = extractDotQualifier(beforeWord);
      if (qualifier !== null) {
        const cleanQualifier = qualifier.replace(/^["`[]|["`\]]$/g, '').toLowerCase();
        const relation = scope.relationsByAlias.get(cleanQualifier);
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
          const schemaFn = (functions ?? [])
            .map(normalizeFunctionEntry)
            .find(
              (fn) =>
                (fn.schemaName ?? 'main').toLowerCase() === cleanQualifier &&
                fn.name.toLowerCase() === word.word.toLowerCase()
            );
          if (schemaFn) {
            return {
              range,
              contents: [{ value: formatFunctionHoverMarkdown(schemaFn) }],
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
          contents: [
            {
              value:
                "**`remote(connection, query)`** · cross-source table\n\nStreams a read-only `SELECT` from a saved or session connection into Local DuckDB without exposing connection secrets to SQL.",
            },
          ],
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
          contents: [{ value: formatFunctionHoverMarkdown(matchedFn) }],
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
          return {
            range,
            contents: [
              {
                value: `**${formatMarkdownInlineCode(relation.cte.name)}** · CTE${previewCols ? `\n\n${previewCols}` : ''}`,
              },
            ],
          };
        }
        const table = relation.table;
        const rowSuffix =
          typeof table.rowCount === 'number' ? ` · ${table.rowCount.toLocaleString()} rows` : '';
        const cols = table.columns ?? [];
        const previewCols = cols
          .slice(0, 8)
          .map((c) => `${formatMarkdownInlineCode(c.name)} ${c.type}`)
          .join(', ');
        const moreCols = cols.length > 8 ? `, +${cols.length - 8} more` : '';
        return {
          range,
          contents: [
            {
              value: `**${formatMarkdownInlineCode(table.name)}** · table${rowSuffix}${previewCols ? `\n\n${previewCols}${moreCols}` : ''}`,
            },
          ],
        };
      }

      return null;
    },
  };
}
