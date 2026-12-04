/**
 * DuckDB catalog introspection over its built-in `duckdb_*()` system functions.
 * Schema and object names travel as `?` bind parameters, never interpolated SQL.
 */

import {
  MAX_INTROSPECT_COLUMNS,
  MAX_INTROSPECT_OBJECTS,
  type SqlDbColumnInfo,
  type SqlDbIndexInfo,
  type SqlDbIntrospect,
  type SqlDbIntrospectResult,
  type SqlDbObjectInfo,
  type SqlDbObjectKind,
} from '../sqlDb';
import type { CatalogQuery } from './postgres';

const EXCLUDED_DATABASES = `database_name NOT IN ('system', 'temp')`;
const EXCLUDED_SCHEMAS = `schema_name NOT IN ('information_schema', 'pg_catalog')`;

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (value && typeof value === 'object' && 'items' in value && Array.isArray((value as { items: unknown[] }).items)) {
    return (value as { items: unknown[] }).items.map((item) => String(item));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const body = trimmed.slice(1, -1).trim();
      if (!body) return [];
      const parts: string[] = [];
      let cur = '';
      let depth = 0;
      let quote: "'" | '"' | null = null;
      for (let i = 0; i < body.length; i += 1) {
        const ch = body[i]!;
        if (quote) {
          cur += ch;
          if (ch === quote && body[i + 1] === quote) {
            cur += body[i + 1]!;
            i += 1;
          } else if (ch === quote) {
            quote = null;
          }
          continue;
        }
        if (ch === "'" || ch === '"') {
          quote = ch;
          cur += ch;
        } else if (ch === '(' || ch === '[') {
          depth += 1;
          cur += ch;
        } else if (ch === ')' || ch === ']') {
          depth = Math.max(0, depth - 1);
          cur += ch;
        } else if (ch === ',' && depth === 0) {
          parts.push(cur.trim().replace(/^['"]|['"]$/g, ''));
          cur = '';
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) parts.push(cur.trim().replace(/^['"]|['"]$/g, ''));
      return parts;
    }
  }
  return [];
}

/** Extracts planner cardinality from DuckDB `EXPLAIN (FORMAT JSON)` rows. */
export function duckdbExplainRowEstimate(rows: ReadonlyArray<Record<string, unknown>>): number | null {
  for (const row of rows) {
    const raw = row.explain_value ?? Object.values(row)[1];
    if (typeof raw !== 'string') continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const estimate = findCardinality(parsed, true);
      if (estimate !== null) return estimate;
    } catch {
      /* next row */
    }
  }
  return null;
}

function findCardinality(node: unknown, isRoot: boolean): number | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findCardinality(item, isRoot);
      if (found !== null) return found;
    }
    return null;
  }
  if (!node || typeof node !== 'object') return null;
  const record = node as { name?: unknown; extra_info?: Record<string, unknown>; children?: unknown[] };
  const opName = typeof record.name === 'string' ? record.name.trim().toUpperCase() : '';
  const isModifyRoot = isRoot && /^(INSERT|UPDATE|DELETE)\b/.test(opName);
  if (!isModifyRoot && record.extra_info && typeof record.extra_info === 'object') {
    const raw = record.extra_info['Estimated Cardinality'];
    const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return Array.isArray(record.children) ? findCardinality(record.children, false) : null;
}

export async function introspectDuckdb(query: CatalogQuery, request: SqlDbIntrospect): Promise<SqlDbIntrospectResult> {
  switch (request.level) {
    case 'schemas': {
      const rows = await query(
        `WITH counts AS (
           SELECT schema_name AS name, COUNT(*) AS objects FROM (
             SELECT schema_name FROM duckdb_tables() WHERE ${EXCLUDED_DATABASES} AND internal = false AND temporary = false
             UNION ALL
             SELECT schema_name FROM duckdb_views() WHERE ${EXCLUDED_DATABASES} AND internal = false AND temporary = false
             UNION ALL
             SELECT schema_name FROM duckdb_sequences() WHERE ${EXCLUDED_DATABASES} AND temporary = false
           ) GROUP BY schema_name
         )
         SELECT s.schema_name AS name, COALESCE(c.objects, 0) AS objects
         FROM duckdb_schemas() s
         LEFT JOIN counts c ON c.name = s.schema_name
         WHERE s.${EXCLUDED_DATABASES} AND s.${EXCLUDED_SCHEMAS} AND (s.internal = false OR s.schema_name = 'main')
         ORDER BY s.schema_name = 'main' DESC, s.schema_name
         LIMIT ${MAX_INTROSPECT_OBJECTS + 1}`,
        []
      );
      return {
        schemas: rows.slice(0, MAX_INTROSPECT_OBJECTS).map((row) => ({
          name: String(row.name),
          objects: Number(row.objects ?? 0),
        })),
        ...(rows.length > MAX_INTROSPECT_OBJECTS ? { truncated: true } : {}),
      };
    }

    case 'objects': {
      const rows = await query(
        `SELECT * FROM (
           SELECT 'table' AS kind, table_name AS name, estimated_size AS rows
           FROM duckdb_tables()
           WHERE ${EXCLUDED_DATABASES} AND internal = false AND temporary = false AND schema_name = ?
           UNION ALL
           SELECT 'view' AS kind, view_name AS name, NULL AS rows
           FROM duckdb_views()
           WHERE ${EXCLUDED_DATABASES} AND internal = false AND temporary = false AND schema_name = ?
           UNION ALL
           SELECT 'sequence' AS kind, sequence_name AS name, NULL AS rows
           FROM duckdb_sequences()
           WHERE ${EXCLUDED_DATABASES} AND temporary = false AND schema_name = ?
         ) objects
         ORDER BY kind, name
         LIMIT ${MAX_INTROSPECT_OBJECTS + 1}`,
        [request.schema, request.schema, request.schema]
      );
      const objects: SqlDbObjectInfo[] = rows.slice(0, MAX_INTROSPECT_OBJECTS).map((row) => {
        const estimate = row.rows === null || row.rows === undefined ? NaN : Number(row.rows);
        return {
          kind: String(row.kind) as SqlDbObjectKind,
          name: String(row.name),
          ...(Number.isFinite(estimate) && estimate >= 0 ? { rowEstimate: estimate } : {}),
        };
      });
      return { objects, truncated: rows.length > MAX_INTROSPECT_OBJECTS };
    }

    case 'columns': {
      const rows = await query(
        `SELECT table_name AS tbl, column_name AS name, data_type AS type
         FROM duckdb_columns()
         WHERE ${EXCLUDED_DATABASES} AND internal = false AND schema_name = ?
         ORDER BY table_name, column_index
         LIMIT ${MAX_INTROSPECT_COLUMNS + 1}`,
        [request.schema]
      );
      return {
        columns: rows.slice(0, MAX_INTROSPECT_COLUMNS).map((row) => ({
          table: String(row.tbl),
          name: String(row.name),
          type: String(row.type || 'VARCHAR'),
        })),
        truncated: rows.length > MAX_INTROSPECT_COLUMNS,
      };
    }

    case 'detail': {
      const { schema, name, kind } = request;
      if (kind === 'sequence') {
        const [seq] = await query(
          `SELECT sql FROM duckdb_sequences() WHERE ${EXCLUDED_DATABASES} AND schema_name = ? AND sequence_name = ?`,
          [schema, name]
        );
        const ddl = typeof seq?.sql === 'string' ? seq.sql : undefined;
        return { detail: { kind, schema, name, columns: [], indexes: [], ...(ddl ? { ddl } : {}) } };
      }

      const metaRows =
        kind === 'view'
          ? await query(
              `SELECT sql, NULL AS estimated_size FROM duckdb_views() WHERE ${EXCLUDED_DATABASES} AND schema_name = ? AND view_name = ?`,
              [schema, name]
            )
          : await query(
              `SELECT sql, estimated_size FROM duckdb_tables() WHERE ${EXCLUDED_DATABASES} AND schema_name = ? AND table_name = ?`,
              [schema, name]
            );
      const columnRows = await query(
        `SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt
         FROM duckdb_columns()
         WHERE ${EXCLUDED_DATABASES} AND internal = false AND schema_name = ? AND table_name = ?
         ORDER BY column_index`,
        [schema, name]
      );
      const constraintRows = await query(
        `SELECT constraint_type, constraint_name, constraint_column_names, referenced_table, referenced_column_names
         FROM duckdb_constraints()
         WHERE ${EXCLUDED_DATABASES} AND schema_name = ? AND table_name = ?
         ORDER BY constraint_index`,
        [schema, name]
      );
      const indexRows = await query(
        `SELECT index_name AS name, is_unique AS uniq, is_primary AS prim, expressions
         FROM duckdb_indexes()
         WHERE ${EXCLUDED_DATABASES} AND schema_name = ? AND table_name = ?
         ORDER BY index_name`,
        [schema, name]
      );

      const primaryColumns = new Set<string>();
      const references = new Map<string, { schema: string; table: string; column: string }>();
      const indexes: SqlDbIndexInfo[] = [];

      for (const row of constraintRows) {
        const cType = String(row.constraint_type ?? '');
        const cols = toStringArray(row.constraint_column_names);
        if (cType === 'PRIMARY KEY') {
          for (const col of cols) primaryColumns.add(col);
          if (cols.length > 0) {
            indexes.push({
              name: String(row.constraint_name ?? `${name}_pkey`),
              columns: cols,
              unique: true,
              primary: true,
            });
          }
        } else if (cType === 'UNIQUE' && cols.length > 0) {
          indexes.push({
            name: String(row.constraint_name ?? `${name}_${cols.join('_')}_key`),
            columns: cols,
            unique: true,
            primary: false,
          });
        } else if (cType === 'FOREIGN KEY' && cols.length === 1 && row.referenced_table) {
          const refCols = toStringArray(row.referenced_column_names);
          references.set(cols[0]!, {
            schema,
            table: String(row.referenced_table),
            column: refCols[0] ?? '',
          });
        }
      }

      for (const row of indexRows) {
        const indexName = String(row.name);
        if (indexes.some((existing) => existing.name === indexName)) continue;
        indexes.push({
          name: indexName,
          columns: toStringArray(row.expressions),
          unique: Boolean(row.uniq),
          primary: Boolean(row.prim),
        });
      }

      const columns: SqlDbColumnInfo[] = columnRows.map((row) => {
        const colName = String(row.name);
        const isNullable = row.nullable === true || row.nullable === 'YES' || row.nullable === 1;
        return {
          name: colName,
          type: String(row.type || 'VARCHAR'),
          nullable: isNullable && !primaryColumns.has(colName),
          ...(row.dflt !== null && row.dflt !== undefined ? { default: String(row.dflt) } : {}),
          ...(primaryColumns.has(colName) ? { primaryKey: true } : {}),
          ...(references.has(colName) ? { references: references.get(colName)! } : {}),
        };
      });

      const meta = metaRows[0];
      const ddl = typeof meta?.sql === 'string' ? meta.sql : undefined;
      const estimate = meta?.estimated_size === null || meta?.estimated_size === undefined ? NaN : Number(meta.estimated_size);
      return {
        detail: {
          kind,
          schema,
          name,
          columns,
          indexes,
          ...(Number.isFinite(estimate) && estimate >= 0 ? { rowEstimate: estimate } : {}),
          ...(ddl ? { ddl } : {}),
        },
      };
    }
  }
}
