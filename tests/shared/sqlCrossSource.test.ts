import type { Monaco } from '@monaco-editor/react';
import { describe, expect, it } from 'vitest';
import {
  createSqlCompletionProvider,
  createSqlHoverProvider,
} from '../../src/renderer/components/SqlWorkspace/sqlMonacoProviders';
import {
  buildStagedRelationSql,
  containsRemoteTableCall,
  CrossSourceQueryError,
  extractRemoteTableCalls,
  MAX_CROSS_SOURCE_CALLS,
  resolveConnectionByTarget,
  rewriteRemoteCalls,
  validateRemoteSubquery,
} from '../../src/shared/sqlCrossSource';
import { planInstantPreview } from '../../src/shared/sqlCtePreview';
import { redactSqlSecrets } from '../../src/shared/sqlStatements';

describe('sqlCrossSource parser, guards, and Instant/Monaco integration', () => {
  it('extracts remote(connection, query) calls while ignoring comments, strings, and schema-qualified calls', () => {
    const sql = `
      -- remote('ignored_comment', 'SELECT 1')
      /* nested /* remote('ignored_block', 'SELECT 2') */ comment */
      SELECT
        'remote(''ignored_str'', ''SELECT 3'')' AS literal_note,
        schema_ns.remote('not_ours', 'SELECT 4') AS custom_fn,
        o.plan,
        w.mrr_usd
      FROM remote('app_prod', 'SELECT id, plan FROM orgs WHERE country = ''CO''') o
      JOIN remote('warehouse', $sql$SELECT org_id, mrr_usd FROM subs WHERE status = 'active'$sql$) w
        ON w.org_id = o.id
    `;

    expect(containsRemoteTableCall(sql)).toBe(true);
    const calls = extractRemoteTableCalls(sql);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      index: 0,
      target: 'app_prod',
      query: "SELECT id, plan FROM orgs WHERE country = 'CO'",
    });
    expect(calls[1]).toMatchObject({
      index: 1,
      target: 'warehouse',
      query: "SELECT org_id, mrr_usd FROM subs WHERE status = 'active'",
    });

    expect(containsRemoteTableCall("SELECT 'remote(1, 2)' AS s -- remote('a', 'SELECT 1')")).toBe(false);
    expect(extractRemoteTableCalls("SELECT schema_ns.remote('a', 'SELECT 1')")).toEqual([]);
  });

  it('rejects non-literal arguments, wrong arity, excessive calls, and every write or side-effect subquery', () => {
    expect(() => extractRemoteTableCalls("SELECT * FROM remote('app_prod')")).toThrow(CrossSourceQueryError);
    expect(() => extractRemoteTableCalls("SELECT * FROM remote('app_prod', 'SELECT ' || '1')")).toThrow(CrossSourceQueryError);
    expect(() => extractRemoteTableCalls("SELECT * FROM remote('', 'SELECT 1')")).toThrow(CrossSourceQueryError);

    const nineCalls = Array.from(
      { length: MAX_CROSS_SOURCE_CALLS + 1 },
      (_, i) => `SELECT * FROM remote('c${i}', 'SELECT 1')`
    ).join(' UNION ALL ');
    expect(() => extractRemoteTableCalls(nineCalls)).toThrow(/at most 8/i);

    for (const badSubquery of [
      '',
      'SELECT 1; SELECT 2',
      'SELECT 1; DELETE FROM users',
      'DELETE FROM users WHERE id = 1',
      "INSERT INTO logs VALUES ('x')",
      'UPDATE orgs SET active = 0',
      'DROP TABLE orgs',
      'CREATE TABLE evil AS SELECT 1',
      'WITH d AS (DELETE FROM orgs RETURNING *) SELECT * FROM d',
      'SELECT * INTO evil_copy FROM orgs',
      "COPY orgs TO '/tmp/leak.csv'",
      "ATTACH '/tmp/other.db' AS ext",
      'SET statement_timeout = 0',
      'PRAGMA writable_schema = 1',
      'CALL nuke_everything()',
    ]) {
      expect(validateRemoteSubquery(badSubquery), `expected block for: ${badSubquery}`).not.toBeNull();
      expect(() =>
        extractRemoteTableCalls(`SELECT * FROM remote('app_prod', $q$${badSubquery}$q$)`)
      ).toThrow(CrossSourceQueryError);
    }

    // Legitimate read-only CTEs, string/quoted tokens, and scalar `replace(...)` calls remain allowed.
    expect(
      validateRemoteSubquery(
        `WITH active_orgs AS (SELECT id, replace(name, '-', '_') AS slug, "update" AS updated_at FROM orgs WHERE status != 'DELETE') SELECT * FROM active_orgs`
      )
    ).toBeNull();

    // Locking reads (`FOR SHARE`, `FOR KEY SHARE`, T-SQL locking hints) and dialect-specific comment/escape tricks are blocked.
    expect(validateRemoteSubquery('SELECT * FROM orgs FOR SHARE', 'postgres')).not.toBeNull();
    expect(validateRemoteSubquery('SELECT * FROM orgs FOR KEY SHARE', 'postgres')).not.toBeNull();
    expect(validateRemoteSubquery('SELECT * FROM orgs WITH (UPDLOCK)', 'sqlserver')).not.toBeNull();
    expect(validateRemoteSubquery('SELECT * FROM orgs WITH (NOLOCK, UPDLOCK)', 'sqlserver')).not.toBeNull();
    expect(validateRemoteSubquery('SELECT * FROM orgs WITH (ROWLOCK, XLOCK)', 'sqlserver')).not.toBeNull();
    expect(validateRemoteSubquery('SELECT * FROM orgs (UPDLOCK)', 'sqlserver')).not.toBeNull();
    expect(validateRemoteSubquery('SELECT * FROM orgs WITH (NOLOCK)', 'sqlserver')).toBeNull();
    expect(validateRemoteSubquery("SELECT 1 # comment\n; DELETE FROM orgs", 'mysql')).not.toBeNull();
    expect(validateRemoteSubquery("SELECT 'a\\'b'; DELETE FROM orgs", 'mysql')).not.toBeNull();
    expect(validateRemoteSubquery('SELECT 1 /*!50000 ; DELETE FROM orgs */', 'mysql')).not.toBeNull();
    expect(validateRemoteSubquery('/* outer /* inner */ DELETE FROM orgs', 'sqlite')).not.toBeNull();
    expect(validateRemoteSubquery("SELECT ['] FROM orgs; DELETE FROM orgs", 'sqlserver')).not.toBeNull();

    // `E'...'` escape strings decode `\n` and `\t` cleanly without fusing tokens, and VIEW/MACRO over ephemeral staging is refused.
    const escapedCalls = extractRemoteTableCalls(
      "SELECT * FROM remote('app_prod', E'SELECT 1\\nFROM orgs\\tWHERE code = ''CO''')"
    );
    expect(escapedCalls[0]?.query).toBe("SELECT 1\nFROM orgs\tWHERE code = 'CO'");
    expect(() =>
      extractRemoteTableCalls("CREATE VIEW v_orgs AS SELECT * FROM remote('app_prod', 'SELECT id FROM orgs')")
    ).toThrow(/CREATE TABLE/i);
    expect(() =>
      extractRemoteTableCalls("CREATE OR REPLACE TEMP MACRO m_orgs() AS TABLE SELECT * FROM remote('app_prod', 'SELECT id FROM orgs')")
    ).toThrow(/CREATE TABLE/i);

    // 2-arg Local `remote(conn, query)` stays readable in History while ClickHouse's 4+-arg credentialed `remote(...)` is redacted.
    const localQuery = "SELECT * FROM remote('app_prod', 'SELECT id FROM orgs')";
    expect(redactSqlSecrets(localQuery)).toBe(localQuery);
    const clickhouseRemote = "SELECT * FROM remote('ch.internal:9000', 'analytics', 'events', 'readonly_user', 'super_secret_pw')";
    expect(redactSqlSecrets(clickhouseRemote, 'clickhouse')).not.toContain('super_secret_pw');
    const nestedRemote = "SELECT * FROM remote('h:9000', currentDatabase(), concat('ev', 'ents'), 'u', 'hunter2')";
    expect(redactSqlSecrets(nestedRemote, 'clickhouse')).not.toContain('hunter2');

    // A Local table that happens to be named remote is not a remote(...) call.
    expect(extractRemoteTableCalls('CREATE TABLE remote (id INT)')).toEqual([]);
    expect(extractRemoteTableCalls('CREATE TABLE IF NOT EXISTS remote (id INT)')).toEqual([]);
    expect(containsRemoteTableCall('INSERT INTO remote (id) VALUES (1)')).toBe(false);

    // DuckDB Unicode whitespace and comments between keywords/remote/( must still detect remote(...).
    for (const sql of [
      "SELECT * FROM\u00A0remote('prod', 'SELECT 1')",
      "SELECT * FROM\u200Bremote('prod', 'SELECT 1')",
      "SELECT * FROM remote\u200B('prod', 'SELECT 1')",
      "SELECT * FROM remote\u2060('prod', 'SELECT 1')",
      "SELECT * FROM\u3000remote\uFEFF('prod', 'SELECT 1')",
      "SELECT * FROM remote/*c*/('prod', 'SELECT 1')",
      "SELECT \u00A0$$ ' $$, * FROM remote('prod', 'SELECT 1') -- '",
    ]) {
      expect(containsRemoteTableCall(sql), sql).toBe(true);
      expect(extractRemoteTableCalls(sql), sql).toHaveLength(1);
    }
  });

  it('resolves connections by id, exact name, or unambiguous case-insensitive name', () => {
    const list = [
      { id: 'conn_1', name: 'app_prod' },
      { id: 'conn_2', name: 'Warehouse' },
      { id: 'conn_3', name: 'staging' },
      { id: 'conn_4', name: 'Staging' },
    ];

    expect(resolveConnectionByTarget(list, 'conn_4')).toEqual({ ok: true, connection: list[3] });
    expect(resolveConnectionByTarget(list, 'warehouse')).toEqual({ ok: true, connection: list[1] });
    expect(resolveConnectionByTarget(list, 'Staging')).toEqual({ ok: true, connection: list[3] });
    expect(resolveConnectionByTarget(list, 'STAGING')).toMatchObject({ ok: false, reason: 'ambiguous' });
    expect(resolveConnectionByTarget(list, 'missing')).toEqual({ ok: false, reason: 'not-found' });
  });

  it('builds typed staged relations for empty and populated results and rewrites outer SQL cleanly', () => {
    const cols = [
      { name: 'id', type: 'BIGINT' },
      { name: 'mrr', type: 'DECIMAL(10,2)' },
      { name: 'note', type: 'VARCHAR' },
    ];
    expect(buildStagedRelationSql(cols, null)).toBe(
      '(SELECT CAST(NULL AS BIGINT) AS "id", CAST(NULL AS DECIMAL(10,2)) AS "mrr", CAST(NULL AS VARCHAR) AS "note" WHERE FALSE)'
    );

    const populated = buildStagedRelationSql(cols, '/tmp/files/lingua_remote_1.ndjson');
    expect(populated).toContain("read_json('/tmp/files/lingua_remote_1.ndjson', format = 'newline_delimited'");
    expect(populated).toContain('TRY_CAST(c0 AS BIGINT) AS "id"');
    expect(populated).toContain('TRY_CAST(c1 AS DECIMAL(10,2)) AS "mrr"');
    expect(populated).toContain('c2 AS "note"');

    const outer = "SELECT o.id FROM remote('app_prod', 'SELECT id, mrr, note FROM orgs') o";
    const calls = extractRemoteTableCalls(outer);
    expect(rewriteRemoteCalls(outer, calls, [populated])).toBe(`SELECT o.id FROM ${populated} o`);
  });

  it('keeps Instant SQL active on local upstream CTEs while marking remote(...) steps as remote-blocked', () => {
    const buffer = [
      'WITH local_only AS (SELECT event_id, org_id FROM events WHERE event_id < 10),',
      "joined AS (SELECT l.event_id, r.name FROM local_only l JOIN remote('app_prod', 'SELECT id, name FROM orgs') r ON r.id = l.org_id)",
      'SELECT * FROM joined',
    ].join('\n');

    const inLocalCte = planInstantPreview(buffer, buffer.indexOf('FROM events'));
    expect(inLocalCte?.blocked).toBeUndefined();
    expect(inLocalCte?.cte).toBe('local_only');
    expect(inLocalCte?.sql).toContain('SELECT * FROM local_only');

    const inRemoteCte = planInstantPreview(buffer, buffer.indexOf("remote('app_prod'"));
    expect(inRemoteCte?.blocked).toBe('remote');

    const inFinalSelect = planInstantPreview(buffer, buffer.lastIndexOf('SELECT * FROM joined'));
    expect(inFinalSelect?.blocked).toBe('remote');
  });

  it('provides remote(...) completions, connection-name suggestions inside remote(\'...\'), and hover docs on Local only', () => {
    const fakeMonaco = {
      Range: class {
        constructor(
          readonly startLineNumber: number,
          readonly startColumn: number,
          readonly endLineNumber: number,
          readonly endColumn: number
        ) {}
      },
      languages: {
        CompletionItemKind: { Function: 1, Value: 2, Field: 3, Struct: 4, Keyword: 5 },
        CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
      },
    } as unknown as Monaco;

    const connections = [
      { id: 'c1', name: 'app_prod', engine: 'postgres', env: 'prod' },
      { id: 'c2', name: 'warehouse.duckdb', engine: 'duckdb' },
    ];

    const localProvider = createSqlCompletionProvider(fakeMonaco, {
      getTables: () => [],
      getDialect: () => ({ engine: undefined, functions: [] }),
      getConnections: () => connections,
    });

    const topLevelSql = 'SELECT * FROM rem';
    const topRes = localProvider.provideCompletionItems(
      {
        getValue: () => topLevelSql,
        getOffsetAt: () => topLevelSql.length,
        getLineContent: () => topLevelSql,
        getWordUntilPosition: () => ({ word: 'rem', startColumn: 15, endColumn: 18 }),
      } as never,
      { lineNumber: 1, column: 18 } as never,
      {} as never,
      {} as never
    );
    expect((topRes as { suggestions: Array<{ label: string }> }).suggestions.some((s) => s.label === 'remote')).toBe(true);

    const insideArgSql = "SELECT * FROM remote('app";
    const argRes = localProvider.provideCompletionItems(
      {
        getValue: () => insideArgSql,
        getOffsetAt: () => insideArgSql.length,
        getLineContent: () => insideArgSql,
        getWordUntilPosition: () => ({ word: 'app', startColumn: 23, endColumn: 26 }),
      } as never,
      { lineNumber: 1, column: 26 } as never,
      {} as never,
      {} as never
    );
    expect((argRes as { suggestions: Array<{ label: string; detail: string }> }).suggestions).toEqual([
      expect.objectContaining({ label: 'app_prod', detail: 'postgres · prod' }),
      expect.objectContaining({ label: 'warehouse.duckdb', detail: 'duckdb' }),
    ]);

    // Typing a closing `'` outside `remote('` or inside a SQL comment must not trigger spurious completions.
    const closedLiteralSql = "SELECT 'hello'";
    const closedRes = localProvider.provideCompletionItems(
      {
        getValue: () => closedLiteralSql,
        getOffsetAt: () => closedLiteralSql.length,
        getLineContent: () => closedLiteralSql,
        getWordUntilPosition: () => ({ word: '', startColumn: 15, endColumn: 15 }),
      } as never,
      { lineNumber: 1, column: 15 } as never,
      { triggerCharacter: "'" } as never,
      {} as never
    );
    expect((closedRes as { suggestions: unknown[] }).suggestions).toEqual([]);

    const commentedRemoteSql = "-- remote('app";
    const commentedRes = localProvider.provideCompletionItems(
      {
        getValue: () => commentedRemoteSql,
        getOffsetAt: () => commentedRemoteSql.length,
        getLineContent: () => commentedRemoteSql,
        getWordUntilPosition: () => ({ word: 'app', startColumn: 12, endColumn: 15 }),
      } as never,
      { lineNumber: 1, column: 15 } as never,
      { triggerCharacter: "'" } as never,
      {} as never
    );
    expect((commentedRes as { suggestions: unknown[] }).suggestions).toEqual([]);

    // Case-insensitive duplicate connection names fall back to inserting the exact unambiguous connection ID.
    const dupProvider = createSqlCompletionProvider(fakeMonaco, {
      getTables: () => [],
      getDialect: () => ({ engine: undefined, functions: [] }),
      getConnections: () => [
        { id: 'conn_a', name: 'staging', engine: 'postgres' },
        { id: 'conn_b', name: 'Staging', engine: 'mysql' },
      ],
    });
    const dupSql = "SELECT * FROM remote('sta";
    const dupRes = dupProvider.provideCompletionItems(
      {
        getValue: () => dupSql,
        getOffsetAt: () => dupSql.length,
        getLineContent: () => dupSql,
        getWordUntilPosition: () => ({ word: 'sta', startColumn: 23, endColumn: 26 }),
      } as never,
      { lineNumber: 1, column: 26 } as never,
      {} as never,
      {} as never
    );
    expect((dupRes as { suggestions: Array<{ insertText: string }> }).suggestions.map((s) => s.insertText)).toEqual([
      'conn_a',
      'conn_b',
    ]);

    const hoverProvider = createSqlHoverProvider(fakeMonaco, {
      getTables: () => [],
      getDialect: () => ({ engine: undefined, functions: [] }),
    });
    const hoverLine = "SELECT * FROM remote('app_prod', 'SELECT 1')";
    const hover = hoverProvider.provideHover(
      {
        getValue: () => hoverLine,
        getOffsetAt: () => 16,
        getLineContent: () => hoverLine,
        getWordAtPosition: () => ({ word: 'remote', startColumn: 15, endColumn: 21 }),
      } as never,
      { lineNumber: 1, column: 16 } as never,
      {} as never
    );
    expect(hover).not.toBeNull();
  });
});
