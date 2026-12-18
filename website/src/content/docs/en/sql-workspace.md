---
title: SQL workspace
description: Query Local DuckDB, mount Parquet and CSV folders, join remote databases with remote(), inspect Instant SQL previews, and chart results.
order: 3
section: workspaces
keywords: [sql, duckdb, parquet, csv, postgres, mysql, sqlite, clickhouse, turso, neon, d1, ssh tunnel, instant sql, charts, remote]
---

Open the SQL workspace with `Cmd/Ctrl+Alt+S` (or from **New → SQL** on Start). Every install includes **Local · DuckDB** inside the app with bundled JSON, ICU, and Parquet extensions — no external database server is required to explore local data.

## Local DuckDB and file imports

The Explorer on the left lists **Local** schemas, tables, views, and macros alongside their row counts and column types.

- **Import files:** Click **Import data** or drag and drop `.csv`, `.parquet`, or `.json` files anywhere onto the Lingua window (up to 20 files queued in one drop).
- **Replace or append safely:** Create a new table, replace an existing Local base table atomically in one transaction, or append rows with column-type validation.
- **Zero-copy folder mount (Desktop):** Mount your open project folder or pick a read-only directory to query files directly without importing them:

```sql
SELECT region, count(*) AS orders, sum(revenue) AS total
FROM 'data/*.parquet'
GROUP BY 1
ORDER BY total DESC;
```

- **Local `.duckdb` files (Desktop):** Add a `.duckdb` file as a connection (`duckdb:/path` or via the file picker) to browse schemas, views, and sequences in read-only mode with confirmed writes when needed.
- **Persistence:** By default Local DuckDB runs in memory for the session. Turn on persistence under **Settings → Editor → SQL workspace** to keep Local tables across reloads.

## Instant SQL and CTE previews

On **Local · DuckDB**, **Instant SQL** samples the `SELECT` statement or CTE under your cursor (~250 ms after you pause) and shows up to 100 preview rows with column types and timing.

- **CTE navigation:** Place the cursor inside any CTE of a `WITH` chain to preview that step alone; click the breadcrumb chips to jump between CTEs.
- **Expression breakdown:** Computed columns show an underlined header / `∑` pill that reveals NULL share and zero-division diagnostics (`±∞ / NaN`) across the sampled rows.
- **Safety:** Instant SQL never executes writes (`INSERT`, `UPDATE`, `DELETE`, DDL), remote URLs, or user-defined macros automatically. Disable it anytime under **Settings → Editor → SQL workspace → Instant SQL** or from the editor header toggle.

## Database connections

Switch the connection chip in the command bar to run queries directly against external engines.

| Engine | Desktop | Web | Notes |
| --- | --- | --- | --- |
| Local DuckDB | Yes | Yes | Bundled in-app; JSON, ICU, and Parquet extensions included |
| PostgreSQL / MySQL / SQL Server / ClickHouse | Yes | No | Supports TLS (`verify-full` default) and SSH tunnels with jump hosts |
| SQLite / `.duckdb` files | Yes | No | Local file picker; protected system folders are blocked |
| Turso (libSQL) / Neon | Yes | Yes (session only) | HTTPS transport; works where port 5432 is blocked |
| Cloudflare D1 | Yes | No | Connects via Account ID, Database ID, and API token |

- **Free limit:** Free allows up to **3 saved connections** (Local DuckDB never counts) plus unlimited **Open without saving** session connections. Paid tiers unlock unlimited saved connections.
- **Production guardrails:** Mark a connection `prod` to default to **Read-only** with a red banner and typed confirmation before any write statement, including a row estimate from a separate catalog session.
- **Import existing configs:** **Manage connections → Import** reads hosts and structure (never passwords) from TablePlus, DBeaver, DataGrip, project `.env` files, or a Lingua JSON export. Desktop stores passwords in the OS keychain or asks once per session.

## Cross-source joins with `remote()`

On **Local · DuckDB**, you can join a saved or session database connection directly with local tables, CSVs, or mounted Parquet folders using `remote('<connection>', '<SELECT ...>')`:

```sql
SELECT l.sku, l.forecast, r.on_hand
FROM 'inventory/*.parquet' AS l
JOIN remote('warehouse-pg', 'SELECT sku, on_hand FROM stock WHERE active = true') AS r
  ON l.sku = r.sku;
```

Pushdown queries run read-only on the target connection and stream batches into Local DuckDB without exposing credentials to DuckDB or persisting remote rows to local storage.

## Charts, profiling, row editing, and export

- **Table, JSON, Profile, and Chart tabs:** Inspect results as a virtualized grid, formatted JSON, a 1-row-per-column **Profile** table (with null bars and ranges), or a no-code **Chart** (Bar, Line, or Scatter with SVG/PNG export).
- **Edit table rows:** Open any base table from the Explorer to stage cell edits, new rows, or deletions. Review the generated transaction with **Review SQL** before clicking **Commit**.
- **Export and hand-offs:** Export loaded or full results to CSV, TSV, JSON, NDJSON, Markdown, SQL `INSERT`, XLSX, or Parquet. Use **Copy to Local as table** to materialize a remote query into DuckDB (with one-click **Refresh**), or **Send to Python tab** to inspect up to 1,000 rows as dicts.

## Shortcuts on the SQL tab

- `Cmd/Ctrl+Enter` — run the statement under the cursor
- `Cmd/Ctrl+Alt+Enter` — run selected SQL
- `Cmd/Ctrl+Shift+Enter` — run all statements in order
- `Cmd/Ctrl+.` — cancel a running query
- `Cmd/Ctrl+P` — jump to tables, views, and saved queries
- `Cmd/Ctrl+S` — save a scratch query into a folder
