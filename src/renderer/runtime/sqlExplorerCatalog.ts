import type { SqlFunctionInfo } from '../../shared/sqlCompletionContext';
import { parseLocalCopyOrigin } from '../../shared/sqlCopyToLocal';
import type { DuckDbConnection } from './duckdbClient';
import type {
  SqlCatalog,
  SqlSchemaColumn,
  SqlSchemaMacro,
  SqlSchemaTable,
} from '../components/SqlWorkspace/sqlExplorerModel';

const IDENTIFIER_FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_FUNCTION_KINDS = new Set([
  'scalar',
  'aggregate',
  'table',
  'macro',
  'table_macro',
]);

const displayName = (schema: unknown, table: string) =>
  typeof schema === 'string' && schema !== 'main' ? `${schema}.${table}` : table;

/**
 * Reads what the Explorer shows from the Local engine. Tables, columns,
 * row counts and macros are separate probes; a failing optional probe
 * leaves its part empty instead of failing the whole refresh.
 */
export async function loadSqlCatalog(connection: DuckDbConnection): Promise<SqlCatalog> {
  const { rows } = await connection.query(
    'SELECT table_schema, table_name, table_type FROM information_schema.tables ' +
      "WHERE table_schema NOT IN ('pg_catalog') " +
      'ORDER BY table_schema, table_name'
  );
  const tables = new Map<string, SqlSchemaTable>();
  const systemViews: string[] = [];
  for (const row of rows) {
    const schema = row['table_schema'];
    const table = row['table_name'];
    if (typeof table !== 'string') continue;
    if (schema === 'information_schema') {
      systemViews.push(table);
      continue;
    }
    const kind = row['table_type'] === 'VIEW' ? 'view' : 'table';
    tables.set(displayName(schema, table), {
      name: displayName(schema, table),
      sqlName: table,
      kind,
      ...(typeof schema === 'string' && schema !== 'main' ? { schemaName: schema } : {}),
    });
  }

  try {
    const columnRows = await connection.query(
      'SELECT table_schema, table_name, column_name, data_type ' +
        'FROM information_schema.columns ' +
        "WHERE table_schema NOT IN ('information_schema', 'pg_catalog') " +
        'ORDER BY table_schema, table_name, ordinal_position'
    );
    const columnsByTable = new Map<string, SqlSchemaColumn[]>();
    for (const row of columnRows.rows) {
      const table = row['table_name'];
      const column = row['column_name'];
      if (typeof table !== 'string' || typeof column !== 'string') continue;
      const key = displayName(row['table_schema'], table);
      const list = columnsByTable.get(key) ?? [];
      list.push({
        name: column,
        type: typeof row['data_type'] === 'string' ? row['data_type'] : 'UNKNOWN',
      });
      columnsByTable.set(key, list);
    }
    for (const [key, columns] of columnsByTable) {
      const table = tables.get(key);
      if (table) table.columns = columns;
    }
  } catch {
    // Tables still render, name-only.
  }

  try {
    const sizes = await connection.query(
      'SELECT schema_name, table_name, estimated_size, comment FROM duckdb_tables() WHERE NOT internal'
    );
    for (const row of sizes.rows) {
      const tableName = row['table_name'];
      if (typeof tableName !== 'string') continue;
      const table = tables.get(displayName(row['schema_name'], tableName));
      const size = Number(row['estimated_size']);
      if (table && Number.isFinite(size)) table.rowCount = size;
      const copiedFrom = parseLocalCopyOrigin(row['comment']);
      if (table && copiedFrom) table.copiedFrom = copiedFrom;
    }
  } catch {
    // No counts on engines without duckdb_tables().
  }

  const macros: SqlSchemaMacro[] = [];
  const functionsByQualifiedName = new Map<string, SqlFunctionInfo>();
  const seenMacros = new Set<string>();
  const recordMacro = (schemaName: string, name: string) => {
    const macroKey = `${schemaName.toLowerCase()}.${name.toLowerCase()}`;
    if (!seenMacros.has(macroKey)) {
      seenMacros.add(macroKey);
      macros.push({ schemaName, name });
    }
  };
  try {
    const fnRows = await connection.query(
      'WITH dedup AS (' +
        'SELECT DISTINCT schema_name, function_name, function_type, ' +
        "array_to_string(parameters, ', ') AS raw_params, varargs, return_type, description, internal " +
        'FROM duckdb_functions() ' +
        // User macros of ATTACHed databases stay listed, as the macro-only probe listed them.
        "WHERE (database_name IN (current_database(), 'system', 'temp') " +
        "OR (NOT internal AND function_type IN ('macro', 'table_macro'))) " +
        "AND schema_name NOT IN ('pg_catalog', 'information_schema') " +
        "AND function_type IN ('scalar', 'aggregate', 'table', 'macro', 'table_macro')" +
        '), ranked AS (' +
        'SELECT schema_name, function_name, function_type, ' +
        "CASE WHEN raw_params IS NOT NULL AND raw_params <> '' THEN raw_params " +
        "WHEN varargs IS NOT NULL AND varargs <> '' THEN '...' ELSE '' END AS params, " +
        'return_type, description, ' +
        'row_number() OVER (' +
        'PARTITION BY schema_name, lower(function_name) ' +
        "ORDER BY (description IS NOT NULL AND description <> '') DESC, " +
        "(raw_params IS NOT NULL AND raw_params <> '') DESC, " +
        "length(coalesce(raw_params, '')) ASC, return_type ASC NULLS LAST" +
        ') AS rn, ' +
        'count(*) OVER (PARTITION BY schema_name, lower(function_name))::INTEGER AS overloads, ' +
        "bool_or(NOT internal AND function_type IN ('macro', 'table_macro')) OVER (" +
        'PARTITION BY schema_name, lower(function_name)' +
        ') AS is_user_macro ' +
        'FROM dedup' +
        ') ' +
        'SELECT schema_name, function_name, function_type, params, return_type, description, is_user_macro, overloads ' +
        'FROM ranked WHERE rn = 1 ORDER BY schema_name, function_name'
    );
    for (const row of fnRows.rows) {
      const schemaName = row['schema_name'];
      const name = row['function_name'];
      if (typeof schemaName !== 'string' || typeof name !== 'string') continue;
      const rawKind = typeof row['function_type'] === 'string' ? row['function_type'] : undefined;
      const isUserMacroField = row['is_user_macro'] ?? row['user_defined'];
      const isMacro =
        isUserMacroField === true ||
        (isUserMacroField == null &&
          row['internal'] !== true &&
          (rawKind === undefined || rawKind === 'macro' || rawKind === 'table_macro'));
      if (isMacro) {
        recordMacro(schemaName, name);
      }
      if (!IDENTIFIER_FUNCTION_NAME.test(name)) continue;
      const qualifiedKey = `${schemaName.toLowerCase()}.${name.toLowerCase()}`;
      const kind =
        rawKind && VALID_FUNCTION_KINDS.has(rawKind)
          ? (rawKind as SqlFunctionInfo['kind'])
          : isMacro
            ? 'macro'
            : undefined;
      const params = typeof row['params'] === 'string' ? row['params'] : undefined;
      const returnType = typeof row['return_type'] === 'string' && row['return_type'].length > 0 ? row['return_type'] : undefined;
      const description = typeof row['description'] === 'string' && row['description'].length > 0 ? row['description'] : undefined;
      const overloads = typeof row['overloads'] === 'number' && Number.isFinite(row['overloads']) ? row['overloads'] : undefined;
      functionsByQualifiedName.set(qualifiedKey, {
        name,
        ...(schemaName !== 'main' ? { schemaName } : {}),
        ...(kind ? { kind } : {}),
        ...(params !== undefined ? { params } : {}),
        ...(returnType ? { returnType } : {}),
        ...(description ? { description } : {}),
        ...(overloads ? { overloads } : {}),
      });
    }
  } catch {
    try {
      const macroRows = await connection.query(
        'SELECT DISTINCT schema_name, function_name FROM duckdb_functions() ' +
          "WHERE NOT internal AND function_type IN ('macro', 'table_macro') " +
          'ORDER BY schema_name, function_name'
      );
      for (const row of macroRows.rows) {
        const schemaName = row['schema_name'];
        const name = row['function_name'];
        if (typeof schemaName === 'string' && typeof name === 'string') {
          recordMacro(schemaName, name);
        }
      }
    } catch {
      // Macros and function metadata are optional.
    }
  }

  return {
    tables: [...tables.values()],
    macros,
    systemViews,
    functions: [...functionsByQualifiedName.values()],
  };
}
