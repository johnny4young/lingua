import { describe, expect, it } from 'vitest';
import {
  isEstimableSqlStatement,
  isLocalWriteSql,
  isNonAtomicWriteBatch,
  isReadOnlySqlStatement,
  isSqlServerReadBatch,
  isWriteSqlStatement,
  isWriteSqlStatementOn,
  mayCreateMysqlTemporaryTable,
  provesReadsOnly,
  redactSqlSecrets,
  redactSqlSecretsOnAnyEngine,
  splitSqlStatements,
  statementAtOffset,
} from '../../src/shared/sqlStatements';

const texts = (sql: string) => splitSqlStatements(sql).map((statement) => statement.text);

describe('redactSqlSecretsOnAnyEngine', () => {
  it.each([
    ['CREATE USER app IDENTIFIED BY "hunter2"', "CREATE USER app IDENTIFIED BY '•••'"],
    ["ALTER USER app IDENTIFIED BY 'hun\\'ter2'", "ALTER USER app IDENTIFIED BY '•••'"],
    ["ALTER ROLE app PASSWORD 'hunter2'", "ALTER ROLE app PASSWORD '•••'"],
  ])('masks %s', (sql, masked) => {
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(masked);
  });

  it('leaves an ordinary query alone', () => {
    expect(redactSqlSecretsOnAnyEngine("SELECT 'a', \"b\" FROM t")).toBe("SELECT 'a', \"b\" FROM t");
  });
});

describe('splitSqlStatements', () => {
  it.each([
    ['SELECT 1; SELECT 2;', ['SELECT 1', 'SELECT 2']],
    ['SELECT 1', ['SELECT 1']],
    ["SELECT 'a;b'; SELECT 'it''s; fine'", ["SELECT 'a;b'", "SELECT 'it''s; fine'"]],
    ["SELECT E'a\\';b'; SELECT 2", ["SELECT E'a\\';b'", 'SELECT 2']],
    ['SELECT "odd;name" FROM t; SELECT 2', ['SELECT "odd;name" FROM t', 'SELECT 2']],
    ['SELECT 1 -- not; here\n; SELECT 2', ['SELECT 1 -- not; here', 'SELECT 2']],
    ['SELECT /* a; /* nested; */ b; */ 1; SELECT 2', ['SELECT /* a; /* nested; */ b; */ 1', 'SELECT 2']],
    ['SELECT $$a;b$$; SELECT $fn$ x; $$ y $fn$', ['SELECT $$a;b$$', 'SELECT $fn$ x; $$ y $fn$']],
    ['  ;; -- only a comment\n; /* and this */ ;', []],
    ['SELECT 1;\n\n-- trailing note', ['SELECT 1']],
  ])('splits %j', (sql, expected) => {
    expect(texts(sql)).toEqual(expected);
  });

  it('keeps offsets and the first line of each statement', () => {
    const sql = 'SELECT 1;\n\n  SELECT\n  2;';
    const [first, second] = splitSqlStatements(sql);
    expect(first).toMatchObject({ start: 0, end: 9, startLine: 1 });
    expect(second).toMatchObject({ start: 13, startLine: 3 });
    expect(sql.slice(second!.start, second!.end)).toBe('SELECT\n  2;');
  });

  it('does not read $ inside identifiers or a column ref as a dollar quote', () => {
    expect(texts('SELECT price$usd; SELECT $1')).toEqual(['SELECT price$usd', 'SELECT $1']);
  });

  // DuckDB splits each of these into separate statements; hiding one would let it run unseen.
  it.each([
    ['SELECT 1 AS x$$$; DROP TABLE t; SELECT 1 AS y$$$', 3],
    ['SELECT 1 AS é$$; DROP TABLE t; SELECT 1 AS ó$$', 3],
    ['SELECT 1 --note\r; DROP TABLE t', 2],
    ['SELECT $é$ a;b $é$; SELECT 2', 2],
  ])('matches DuckDB on %j', (sql, count) => {
    expect(splitSqlStatements(sql)).toHaveLength(count);
  });
});

describe('splitSqlStatements on MySQL and ClickHouse', () => {
  const on = (engine: 'mysql' | 'clickhouse' | 'postgres', sql: string) => splitSqlStatements(sql, engine).map((statement) => statement.text);

  it.each([
    ['mysql', "SELECT 'can\\'t; x'; SELECT 2", ["SELECT 'can\\'t; x'", 'SELECT 2']],
    ['mysql', 'SELECT "a\\"; b"; SELECT 2', ['SELECT "a\\"; b"', 'SELECT 2']],
    ['clickhouse', "SELECT 'can\\'t; x'; SELECT 2", ["SELECT 'can\\'t; x'", 'SELECT 2']],
    // MySQL reads -- as a comment only before whitespace, so 5--1 is arithmetic.
    ['mysql', 'SELECT 5--1; SELECT 2', ['SELECT 5--1', 'SELECT 2']],
    ['mysql', 'SELECT 1 -- note; here\n; SELECT 2', ['SELECT 1 -- note; here', 'SELECT 2']],
    ['mysql', 'SELECT 1 # note; here\n; SELECT 2', ['SELECT 1 # note; here', 'SELECT 2']],
    ['clickhouse', 'SELECT 1 # note; here\n; SELECT 2', ['SELECT 1 # note; here', 'SELECT 2']],
    // MySQL block comments do not nest: the first */ closes it.
    ['mysql', 'SELECT /* a /* b */ 1; SELECT 2', ['SELECT /* a /* b */ 1', 'SELECT 2']],
    ['clickhouse', 'SELECT /* a /* b */ ; */ 1; SELECT 2', ['SELECT /* a /* b */ ; */ 1', 'SELECT 2']],
    // Dollar quoting is not MySQL syntax.
    ['mysql', 'SELECT $$a; SELECT $$', ['SELECT $$a', 'SELECT $$']],
    ['clickhouse', 'SELECT $q$a; b$q$; SELECT 2', ['SELECT $q$a; b$q$', 'SELECT 2']],
    ['clickhouse', 'SELECT $1, $2; SELECT $1, $2', ['SELECT $1, $2', 'SELECT $1, $2']],
    ['clickhouse', 'SELECT $tag$ a; b', ['SELECT $tag$ a; b']],
    ['mysql', 'SELECT `a;b` FROM t; SELECT 2', ['SELECT `a;b` FROM t', 'SELECT 2']],
    ['mysql', '-- only\n# comments\n;', []],
  ] as const)('%s splits %j', (engine, sql, expected) => {
    expect(on(engine, sql)).toEqual(expected);
  });

  it('keeps Postgres reading # as an operator and backslash as a plain character', () => {
    expect(on('postgres', "SELECT 1 # 2; SELECT 'a\\'; SELECT 3")).toEqual(['SELECT 1 # 2', "SELECT 'a\\'", 'SELECT 3']);
    expect(on('postgres', 'SELECT $$a; b$$; SELECT 2')).toEqual(['SELECT $$a; b$$', 'SELECT 2']);
  });

  it('keeps ClickHouse write guards fail-closed on non-tag dollar signs and unclosed heredocs', () => {
    expect(isWriteSqlStatementOn('clickhouse', "SELECT 1 AS $a, 2 AS $b INTO OUTFILE '/tmp/x' -- $a, 2 AS $b")).toBe(true);
    expect(isWriteSqlStatementOn('clickhouse', 'SELECT $tag$ a; b')).toBe(true);
  });

  it('estimates by the engine own statement count and rejects MariaDB executable comments', () => {
    expect(isEstimableSqlStatement("SELECT 'can\\'t; x'", 'mysql')).toBe(true);
    expect(isEstimableSqlStatement("SELECT 'can\\'t; x'")).toBe(false);
    expect(isEstimableSqlStatement('SELECT /*M! 1 */ 1', 'mysql')).toBe(false);
  });
});

describe('statementAtOffset', () => {
  const sql = 'SELECT 1;\n\nSELECT 2;\nSELECT 3';
  const statements = splitSqlStatements(sql);

  it('picks the statement the cursor is in, or the one it just left', () => {
    expect(statementAtOffset(statements, 3)?.index).toBe(0);
    expect(statementAtOffset(statements, 9)?.index).toBe(0);
    expect(statementAtOffset(statements, 10)?.index).toBe(0);
    expect(statementAtOffset(statements, sql.indexOf('SELECT 2') + 2)?.index).toBe(1);
    expect(statementAtOffset(statements, sql.length)?.index).toBe(2);
  });

  it('falls back to the first statement before any code, and to null without statements', () => {
    expect(statementAtOffset(splitSqlStatements('\n\nSELECT 1'), 0)?.index).toBe(0);
    expect(statementAtOffset([], 0)).toBeNull();
  });
});

describe('isReadOnlySqlStatement', () => {
  it.each([
    ['SELECT * FROM t', true],
    ['  -- note\n  select 1', true],
    ['WITH x AS (SELECT 1) SELECT * FROM x', true],
    ["SELECT 'drop table t' AS label", true],
    ['FROM t LIMIT 5', true],
    ['INSERT INTO t VALUES (1)', false],
    ['WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x', false],
    ["COPY (SELECT 1) TO 'out.csv'", false],
    ['CREATE TABLE t AS SELECT 1', false],
    ['SELECT 1; DROP TABLE t', false],
    ['SET threads = 1', false],
  ])('%j reads only: %s', (sql, expected) => {
    expect(isReadOnlySqlStatement(sql)).toBe(expected);
  });
});

describe('redactSqlSecrets', () => {
  it.each([
    ["CREATE SECRET s3 (TYPE S3, KEY_ID 'AKIA1', SECRET 'shh')", "CREATE SECRET s3 (TYPE S3, KEY_ID '•••', SECRET '•••')"],
    ["create or replace persistent secret (type http, bearer_token 'tok')", "create or replace persistent secret (type http, bearer_token '•••')"],
    ["SET s3_secret_access_key = 'shh'", "SET s3_secret_access_key = '•••'"],
    ["SET azure_storage_connection_string = 'AccountName=a;AccountKey=k'", "SET azure_storage_connection_string = '•••'"],
    ["PRAGMA some_setting = 'value'", "PRAGMA some_setting = '•••'"],
    ["SELECT * FROM read_csv('az://c/x.csv?sv=1;SharedAccessSignature=abc')", "SELECT * FROM read_csv('•••')"],
    ["COPY t TO 'x' (CONN 'Endpoint=e;AccountKey=k')", "COPY t TO 'x' (CONN '•••')"],
    ["ATTACH 'md:db?motherduck_token=abc' AS md", "ATTACH '•••' AS md"],
    ["SELECT * FROM read_csv('https://user:pw@host/x.csv')", "SELECT * FROM read_csv('•••')"],
    ["SELECT * FROM read_parquet('https://b.s3.amazonaws.com/x?X-Amz-Signature=abc')", "SELECT * FROM read_parquet('•••')"],
    ["CREATE LOGIN app WITH PASSWORD = 'S3cret!'", "CREATE LOGIN app WITH PASSWORD = '•••'"],
    ["ALTER USER app PASSWORD 'S3cret'", "ALTER USER app PASSWORD '•••'"],
    ["CREATE ROLE app WITH LOGIN PASSWORD 'S3cret'", "CREATE ROLE app WITH LOGIN PASSWORD '•••'"],
    ["SELECT 1; alter role app password 'S3cret'", "SELECT 1; alter role app password '•••'"],
    ["CREATE USER MAPPING FOR app SERVER s OPTIONS (password 'S3cret')", "CREATE USER MAPPING FOR app SERVER s OPTIONS (password '•••')"],
    ["ALTER SERVER s OPTIONS (SET password 'S3cret')", "ALTER SERVER s OPTIONS (SET password '•••')"],
    ["CREATE USER app IDENTIFIED WITH sha256_password BY 'S3cret'", "CREATE USER app IDENTIFIED WITH sha256_password BY '•••'"],
    ["SELECT * FROM remote('db:9000', 'logs', 'events', 'reader', 'S3cret')", "SELECT * FROM remote('•••', '•••', '•••', '•••', '•••')"],
    ["SELECT * FROM s3('https://b/x.csv', 'AKIA1', 'shh')", "SELECT * FROM s3('•••', '•••', '•••')"],
  ])('masks %j', (sql, expected) => {
    expect(redactSqlSecrets(sql)).toBe(expected);
  });

  it('keeps ordinary SQL, including strings that only look nearby', () => {
    const sql = "SELECT 'secret garden' AS title, 'https://example.com/a' AS url -- key=1";
    expect(redactSqlSecrets(sql)).toBe(sql);
  });

  it.each([
    ["SELECT * FROM read_csv('https://h/x?api_key=abc')", "SELECT * FROM read_csv('•••')"],
    ["SELECT * FROM read_csv('https://h/x?secret=abc')", "SELECT * FROM read_csv('•••')"],
    ["SELECT * FROM read_csv('https://h/x?client_secret=abc')", "SELECT * FROM read_csv('•••')"],
    ["SELECT * FROM postgres_scan('host=h password=x', 'public', 't')", "SELECT * FROM postgres_scan('•••', 'public', 't')"],
    ["SELECT * FROM conn_scan('Server=h;Pwd=x', 't')", "SELECT * FROM conn_scan('•••', 't')"],
    ['SELECT * FROM "https://u:x@h/f.csv"', 'SELECT * FROM "https://•••@h/f.csv"'],
    ['SELECT * FROM "https://h/f.csv?token=abc"', 'SELECT * FROM "https://h/f.csv?token=•••"'],
    ['SELECT 1 /* token=abc */', 'SELECT 1 /* token=••• */'],
    ['SELECT 1 -- password=abc', 'SELECT 1 -- password=•••'],
    [`SELECT * FROM t WHERE "password" = 'hunter2' AND "name" = 'ada'`, `SELECT * FROM t WHERE "password" = '•••' AND "name" = 'ada'`],
    [`SELECT * FROM t WHERE "api_key" = 'abc123'`, `SELECT * FROM t WHERE "api_key" = '•••'`],
    [`SELECT * FROM t WHERE t."authToken" LIKE 'abc%'`, `SELECT * FROM t WHERE t."authToken" LIKE '•••'`],
    [`SELECT * FROM t WHERE t.password = 'x'`, `SELECT * FROM t WHERE t.password = '•••'`],
    [`SELECT * FROM t WHERE "user.password" = 'x'`, `SELECT * FROM t WHERE "user.password" = '•••'`],
    [`SELECT * FROM t WHERE "api key" = 'x'`, `SELECT * FROM t WHERE "api key" = '•••'`],
    [`SELECT * FROM t WHERE session_id IN ('a', 'b')`, `SELECT * FROM t WHERE session_id IN ('•••', '•••')`],
    [`SELECT * FROM t WHERE note = 'Bearer eyJabc'`, `SELECT * FROM t WHERE note = '•••'`],
    [`SELECT * FROM t WHERE note = 'eyJhbGci.eyJzdWIi.sig'`, `SELECT * FROM t WHERE note = '•••'`],
  ])('closes %j', (sql, expected) => {
    expect(redactSqlSecrets(sql)).toBe(expected);
  });

  it('keeps values on columns that only look nearby', () => {
    for (const sql of [
      `SELECT * FROM t WHERE "author" = 'ada'`,
      `SELECT * FROM t WHERE "tokens_used" = '5'`,
      `SELECT * FROM t WHERE "keyword" = 'x'`,
      `SELECT * FROM t WHERE "name" IN ('a', 'b')`,
      `SELECT password FROM t WHERE name = 'ada'`,
    ]) {
      expect(redactSqlSecrets(sql)).toBe(sql);
    }
  });

  it.each([
    ['sqlserver', "SELECT [it's], 'https://a:x@h/x'", "SELECT [it's], '•••'"],
    ['sqlite', "SELECT [it's], 'https://a:x@h/x'", "SELECT [it's], '•••'"],
    ['sqlserver', "SELECT [a]]'b], 'https://h/x?api_key=abc'", "SELECT [a]]'b], '•••'"],
    ['sqlserver', "SELECT * FROM #tmp WHERE [password] = 'x'", "SELECT * FROM #tmp WHERE [password] = '•••'"],
    ['sqlite', "SELECT `it's`, 'https://a:x@h/x'", "SELECT `it's`, '•••'"],
    ['mysql', "SELECT 1 /* token=abc */", "SELECT 1 /* token=••• */"],
    ['clickhouse', "SELECT \"https://u:x@h\" -- password=abc", "SELECT \"https://•••@h\" -- password=•••"],
  ] as const)('reads %s quoting: %j', (engine, sql, expected) => {
    expect(redactSqlSecrets(sql, engine)).toBe(expected);
  });
});

describe('isWriteSqlStatement', () => {
  it('treats plain reads as reads', () => {
    for (const sql of ['SELECT * FROM orders', 'with x as (select 1) select * from x', 'SHOW TABLES', 'EXPLAIN SELECT 1', "SELECT 'delete' AS word -- update"]) {
      expect(isWriteSqlStatement(sql)).toBe(false);
    }
  });

  it('flags writes, hidden writes and anything it cannot place', () => {
    for (const sql of [
      'DELETE FROM orders',
      'with d as (delete from orders returning *) select * from d',
      'SELECT * INTO backup FROM orders',
      'SELECT * FROM orders FOR UPDATE',
      'EXPLAIN ANALYZE DELETE FROM orders',
      'EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1',
      'SET search_path = x',
      'CALL refresh()',
      'VACUUM',
      'GRANT SELECT ON t TO u',
      'EXPLAIN ANALYSE DELETE FROM orders',
      'EXPLAIN (FORMAT JSON,\n ANALYZE) DELETE FROM orders',
      'EXECUTE wipe_orders',
      'SELECT 1 /*!, (SELECT 1) */',
    ]) {
      expect(isWriteSqlStatement(sql)).toBe(true);
    }
  });
});

describe('SQL Server batches', () => {
  it.each([
    'SELECT 1 EXEC dbo.purge',
    "SELECT 1; COMMIT; EXEC('DELETE FROM dbo.users')",
    "SELECT 1 AS [a']; DELETE FROM t; --']",
    'SELECT 1 GRANT CONTROL ON SCHEMA::dbo TO public',
    'SELECT 1 COMMIT DELETE FROM t',
    'SELECT * INTO dbo.copy FROM dbo.orders',
    "SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x;Trusted_Connection=yes', 'SELECT 1')",
    'DECLARE @x int = 1 SELECT @x',
    "SELECT 'unclosed",
    'WITH a AS (SELECT 1 AS n) DELETE FROM t',
    'SELECT 1 /* nested /* comment */ still */ ; DROP TABLE t',
  ])('counts %j as a write, since it is not one proven query', (sql) => {
    expect(isSqlServerReadBatch(sql)).toBe(false);
    expect(isWriteSqlStatementOn('sqlserver', sql)).toBe(true);
  });

  it.each([
    'SELECT id, total FROM dbo.orders ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY;',
    'WITH recent AS (SELECT * FROM dbo.orders WHERE placed > DATEADD(day, -7, GETDATE())) SELECT COUNT(*) FROM recent',
    "SELECT [delete], [exec] FROM dbo.[update] WHERE note = 'EXEC dbo.purge; COMMIT'",
    'SELECT TOP (10) * FROM dbo.orders -- DELETE later',
  ])('lets %j through as a read', (sql) => {
    expect(isSqlServerReadBatch(sql)).toBe(true);
    expect(isWriteSqlStatementOn('sqlserver', sql)).toBe(false);
  });

  it('treats Lingua\'s Explain as a plan, and keeps the shared check for other engines', () => {
    expect(isWriteSqlStatementOn('sqlserver', 'EXPLAIN DELETE FROM dbo.orders')).toBe(false);
    expect(isWriteSqlStatementOn('postgres', 'SELECT 1 EXEC x')).toBe(true);
    expect(isWriteSqlStatementOn('postgres', 'SELECT 1')).toBe(false);
  });
});

describe('D1 reads', () => {
  it('counts only one SELECT, WITH or VALUES statement with no write as a read', () => {
    for (const read of ['SELECT * FROM users', "SELECT replace(name, 'a', 'b') FROM users", 'WITH x AS (SELECT 1) SELECT * FROM x', 'VALUES (1)', "SELECT 'a; DELETE FROM t'"]) {
      expect(isWriteSqlStatementOn('d1', read), read).toBe(false);
    }
    for (const write of ['SELECT 1; SELECT 2', 'SELECT 1; DELETE FROM t', 'WITH x AS (SELECT 1) REPLACE INTO t SELECT * FROM x', 'PRAGMA foreign_keys = OFF', 'PRAGMA table_list', 'EXPLAIN SELECT 1', 'DELETE FROM t']) {
      expect(isWriteSqlStatementOn('d1', write), write).toBe(true);
    }
    expect(provesReadsOnly('d1')).toBe(true);
    expect(provesReadsOnly('libsql')).toBe(false);
  });
});

describe('SQLite family writes', () => {
  // Postgres hides code in nested comments, $$ bodies and E'' strings; SQLite has none of them.
  const smuggled = [
    'WITH x AS (SELECT 1) /* /* */ DELETE FROM t -- */',
    'SELECT 1 /* /* */; DROP TABLE t -- */',
    'SELECT $$; DROP TABLE t; --$$',
    'WITH x AS (SELECT $$) DELETE FROM t --$$',
    "SELECT E'\\'; DELETE FROM t; --'",
  ];

  it('reads text by SQLite rules, so nothing Postgres-shaped hides a write on D1, libSQL or a SQLite file', () => {
    for (const engine of ['d1', 'libsql', 'sqlite'] as const) {
      for (const sql of smuggled) expect(isWriteSqlStatementOn(engine, sql), `${engine}: ${sql}`).toBe(true);
    }
  });

  it('keeps names and strings as SQLite quotes them', () => {
    for (const read of ['SELECT "a;b", [c;d], `e;f` FROM t', "SELECT 'it''s; fine' FROM t", 'SELECT 1; ', 'SELECT 1 -- trailing; DELETE']) {
      expect(isWriteSqlStatementOn('d1', read), read).toBe(false);
      expect(isWriteSqlStatementOn('libsql', read), read).toBe(false);
    }
    expect(isWriteSqlStatementOn('libsql', 'SELECT 1; SELECT 2')).toBe(true);
  });
});

describe('MySQL and ClickHouse writes', () => {
  // Each reads as one SELECT by Postgres rules, while MySQL sees INTO OUTFILE as code.
  const mysqlSmuggled = [
    "SELECT 1 --1 INTO OUTFILE '/tmp/x'",
    "SELECT 1 /* /* */ INTO OUTFILE '/tmp/x' /* */",
    'SELECT "\\"" INTO OUTFILE \'/tmp/x\' FIELDS TERMINATED BY ""',
    "SELECT 'a\\'' , 1 INTO OUTFILE '/tmp/x' -- '",
    "SELECT 1 AS `'`, 2 INTO OUTFILE \"/tmp/x\" FIELDS TERMINATED BY `'`",
    'SELECT 1 AS $$, 2 INTO OUTFILE "/tmp/x" FIELDS TERMINATED BY "$$"',
    "SELECT 1 # '\n INTO OUTFILE '/tmp/x' -- '",
  ];

  it('reads text by MySQL rules, so no Postgres-shaped token hides a write', () => {
    for (const sql of mysqlSmuggled) expect(isWriteSqlStatementOn('mysql', sql), sql).toBe(true);
    expect(isWriteSqlStatementOn('mysql', 'SELECT 1 --1; DELETE FROM t')).toBe(true);
  });

  it('checks every sql_mode reading of the quotes on MySQL', () => {
    // Under NO_BACKSLASH_ESCAPES the string ends at the second quote and INTO is code.
    expect(isWriteSqlStatementOn('mysql', "SELECT 'a\\' INTO OUTFILE '/tmp/x' -- '")).toBe(true);
    // Under ANSI_QUOTES a double-quoted name takes no backslash escape.
    expect(isWriteSqlStatementOn('mysql', 'SELECT "a\\" INTO OUTFILE \'/tmp/x\' -- "')).toBe(true);
  });

  it('counts MySQL locking reads, assignments and named locks as writes', () => {
    for (const sql of ['SELECT * FROM t LOCK IN SHARE MODE', 'SELECT * FROM t FOR SHARE', 'SELECT @a := 1', "SELECT GET_LOCK('x', 10)", 'SELECT RELEASE_ALL_LOCKS()']) {
      expect(isWriteSqlStatementOn('mysql', sql), sql).toBe(true);
    }
  });

  it('counts unclosed text, several statements and executable comments as writes', () => {
    for (const engine of ['mysql', 'clickhouse'] as const) {
      for (const sql of ["SELECT 'open", 'SELECT 1 /* open', 'SELECT 1; SELECT 2', 'SELECT 1 /*!, (SELECT 1) */', 'SELECT 1 /*M! , 2 */', '']) {
        expect(isWriteSqlStatementOn(engine, sql), `${engine}: ${sql}`).toBe(true);
      }
    }
  });

  it('reads ClickHouse text by its own rules: nested comments, heredocs and backslash escapes', () => {
    for (const sql of [
      "SELECT 1 /* /* */ FROM t INTO OUTFILE 'x' /* */",
      "SELECT 'a\\'' , 1 FROM t INTO OUTFILE 'x' -- '",
      'SELECT `a\\`` , 1 FROM t INTO OUTFILE \'x\' -- `',
      "SELECT $x$ $$ $x$, 1 INTO OUTFILE 'x'",
    ]) {
      expect(isWriteSqlStatementOn('clickhouse', sql), sql).toBe(true);
    }
  });

  it('lets reads through as each server quotes them', () => {
    for (const [engine, sql] of [
      ['mysql', "SELECT 'it''s; DELETE', \"a;\"\" DROP\" FROM t"],
      ['mysql', 'SELECT `del;ete` FROM `update` # ; DELETE FROM t'],
      ['mysql', 'SELECT 1 -- ; DELETE FROM t'],
      ['mysql', 'SELECT a$b FROM t;'],
      ['clickhouse', 'SELECT 1 --; DELETE FROM t'],
      ['clickhouse', 'SELECT 1 /* outer /* inner */ ; DELETE */'],
      ['clickhouse', 'SELECT $q$; DELETE FROM t$q$, a$b$c FROM t'],
      ['clickhouse', 'SELECT count() FROM events SETTINGS max_threads = 2'],
    ] as const) {
      expect(isWriteSqlStatementOn(engine, sql), `${engine}: ${sql}`).toBe(false);
    }
  });
});

describe('redactSqlSecrets on MySQL and ClickHouse', () => {
  it.each([
    ['mysql', 'CREATE USER app IDENTIFIED BY "hunter2"', "CREATE USER app IDENTIFIED BY '•••'"],
    ['mysql', "ALTER USER app IDENTIFIED BY 'hun\\'ter2'", "ALTER USER app IDENTIFIED BY '•••'"],
    ['mysql', 'SELECT * FROM t WHERE dsn = "mysql://root:hunter2@db/x"', "SELECT * FROM t WHERE dsn = '•••'"],
    ['mysql', "SET PASSWORD = 'hunter2'", "SET PASSWORD = '•••'"],
    ['clickhouse', "SELECT * FROM mysql('db:3306', 'x', 't', 'root', 'hun\\'ter2')", "SELECT * FROM mysql('•••', '•••', '•••', '•••', '•••')"],
    ['clickhouse', 'SELECT * FROM url($$https://u:pw@h/x.csv$$)', "SELECT * FROM url('•••')"],
    ['clickhouse', "CREATE USER app IDENTIFIED BY 'open", "CREATE USER app IDENTIFIED BY '•••'"],
  ] as const)('%s masks %j', (engine, sql, expected) => {
    expect(redactSqlSecrets(sql, engine)).toBe(expected);
  });

  it('keeps ordinary strings and names', () => {
    expect(redactSqlSecrets('SELECT \'plain\', "also", `name` FROM t', 'mysql')).toBe('SELECT \'plain\', "also", `name` FROM t');
    expect(redactSqlSecrets('SELECT "col" FROM t WHERE x = \'y\'', 'clickhouse')).toBe('SELECT "col" FROM t WHERE x = \'y\'');
  });
});

describe('mayCreateMysqlTemporaryTable', () => {
  it.each([
    'CREATE TEMPORARY TABLE tmp (id INT)',
    'CALL seed_temp_table()',
    'EXECUTE prepared_stmt',
    '/*!50000 CREATE TEMPORARY TABLE tmp (id INT) */',
    '/*M!100100 CREATE TEMPORARY TABLE tmp (id INT) */',
    "SET @x = '\\'; CALL seed_temp_table(); -- '",
    'SET @x = "\\"; EXECUTE prepared_stmt; -- "',
    "CALL seed_temp_table() -- note\rit's done",
    'CREATE -- x\r /*\n TEMPORARY TABLE tmp (id INT) -- */',
  ])('flags %j', (sql) => {
    expect(mayCreateMysqlTemporaryTable(sql)).toBe(true);
  });

  it.each([
    "SELECT 'CALL foo()' /* temporary */ # execute",
    'SELECT `call`, `execute` FROM `temporary_logs`',
    "SELECT 'it\\'s fine' AS note",
    "SELECT 'it\\'s temporary' AS note",
    "SET @note = 'it\\'s temporary'",
    "INSERT INTO notes VALUES ('Don\\'t call, it\\'s late')",
    'UPDATE orders SET note = "don\\"t call" WHERE id = 1',
    "SELECT 'unterminated",
    'SELECT 1 -- temporary call execute',
    'UPDATE orders SET status = "call" WHERE id = 1',
  ])('does not flag benign %j', (sql) => {
    expect(mayCreateMysqlTemporaryTable(sql)).toBe(false);
  });
});

describe('a lone carriage return in a line comment', () => {
  const engines = ['mysql', 'clickhouse', 'sqlserver', 'sqlite', 'libsql', 'd1', 'postgres', 'duckdb'] as const;

  it.each([
    ['mysql', "SELECT 1 -- x\r/*\n INTO OUTFILE '/tmp/x' -- */"],
    ['mysql', 'WITH x AS (SELECT 1) # \r/*\n DELETE FROM t -- */'],
    ['mysql', 'SELECT 1 -- x\rDELETE FROM t'],
    ['clickhouse', '-- x\r SELECT 1 /*\nDROP TABLE t -- */'],
    ['sqlserver', 'SELECT 1 -- x\rDELETE FROM t'],
  ] as const)('asks %s to confirm the write in %j', (engine, sql) => {
    expect(isWriteSqlStatementOn(engine, sql)).toBe(true);
  });

  it.each(engines)('splits where %s does', (engine) => {
    const texts = splitSqlStatements('SELECT 1 -- a\r; DELETE FROM t', engine).map((s) => s.text);
    const endsAtCr = engine === 'sqlserver' || engine === 'postgres' || engine === 'duckdb';
    expect(texts).toEqual(endsAtCr ? ['SELECT 1 -- a', 'DELETE FROM t'] : ['SELECT 1 -- a\r; DELETE FROM t']);
  });

  it.each([
    "CREATE USER u -- x\r /*\n IDENTIFIED BY 'hunter2' -- */",
    "CREATE USER u -- \r '\n IDENTIFIED BY 'hunter2'",
    "SELECT * FROM t -- note\rdon't \n WHERE password = 'hunter2'",
    "SELECT 1 -- don\r't\n FROM t WHERE jwt = 'hunter2'",
    "SELECT 1 -- a\r\"\n , 2 FROM t WHERE jwt = 'hunter2' -- \"",
    "SELECT 1 -- x\r WHERE password = 'hunter2'",
  ])('masks the secret in %j under either ending', (sql) => {
    for (const engine of engines) expect(redactSqlSecrets(sql, engine), engine).not.toContain('hunter2');
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('hunter2');
  });
});

describe('redactSqlSecrets on long and nested text', () => {
  it.each(['libsql', 'd1', 'sqlite'] as const)('reads block comments as %s does, without nesting', (engine) => {
    expect(redactSqlSecrets("/* a /* b */ SELECT * FROM t WHERE password = 'hunter2'", engine)).not.toContain('hunter2');
  });

  it.each(['mysql', 'postgres'] as const)('still finds the column name after many literals on %s', (engine) => {
    const sql = `SELECT ${"'a', ".repeat(500)}'${'b'.repeat(300)}' FROM t WHERE session_id IN ('one', 'hunter2') AND x = 'kept'`;
    const masked = redactSqlSecrets(sql, engine);
    expect(masked).not.toContain('hunter2');
    expect(masked).toContain("x = 'kept'");
  });
});

describe('redactSqlSecrets behind other quoting, lists and prefixes', () => {
  it('judges each MySQL reading of the quotes on its own', () => {
    const sql = "SELECT * FROM t WHERE name = 'it\\'s' AND session_id = 'hunter2'";
    expect(redactSqlSecrets(sql, 'mysql')).not.toContain('hunter2');
  });

  it.each([
    "SELECT $$don't$$ FROM t WHERE password = 'hunter2'",
    "SELECT 'it\\'s' FROM t WHERE session_id = 'hunter2'",
  ])('reads %j from the original text for every engine', (sql) => {
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('hunter2');
  });

  it('still masks a value that shows only once an earlier mask removes a comment opener', () => {
    expect(redactSqlSecretsOnAnyEngine("password = -- 'hunter2'#")).not.toContain('hunter2');
  });

  it.each(['mysql', 'clickhouse', 'sqlserver', 'postgres'] as const)('masks every item of a long list on %s', (engine) => {
    for (const prefix of ['', 'N']) {
      const items = Array.from({ length: 200 }, (_, i) => `${prefix}'hunter${i}x'`).join(',\n  ');
      expect(redactSqlSecrets(`SELECT * FROM t WHERE session_id IN (${items}) AND name = 'kept'`, engine)).not.toContain('hunter');
    }
  });

  it.each([
    "password NOT IN ('hunter2')",
    "password NOT IN ('a', 'hunter2')",
    "password NOT LIKE 'hunter2'",
    "password not\n ilike 'hunter2'",
  ])('reads past NOT in %j', (condition) => {
    expect(redactSqlSecrets(`SELECT * FROM t WHERE ${condition}`)).not.toContain('hunter2');
  });

  it.each([
    ['sqlserver', "session_id = N'hunter2'"],
    ['sqlserver', "jwt IN (N'hunter2')"],
    ['sqlserver', "jwt NOT IN (N'a', N'hunter2')"],
    ['sqlserver', "password LIKE N'hunter2'"],
    ['mysql', "session_id = N'hunter2'"],
    ['mysql', "session_id = X'hunter2'"],
    ['mysql', "session_id = b'hunter2'"],
    ['mysql', "password = _utf8'hunter2'"],
    ['mysql', "password IN (_utf8mb4 'a', _utf8mb4 'hunter2')"],
    ['postgres', "session_id = N'hunter2'"],
    ['clickhouse', "session_id = x'hunter2'"],
  ] as const)('reads past a string prefix on %s: %j', (engine, condition) => {
    const sql = `SELECT * FROM t WHERE ${condition}`;
    expect(redactSqlSecrets(sql, engine)).not.toContain('hunter2');
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('hunter2');
  });

  it('keeps prefixed and listed values on ordinary columns', () => {
    const list = Array.from({ length: 40 }, (_, i) => `N'v${i}'`).join(', ');
    for (const sql of [
      `SELECT * FROM t WHERE name IN (${list}) AND author NOT LIKE _utf8'ada' AND code = X'0f'`,
      "SELECT password FROM t WHERE name NOT IN (N'ada')",
      "SELECT $$don't$$ FROM t WHERE name = 'ada'",
      "SELECT 'it\\'s' FROM t WHERE name = 'ada'",
    ]) {
      for (const engine of ['mysql', 'sqlserver', 'clickhouse', 'postgres'] as const) {
        expect(redactSqlSecrets(sql, engine), `${engine}: ${sql}`).toBe(sql);
      }
    }
  });
});

describe('redactSqlSecrets around brackets and unquoted credential values', () => {
  it.each([
    "SELECT '[' FROM t WHERE \"token\" NOT LIKE ']' AND [jwt] = 'S3CR'",
    "SELECT * FROM t WHERE x LIKE '%[%' AND [jwt] = 'S3CR'",
  ])('finds the bracketed column after a stray bracket in %j', (sql) => {
    for (const engine of ['sqlserver', 'sqlite'] as const) expect(redactSqlSecrets(sql, engine), engine).not.toContain('S3CR');
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('S3CR');
  });

  it.each([
    ['# password = p@$$w0rd$$2024\nSELECT 1', '# password = •••\nSELECT 1'],
    ['# password = p@$$w0rd\nSELECT 1', '# password = •••\nSELECT 1'],
    ['# token=$$x$$hunter2', "# token='•••'"],
    ['# password = x url https://u:p@$$w0rd@h/x\nSELECT 2', '# password = ••• url https://•••@h/x\nSELECT 2'],
    ['# password = $$w0rd\nSELECT 1', '# password = •••\nSELECT 1'],
  ])('masks the whole unquoted value in %j and keeps the rest', (sql, masked) => {
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(masked);
  });

  it('still masks a dollar-quoted value through its closing tag', () => {
    expect(redactSqlSecretsOnAnyEngine('SELECT * FROM t WHERE password = $$correct horse$$')).toBe(
      "SELECT * FROM t WHERE password = '•••'"
    );
  });
});

describe('redactSqlSecretsOnAnyEngine on a dollar quote inside an expression', () => {
  it.each([
    "UPDATE t SET password = crypt($$my S3CR$$, gen_salt('bf'))",
    'UPDATE t SET password = lower($q$my S3CR$q$)',
    'UPDATE t SET password = name||$$my S3CR$$',
  ])('masks the whole quote in %j', (sql) => {
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('S3CR');
  });
});

describe('redactSqlSecrets preserves valid non-secret SQL code', () => {
  const allEngines = ['postgres', 'duckdb', 'mysql', 'clickhouse', 'sqlserver', 'sqlite', 'libsql', 'd1', undefined] as const;

  it.each([
    'SELECT * FROM sessions s JOIN tokens t ON s.token = t.token',
    'SELECT * FROM t1 JOIN t2 ON t1.token = t2.token',
    'SELECT * FROM sessions WHERE token = oauth2.token',
    'SELECT * FROM sessions WHERE token = $1',
    'SELECT * FROM sessions WHERE token = :tok',
    'SELECT * FROM sessions WHERE token = ?',
    'SELECT * FROM sessions WHERE token = @tok',
    'SET password = NULL',
    'SET password = DEFAULT',
    'SET token = TRUE',
    'SET token = FALSE',
    'SET token = CURRENT_TIMESTAMP',
    'SET token = CURRENT_DATE',
    'SET token = CURRENT_USER',
    'UPDATE users SET api_key = gen_random_uuid()',
    'UPDATE users SET api_key = pgcrypto.gen_random_uuid()',
    'SELECT * FROM "s" JOIN "t" ON "s"."token" = "t"."token"',
    'INSERT INTO sessions (id, token) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET token = excluded.token',
    'SELECT * FROM sessions s JOIN users u ON s.password = u.password_hash',
    'SELECT * FROM s JOIN t ON s.token = s."token"',
    'SELECT * FROM s JOIN t ON s.token = `t`.`token`',
    'SELECT * FROM s JOIN t ON s.token = [t].[token]',
    'SELECT * FROM s JOIN t ON s.token = public.t.token',
  ])('keeps valid SQL intact on every engine: %j', (sql) => {
    for (const engine of allEngines) {
      expect(redactSqlSecrets(sql, engine), String(engine)).toBe(sql);
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(sql);
  });

  it.each([
    ["SET password = crypt('mysecret', gen_salt('bf'))", "SET password = crypt('•••', gen_salt('•••'))"],
    ["UPDATE users SET api_key = md5('secret'), name = 'alice'", "UPDATE users SET api_key = md5('•••'), name = 'alice'"],
    [
      "UPDATE users SET api_key = crypt('mysecret', gen_salt('bf')), name = 'alice'",
      "UPDATE users SET api_key = crypt('•••', gen_salt('•••')), name = 'alice'",
    ],
    [
      "UPDATE users SET api_key = pgcrypto.digest('secret', 'sha256'), name = 'alice'",
      "UPDATE users SET api_key = pgcrypto.digest('•••', '•••'), name = 'alice'",
    ],
    [
      "UPDATE users SET api_key = md5(/* ) */ 'secret'), name = 'alice'",
      "UPDATE users SET api_key = md5(/* ) */ '•••'), name = 'alice'",
    ],
  ])('masks literals inside secret-column function calls while keeping non-secret SQL: %j', (sql, expected) => {
    for (const engine of allEngines) {
      expect(redactSqlSecrets(sql, engine), String(engine)).toBe(expected);
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(expected);
  });

  it.each([
    ['SELECT * FROM "https://h/f.csv?token=abc.def"', 'abc.def'],
    ['SELECT * FROM t WHERE token = correcthorse', 'correcthorse'],
    ['SELECT * FROM t WHERE password = supersecret', 'supersecret'],
    ['SELECT * FROM t WHERE token = $ecret', '$ecret'],
    ['SELECT * FROM t WHERE token = SG.abc123.def456', 'SG.abc123.def456'],
    ['SELECT * FROM t WHERE token = eyJhbGci.eyJzdWIi.sig', 'eyJhbGci'],
    ['SELECT * FROM t WHERE token = sk_live.token', 'sk_live'],
    ['SELECT * FROM t WHERE token = a1b2.token', 'a1b2'],
    ["SELECT 'unclosed\nWHERE token = a.b", 'a.b'],
    ['SELECT 1 /* password=hunter2 */', 'hunter2'],
    ['SELECT 1 /* password=a.b */', 'a.b'],
    ['SELECT 1 -- token=abc123', 'abc123'],
    ['SELECT 1 -- token=a.b', 'a.b'],
    ['SELECT 1 -- note\rWHERE token = a.b', 'a.b'],
    ["SET password = 'hunter2'", 'hunter2'],
    ["SELECT 'postgres://user:pass@host/db'", 'pass'],
    ['SELECT * FROM t WHERE token = fn(password=hunter2)', 'hunter2'],
    ['SELECT * FROM t WHERE token = fn(unclosed', 'unclosed'],
  ])('fails closed and masks %j across every engine', (sql, leaked) => {
    for (const engine of allEngines) {
      expect(redactSqlSecrets(sql, engine), String(engine)).not.toContain(leaked);
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain(leaked);
  });

  it('keeps isolated double-quoted strings masked on MySQL and any-engine', () => {
    const sql = 'SELECT * FROM t WHERE token = "hunter2"';
    expect(redactSqlSecrets(sql, 'mysql')).toBe("SELECT * FROM t WHERE token = '•••'");
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe("SELECT * FROM t WHERE token = '•••'");
  });

  it('masks hash-comment secrets on MySQL, ClickHouse and any-engine', () => {
    const sql = '# password = abc.def\nSELECT 1';
    for (const engine of ['mysql', 'clickhouse'] as const) {
      expect(redactSqlSecrets(sql, engine), engine).toBe('# password = •••\nSELECT 1');
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe('# password = •••\nSELECT 1');
  });

  it('masks nested block-comment secrets on SQL Server and any-engine', () => {
    const sql = 'SELECT /* a /* b */ token = t.token */ 1';
    expect(redactSqlSecrets(sql, 'sqlserver')).not.toContain('t.token');
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('t.token');

    const nestedQuote = "SELECT /* a /* b */ ' */ 1; UPDATE users SET password = 'super-secret'";
    expect(redactSqlSecrets(nestedQuote, 'sqlserver')).not.toContain('super-secret');
    expect(redactSqlSecretsOnAnyEngine(nestedQuote)).not.toContain('super-secret');

    const nestedParen = "UPDATE users SET api_key = md5(/* a /* b */ ) */ 'super-secret')";
    expect(redactSqlSecrets(nestedParen, 'sqlserver')).not.toContain('super-secret');
    expect(redactSqlSecretsOnAnyEngine(nestedParen)).not.toContain('super-secret');
  });

  it.each([
    [
      `UPDATE users SET api_key = "pgcrypto"."digest"('super-secret', 'sha256'), name = 'alice'`,
      `UPDATE users SET api_key = "pgcrypto"."digest"('•••', '•••'), name = 'alice'`,
    ],
    [
      "UPDATE users SET api_key = `md5`('super-secret'), name = 'alice'",
      "UPDATE users SET api_key = `md5`('•••'), name = 'alice'",
    ],
    [
      "UPDATE users SET api_key = [dbo].[hash_secret]('super-secret'), name = 'alice'",
      "UPDATE users SET api_key = [dbo].[hash_secret]('•••'), name = 'alice'",
    ],
    [
      "UPDATE users SET api_key = mydb.pgcrypto.digest('super-secret', 'sha256'), name = 'alice'",
      "UPDATE users SET api_key = mydb.pgcrypto.digest('•••', '•••'), name = 'alice'",
    ],
    [
      "UPDATE users SET api_key = md5 ('super-secret'), name = 'alice'",
      "UPDATE users SET api_key = md5 ('•••'), name = 'alice'",
    ],
  ])('masks literals inside quoted, bracketed, 3-part and spaced function calls: %j', (sql, expected) => {
    for (const engine of allEngines) {
      expect(redactSqlSecrets(sql, engine), String(engine)).toBe(expected);
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(expected);
  });

  it.each([
    'SELECT * FROM t WHERE refresh_token = $1',
    'SELECT * FROM s JOIN t ON s.refresh_token = t.refresh_token',
    'UPDATE users SET hashed_password = NULL WHERE id = 1',
    'UPDATE users SET my_secret = gen_random_uuid() WHERE id = 1',
    'UPDATE users SET api_key = gen_random_uuid () WHERE id = 1',
    'SELECT * FROM t WHERE token = $1::text',
    'SELECT * FROM t WHERE token = t.token::text',
    'SELECT * FROM t WHERE token = NULL::text',
    'UPDATE users SET token = lower(t.token)',
    'UPDATE users SET token = gen_random_bytes(32)',
    'SELECT * FROM t WHERE token = CAST($1 AS uuid)',
    'SELECT * FROM t WHERE token = (t.token)',
    'SELECT * FROM t WHERE token = ?1',
    'SELECT * FROM t WHERE token = :1',
    'SELECT * FROM t WHERE token = public."t".token',
    'SELECT * FROM t WHERE token = public.`t`.token',
    'SELECT * FROM t WHERE token = "db".s.token',
    'SELECT * FROM t WHERE token = public.t."token"',
    'SELECT * FROM t WHERE token = t.md5_hash',
    'SELECT * FROM t WHERE token = t.passwordResetTokenHash',
  ])('preserves snake_case columns, casts, numbered binds, spaced calls, and mixed 3-part chains: %j', (sql) => {
    for (const engine of allEngines) {
      expect(redactSqlSecrets(sql, engine), String(engine)).toBe(sql);
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(sql);
  });

  it('preserves quoted qualifier before secret column assignment', () => {
    const sql = `SELECT * FROM t WHERE "s".token='super-secret'`;
    const expected = `SELECT * FROM t WHERE "s".token='•••'`;
    for (const engine of allEngines) {
      expect(redactSqlSecrets(sql, engine), String(engine)).toBe(expected);
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(expected);
  });

  it.each([
    ["UPDATE users SET password = ('super-secret')", 'super-secret'],
    ['UPDATE users SET password = md5($$super-secret$$)', 'super-secret'],
    ['UPDATE users SET token = md5(sk_live_abc)', 'sk_live_abc'],
    ['UPDATE users SET password = md5(918273645)', '918273645'],
    ['UPDATE users SET password = md5(0xDEADBEEF)', 'DEADBEEF'],
    ["UPDATE users SET password = crypt(hunter2, gen_salt('bf'))", 'hunter2'],
    ['UPDATE users SET password = $1234567', '1234567'],
    ['UPDATE users SET token = a1b2c3(t.x)', 'a1b2c3'],
    ['UPDATE users SET password = p(a(b))w0rd', 'w0rd'],
    ['UPDATE users SET password = p(a,b)w0rd', 'w0rd'],
    ["SELECT * FROM t WHERE token = /* c */ 'super-secret'", 'super-secret'],
    ["SELECT * FROM t WHERE token = -- c\n 'super-secret'", 'super-secret'],
    [`SELECT * FROM t WHERE token = /* ${'c'.repeat(400)} */ 'super-secret'`, 'super-secret'],
    ["UPDATE users SET api_key = /* c */ md5('super-secret')", 'super-secret'],
    ["UPDATE users SET api_key = app2024.encrypt('super-secret')", 'super-secret'],
    ['SELECT * FROM t WHERE password = p(ass)w0rd', 'w0rd'],
    ['SELECT * FROM t WHERE password = pass(word)123', '123'],
    ['SELECT * FROM t WHERE (password = p(ass)w0rd)', 'w0rd'],
    ['SELECT * FROM t WHERE token = a.b (x)123', 'a.b'],
    ['SELECT * FROM t WHERE token = a.b (unclosed', 'a.b'],
    ['SELECT * FROM t WHERE token = AKIA_KEY.token', 'AKIA_KEY'],
    ['SELECT * FROM t WHERE token = SK_LIVE.token', 'SK_LIVE'],
    ['SELECT * FROM t WHERE token = GHP_SECRET.token', 'GHP_SECRET'],
    ['SELECT * FROM t WHERE token = XOXB_SECRET.token', 'XOXB_SECRET'],
    ['SELECT * FROM t WHERE token = secret::text', 'secret'],
    ['SELECT * FROM t WHERE token = t.token||supersecret', 'supersecret'],
    ['https://h/f.csv?a=1&user_token=abc.def', 'abc.def'],
  ])('fails closed on adversarial pattern %j across every engine', (sql, leaked) => {
    for (const engine of allEngines) {
      expect(redactSqlSecrets(sql, engine), String(engine)).not.toContain(leaked);
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain(leaked);
  });

  it.each([
    'SET password = "foo\\"a"."supersecret"',
    'SET password = "foo""a"."supersecret"',
  ])('does not leak escaped-quote chained strings on MySQL or any-engine: %j', (sql) => {
    expect(redactSqlSecrets(sql, 'mysql')).not.toContain('supersecret');
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('supersecret');
  });

  it.each([
    "SELECT * FROM visits WHERE session_date = date_trunc('day', now())",
    "SELECT * FROM e WHERE session_id = (SELECT id FROM sessions WHERE status = 'active' LIMIT 1)",
    "SELECT * FROM t WHERE token_type = lower('BEARER')",
    "SELECT * FROM t WHERE session_path = concat('C:\\', a) AND status = 'live'",
    "SELECT * FROM t WHERE user_auth = lower(d #>> '{a}'); SELECT 'keep'",
  ])('leaves calls on columns that are not a credential intact: %j', (sql) => {
    for (const engine of allEngines) expect(redactSqlSecrets(sql, engine), String(engine)).toBe(sql);
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(sql);
  });

  it.each([
    ["UPDATE users SET api_key = t.salt || 'hunter2'", "UPDATE users SET api_key = ••• || 'hunter2'"],
    ["UPDATE users SET api_key = t.salt + 'hunter2'", "UPDATE users SET api_key = ••• + 'hunter2'"],
    ["UPDATE users SET api_key = lower(t.salt) || 'hunter2'", "UPDATE users SET api_key = •••) || 'hunter2'"],
  ])('still changes a value built by concatenation, so export checks flag it: %j', (sql, expected) => {
    for (const engine of allEngines) expect(redactSqlSecrets(sql, engine), String(engine)).toBe(expected);
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(expected);
  });

  it('keeps a lone bracketed name only where brackets quote a name', () => {
    for (const engine of ['sqlserver', 'sqlite', 'libsql', 'd1'] as const) {
      expect(redactSqlSecrets('SELECT * FROM s WHERE token = [col]', engine), engine).toBe('SELECT * FROM s WHERE token = [col]');
      expect(redactSqlSecrets("UPDATE s SET token = [md5] ('x')", engine), engine).toBe("UPDATE s SET token = [md5] ('•••')");
    }
    for (const sql of ['UPDATE s SET password = [hunter2]', 'UPDATE s SET password = md5([hunter2])']) {
      for (const engine of ['postgres', 'duckdb', 'mysql', 'clickhouse', undefined] as const) {
        expect(redactSqlSecrets(sql, engine), String(engine)).not.toContain('hunter2');
      }
      expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('hunter2');
    }
  });

  it('does not take code after a comment for a call named in it', () => {
    const sql = "-- token = x\n(SELECT 'keep')";
    for (const engine of allEngines) expect(redactSqlSecrets(sql, engine), String(engine)).toBe("-- token = •••\n(SELECT 'keep')");
  });

  it('keeps the code after a call whose string one reading leaves open', () => {
    const sql = "SELECT * FROM t WHERE api_key = md5('it\\'s') AND status = 'live'";
    expect(redactSqlSecrets(sql, 'mysql')).toContain("AND status = 'live'");
    expect(redactSqlSecretsOnAnyEngine(sql)).toContain("AND status = 'live'");
  });

  it('handles deeply nested credential calls without quadratic slowdown', () => {
    const start = Date.now();
    redactSqlSecrets('token=a('.repeat(5000) + ')'.repeat(5000), 'postgres');
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('handles many unclosed parentheses in linear time without quadratic slowdown', () => {
    const sql = `${'SELECT * FROM t WHERE token = fn('.repeat(2000)}`;
    const start = Date.now();
    const masked = redactSqlSecrets(sql, 'postgres');
    expect(Date.now() - start).toBeLessThan(2000);
    expect(masked).not.toContain('fn(');
  });
});

describe('redactSqlSecrets on INSERT values, declarations and credential functions', () => {
  const engines = ['postgres', 'duckdb', 'mysql', 'clickhouse', 'sqlserver', 'sqlite', 'libsql', 'd1', undefined] as const;
  const expectOnEveryEngine = (sql: string, expected: string) => {
    for (const engine of engines) expect(redactSqlSecrets(sql, engine), String(engine)).toBe(expected);
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(expected);
  };

  // `•••` marks the value to mask; the input carries `clave` there.
  it.each([
    "INSERT INTO users (email, password) VALUES ('a@b.c', '•••')",
    "INSERT INTO users (email, password, role) VALUES ('a@b.c', '•••', 'admin'), ('d@e.f', '•••', 'user')",
    "INSERT INTO sessions (id, token) VALUES (1, '•••') ON CONFLICT (id) DO UPDATE SET token = excluded.token",
    "INSERT OR REPLACE INTO public.users (email, api_key) VALUES ('a@b.c', '•••')",
    "INSERT IGNORE INTO users (email, password) VALUE ('a@b.c', '•••')",
    "REPLACE INTO users (email, password) VALUES ('a@b.c', '•••')",
    "INSERT INTO users (email, password) VALUES ROW('a@b.c', '•••'), ROW('d@e.f', '•••')",
    "INSERT INTO users PARTITION (p0) (email, password) VALUES ('a@b.c', '•••')",
    "INSERT TOP (1) INTO users WITH (TABLOCK) (email, password) VALUES ('a@b.c', '•••')",
    "MERGE t USING s ON t.id = s.id WHEN NOT MATCHED THEN INSERT (email, password) VALUES ('a@b.c', '•••')",
    "INSERT INTO users (\"email\", \"password\") VALUES ('a@b.c', '•••')",
    "INSERT INTO users (`email`, `api_key`) VALUES ('a@b.c', '•••')",
    "INSERT INTO users ([email], [clientSecret]) VALUES ('a@b.c', '•••')",
    "INSERT INTO users (id, email, password) OVERRIDING SYSTEM VALUE VALUES (1, 'a@b.c', '•••')",
    "INSERT INTO users (email, password) OUTPUT LEN(inserted.id) VALUES ('a@b.c', '•••')",
    "INSERT INTO users (email, password) SETTINGS async_insert=1, wait_for_async_insert=1 VALUES ('a', '•••')",
    "INSERT INTO users (email, password) FORMAT Values ('a', '•••')",
    "INSERT INTO users (attrs, password) VALUES ({'a': 'x', 'b': 'y'}, '•••')",
    "INSERT INTO users (tags, password) VALUES (['x', 'y'], '•••')",
    "INSERT INTO users (id, /* a, (b */ email, password) VALUES (1, /* a, b */ 'x', '•••')",
    "INSERT INTO users (email, password, note) VALUES (CONCAT('a,(b', 'c'), crypt('•••', gen_salt('•••')), 'keep')",
    "INSERT INTO users (email, password) VALUES ('a@b.c', '•••'",
    "INSERT INTO users (email, password) SETTINGS x = tuple(1) VALUES ('a@b.c', '•••')",
    "INSERT INTO t (name, password) OUTPUT inserted.password INTO @log (password) VALUES ('alice', '•••')",
    "MERGE t USING (VALUES ('a@b.c', '•••'), ('d@e.f', '•••')) AS s (email, password) ON t.email = s.email WHEN MATCHED THEN DELETE",
    "SELECT * FROM (VALUES ('a@b.c', '•••')) v(email, password)",
    "WITH n(email, password) AS (VALUES ('a@b.c', '•••')) INSERT INTO users SELECT * FROM n",
    "DECLARE @password VARCHAR(64) = '•••', @note VARCHAR(64) = 'keep'",
    "DECLARE v_password VARCHAR(255) DEFAULT '•••'",
    "DECLARE v_token CONSTANT character varying(20) COLLATE \"C\" NOT NULL := '•••'",
    "DECLARE v_password users.password%TYPE := '•••'",
    "DECLARE v_password text[] := '•••'",
    "DECLARE v_password VARCHAR(10) CHARACTER SET utf8 DEFAULT '•••'",
    "DECLARE v_password VARCHAR(64) NOT NULL COLLATE utf8mb4_bin DEFAULT '•••'",
    "DECLARE @password [nvarchar](64) = '•••'",
    "DECLARE @password nvarchar(64) = ('•••')",
    "SELECT @password := '•••'",
    "COPY t FROM 's3://b/k' CREDENTIALS '•••'",
    "COPY t FROM 's3://b/k' CREDENTIALS AS '•••'",
    "COPY t FROM 's3://b/k' ACCESS_KEY_ID 'id' SECRET_ACCESS_KEY '•••'",
    "SELECT set_config('app.jwt_secret', '•••', true)",
    "SELECT set_config('app.encryption_key', '•••', false)",
    "SELECT pg_catalog.set_config('auth.api_key', concat('•••', x), false)",
    "SELECT * FROM url('https://a.co/d', 'JSON', headers('Accept' = 'json', 'X-Api-Key' = '•••'))",
    "SELECT * FROM urlCluster('c', 'https://a.co/d', 'JSON', headers('Authorization' = '•••', 'Accept' = 'json'))",
    "INSERT INTO api_keys (name, api_key) SELECT 'x', '•••'",
    "INSERT INTO api_keys (name, api_key) (SELECT 'x', '•••')",
    "INSERT INTO api_keys (name, api_key) SELECT 'x', '•••' FROM t WHERE kind = 'web' UNION ALL SELECT 'y', '•••'",
    "INSERT INTO users (id, name, password) SELECT s.*, '•••' FROM staging s",
    "INSERT INTO users (name, password) SELECT DISTINCT ON (a, b) f('a', 'b'), crypt('•••', gen_salt('•••')) FROM t",
    "INSERT TOP (1) INTO users WITH (TABLOCK) (email, password) SELECT TOP (1) 'a@b.c', '•••'",
    "INSERT INTO a (password) OUTPUT inserted.id SELECT '•••' INSERT INTO b (name) VALUES ('keep')",
    "WITH n(name, token) AS (SELECT 'x', '•••' UNION SELECT 'y', '•••') SELECT * FROM n WHERE name = 'x'",
    "EXEC sp_addlogin '•••', '•••'",
    "EXEC sp_addlinkedsrvlogin '•••', '•••', NULL, '•••', '•••'",
  ])('masks only the credential: %s', (expected) => {
    expectOnEveryEngine(expected.replaceAll('•••', 'clave'), expected);
  });

  it.each([
    ["INSERT INTO users ([e]]x], [password]) VALUES ('a', 'clave')", "INSERT INTO users ([e]]x], [password]) VALUES ('a', '•••')"],
    ["INSERT INTO users ([user (x], password) VALUES ('a', 'clave')", "INSERT INTO users ([user (x], password) VALUES ('a', '•••')"],
    ["INSERT INTO users ([a)], [password]) VALUES ('a', 'clave')", "INSERT INTO users ([a)], [password]) VALUES ('a', '•••')"],
  ])('keeps the slots in place around a bracketed name: %s', (sql, expected) => {
    expect(redactSqlSecrets(sql, 'sqlserver')).toBe(expected);
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(expected);
  });

  it.each([
    "DO $$ DECLARE v_password text := '•••'; BEGIN PERFORM f('keep'); END $$",
    "DO $$ BEGIN INSERT INTO users (email, password) VALUES ('a', '•••'); END $$",
    "DO $$ BEGIN PERFORM set_config('app.jwt_secret', '•••', true); END $$",
    "CREATE FUNCTION f() RETURNS void AS $fn$ DECLARE a int; v_password text DEFAULT '•••'; BEGIN END $fn$ LANGUAGE plpgsql",
  ])('reads a dollar-quoted body on Postgres: %s', (expected) => {
    const sql = expected.replaceAll('•••', 'clave');
    expect(redactSqlSecrets(sql, 'postgres')).toBe(expected);
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('clave');
  });

  it.each(["= 'clave'", "DEFAULT 'clave'"])('finds the DECLARE of a long block: v_password text %s', (value) => {
    const others = Array.from({ length: 20 }, (_, i) => `counter_${i} integer;`).join(' ');
    const sql = `DO $$ DECLARE ${others} /* begin */ v_password text ${value}; BEGIN END $$`;
    expect(redactSqlSecrets(sql, 'postgres')).toBe(sql.replace('clave', '•••'));
    expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('clave');
  });

  it.each(['DESCRIBE TABLE', 'DESC TABLE', 'INSERT INTO TABLE FUNCTION'])('reads a function call after %s', (lead) => {
    expectOnEveryEngine(`${lead} icebergS3('place', 'clave')`, `${lead} icebergS3('•••', '•••')`);
  });

  it.each(['0x636C617665', '1234567890123'])('masks the unquoted value %s as after an equals sign', (value) => {
    expectOnEveryEngine(
      `INSERT INTO users (id, session, password) VALUES (20260101, 20260102, ${value})`,
      'INSERT INTO users (id, session, password) VALUES (20260101, 20260102, •••)'
    );
  });

  it.each(["N'clave'", "E'clave'"])('masks a prefixed value: %s', (value) => {
    for (const sql of [`INSERT INTO users (email, password) VALUES ('a', ${value})`, `DECLARE @password NVARCHAR(100) = ${value}`]) {
      for (const engine of engines) expect(redactSqlSecrets(sql, engine), String(engine)).not.toContain('clave');
      expect(redactSqlSecretsOnAnyEngine(sql)).not.toContain('clave');
    }
  });

  it('masks a dollar-quoted value', () => {
    const sql = "INSERT INTO users (email, password) VALUES ('a', $$clave$$)";
    const expected = "INSERT INTO users (email, password) VALUES ('a', '•••')";
    for (const engine of ['postgres', 'duckdb', 'clickhouse', 'libsql', 'd1', undefined] as const) {
      expect(redactSqlSecrets(sql, engine), String(engine)).toBe(expected);
    }
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(expected);
  });

  it.each([
    "INSERT INTO users (email, name) VALUES ('a@b.c', 'Alice')",
    "INSERT INTO users (email, password) VALUES ('a@b.c', $1), ('d@e.f', :pw), ('g@h.i', NULL), ('j@k.l', DEFAULT), ('m@n.o', gen_random_uuid())",
    "INSERT INTO users (email, password) SELECT email, password FROM staging WHERE kind = 'web'",
    "INSERT INTO users (email, name) SELECT 'a@b.c', 'Alice'",
    "INSERT INTO sessions (id, token) SELECT 1, NULL; SELECT 'a', 'b'",
    "CREATE TABLE t (token text) SELECT 'web' AS kind",
    "SELECT * FROM t WHERE id IN (token) UNION SELECT 'web'",
    "INSERT INTO users VALUES ('a@b.c', 'pw')",
    'INSERT INTO users (email, password) DEFAULT VALUES',
    "SELECT password FROM t WHERE name = 'alice'",
    "SELECT * FROM t WHERE token IS NOT NULL AND status = 'active'",
    "SELECT * FROM t WHERE credentials = $1 AND status = 'active'",
    "UPDATE session SET status = 'active'",
    "SELECT * FROM auth JOIN session ON kind = 'web'",
    "CREATE TABLE t (token text, kind text DEFAULT 'web')",
    "CREATE TABLE s (token_type varchar(10) NOT NULL DEFAULT 'bearer', auth_provider text DEFAULT 'google')",
    "ALTER TABLE users ADD COLUMN auth_provider text NOT NULL DEFAULT 'local'",
    "ALTER TABLE users ALTER COLUMN session_kind SET DEFAULT 'web'",
    "ALTER TABLE session ADD DEFAULT 'web' FOR kind",
    "DECLARE @n int; CREATE TABLE t (auth_provider text DEFAULT 'local')",
    "SELECT * FROM session WHERE (kind) = 'web'",
    "SELECT * FROM t WHERE a = @token AND (kind) = 'web'",
    "SELECT * FROM t WHERE x IN (VALUES ('a')) AND (token) IS NULL",
    "INSERT INTO oss (name) VALUES ('keep')",
    "INSERT INTO public.iceberg (name) VALUES ('keep')",
    "CREATE TABLE paimon (id int, kind text DEFAULT 'web')",
    "CREATE TABLE t (id int, -- declare the kind\n auth_provider text DEFAULT 'local')",
    "CREATE TABLE IF NOT EXISTS hudi (id int, kind text DEFAULT 'web')",
    "CREATE TABLE a (id int REFERENCES cosn (id), kind text DEFAULT 'web')",
    "SELECT set_config('search_path', 'public', false)",
    "SELECT * FROM hdfs('hdfs://host/path', 'TSV', 'id UInt32')",
  ])('leaves SQL without a credential in reach as written: %s', (sql) => {
    expectOnEveryEngine(sql, sql);
  });

  it.each([
    's3Queue',
    'paimon',
    'paimonS3',
    'paimonAzureCluster',
    'ytsaurus',
    'arrowFlight',
    'azureBlobStorageCluster',
    'iceberg',
    'icebergS3',
    'icebergS3Cluster',
    'icebergAzure',
    'deltaLake',
    'deltaLakeS3',
    'deltaLakeAzure',
    'deltaLakeCluster',
    'hudi',
    'cosn',
    'oss',
    'dblink',
    'dblink_connect',
    'dblink_connect_u',
    'dblink_exec',
    'OPENROWSET',
    'OPENDATASOURCE',
  ])('masks every literal in a statement that calls %s', (name) => {
    expectOnEveryEngine(`SELECT * FROM ${name}('place', 'clave')`, `SELECT * FROM ${name}('•••', '•••')`);
  });

  it('stays linear on many tuples and on parentheses that never close', () => {
    const tuples = Array.from({ length: 2000 }, (_, i) => `('u${i}@x.co', 'pw${i}')`).join(', ');
    const start = Date.now();
    const masked = redactSqlSecrets(`INSERT INTO users (email, password) VALUES ${tuples}`, 'postgres');
    redactSqlSecrets(`INSERT INTO users (email, password) VALUES ${'('.repeat(50_000)}`, 'postgres');
    redactSqlSecrets(`INSERT INTO t (${'token,'.repeat(16_000)}a) VALUES ${'(),'.repeat(32_000)}`, 'postgres');
    redactSqlSecrets(`(token)${' '.repeat(100_000)}x`, 'postgres');
    expect(Date.now() - start).toBeLessThan(2000);
    expect(masked).toContain("'u1999@x.co', '•••'");
    expect(masked).not.toContain("'pw");
  });
});

describe('redactSqlSecrets on Spanish names and connection strings', () => {
  const engines = ['postgres', 'duckdb', 'mysql', 'clickhouse', 'sqlserver', 'sqlite', 'libsql', 'd1', undefined] as const;
  const expectOnEveryEngine = (sql: string, expected: string) => {
    for (const engine of engines) expect(redactSqlSecrets(sql, engine), String(engine)).toBe(expected);
    expect(redactSqlSecretsOnAnyEngine(sql)).toBe(expected);
  };

  // `•••` marks the value to mask; the input carries `hunter2` there.
  it.each([
    "INSERT INTO usuarios (correo, contraseña, clave) VALUES ('a@b.co', '•••', '•••')",
    "UPDATE usuarios SET contraseña = '•••', nombre = 'Ana'",
    "UPDATE usuarios SET contrasena = '•••' WHERE nombre = 'Ana'",
    "SELECT * FROM usuarios WHERE CONTRASEÑA_HASH = '•••'",
    'SELECT * FROM usuarios WHERE "contraseña" = \'•••\'',
    "SELECT * FROM usuarios WHERE [contraseña] = '•••'",
    "SELECT * FROM usuarios WHERE usu_clave = '•••' AND nombre = 'Ana'",
    "UPDATE ajustes SET claveApi = '•••', secreto = '•••', credenciales = '•••', senha = '•••', pais = 'CO'",
    "DECLARE @contraseña nvarchar(50) = '•••'",
    "UPDATE usuarios SET contraseña = crypt('•••', gen_salt('•••'))",
    'SET contraseña = •••',
    'Server=db; Contraseña=•••; Database=x',
  ])('masks the value of %s', (expected) => {
    expectOnEveryEngine(expected.replaceAll('•••', 'hunter2'), expected);
  });

  it('reads a decomposed ñ as the composed one', () => {
    const sql = "UPDATE usuarios SET contraseña = 'hunter2'".normalize('NFD');
    expectOnEveryEngine(sql, sql.replace('hunter2', '•••'));
  });

  it.each([
    "SELECT * FROM productos WHERE clave_producto = 'A001'",
    "SELECT * FROM productos WHERE prod_clave = 'A001'",
    "SELECT * FROM paginas WHERE palabra_clave = 'sql'",
    'SELECT * FROM productos WHERE clave = 1001',
    "INSERT INTO productos (clave, nombre) VALUES (100100, 'Mesa')",
    "SELECT * FROM usuarios WHERE contraseña = $1 AND nombre = 'Ana'",
    'SELECT * FROM a JOIN b ON a.contraseña = b.contraseña',
    'SELECT * FROM a JOIN b ON a."contraseña" = "b"."contraseña"',
    "UPDATE usuarios SET contraseña = gen_random_uuid(), nombre = 'Ana'",
  ])('leaves %s as written', (sql) => {
    expectOnEveryEngine(sql, sql);
  });

  it.each([
    ['Server=db; Password=summer.winter; Database=x', 'Server=db; Password=•••; Database=x'],
    ['Password=summer.winter;Server=db', 'Password=•••;Server=db'],
    ['Data Source=db;User ID=sa;Pwd=summer.winter', 'Data Source=db;User ID=sa;Pwd=•••'],
  ])('masks a dotted password in the connection string %s', (sql, expected) => {
    expectOnEveryEngine(sql, expected);
  });

  it('still reads a dotted value as a column in a statement', () => {
    const sql = 'UPDATE sessions SET token = t.token FROM t; SELECT 1';
    expectOnEveryEngine(sql, sql);
  });

  it('stays linear on nested and repeated SELECT lists', () => {
    const start = Date.now();
    redactSqlSecrets('(token) AS (SELECT '.repeat(10_000), 'postgres');
    redactSqlSecrets(`INSERT INTO t (a, token) SELECT 'x', 'y'${" UNION SELECT 'x', 'y'".repeat(5_000)}`, 'postgres');
    redactSqlSecrets(`INSERT INTO t (token)${' '.repeat(100_000)}x`, 'postgres');
    redactSqlSecrets('Password=a.b; '.repeat(10_000), 'postgres');
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('isLocalWriteSql', () => {
  it('classifies reads and plain EXPLAIN (even commented) as non-writes and mutations as writes', () => {
    expect(isLocalWriteSql('SELECT 1')).toBe(false);
    expect(isLocalWriteSql('-- plan\nEXPLAIN SELECT * FROM orders')).toBe(false);
    expect(isLocalWriteSql('/* comment */ EXPLAIN WITH a AS (SELECT 1) SELECT * FROM a')).toBe(false);
    expect(isLocalWriteSql('EXPLAIN ANALYZE DELETE FROM orders')).toBe(true);
    expect(isLocalWriteSql('UPDATE orders SET paid = true')).toBe(true);
    expect(isLocalWriteSql('SELECT 1; DELETE FROM orders')).toBe(true);
    expect(isLocalWriteSql("COPY (SELECT 1) TO 'out.csv' (FORMAT csv)")).toBe(true);
  });
});

describe('isNonAtomicWriteBatch', () => {
  it('keeps single atomic statements across Postgres, MySQL, and SQL Server atomic', () => {
    expect(isNonAtomicWriteBatch('postgres', 'UPDATE orders SET paid = true')).toBe(false);
    expect(isNonAtomicWriteBatch('postgres', 'INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 2')).toBe(false);
    expect(isNonAtomicWriteBatch('sqlserver', 'UPDATE orders SET paid = 1 WHERE id = 2;')).toBe(false);
    expect(isNonAtomicWriteBatch('sqlserver', 'INSERT INTO t (a) SELECT a FROM s UNION ALL SELECT b FROM s2')).toBe(false);
    expect(isNonAtomicWriteBatch('sqlserver', 'WITH cte AS (SELECT 1 AS a) UPDATE t SET a = cte.a FROM cte')).toBe(false);
    expect(
      isNonAtomicWriteBatch(
        'sqlserver',
        'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1 WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id) WHEN NOT MATCHED BY SOURCE THEN DELETE'
      )
    ).toBe(false);
    expect(
      isNonAtomicWriteBatch(
        'sqlserver',
        'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED AND s.x = 1 THEN UPDATE SET a = 1 WHEN MATCHED THEN UPDATE SET b = 2'
      )
    ).toBe(false);
    expect(isNonAtomicWriteBatch('sqlserver', "UPDATE t SET note = 'x; DELETE FROM t' -- ; DROP TABLE t")).toBe(false);
    expect(isNonAtomicWriteBatch('mysql', "UPDATE t SET note = 'it\\'s ok' WHERE id = 1")).toBe(false);
    expect(isNonAtomicWriteBatch('mysql', "UPDATE t SET note = '/*!50000 literal */' WHERE id = 1")).toBe(false);
  });

  it('flags ClickHouse writes, procedures/anonymous blocks, MySQL #/executable comments, and multi-statement or unclosed T-SQL batches', () => {
    expect(isNonAtomicWriteBatch('clickhouse', 'INSERT INTO events VALUES (1)')).toBe(true);
    expect(isNonAtomicWriteBatch('postgres', 'CALL rebuild_cache()')).toBe(true);
    expect(isNonAtomicWriteBatch('postgres', 'DO $$ BEGIN UPDATE t SET a = 1; END $$')).toBe(true);
    expect(isNonAtomicWriteBatch('mysql', '# comment\nCALL p()')).toBe(true);
    expect(isNonAtomicWriteBatch('mysql', '/*!50000 CALL p() */')).toBe(true);
    expect(isNonAtomicWriteBatch('mysql', '/*M! CALL p() */')).toBe(true);
    expect(isNonAtomicWriteBatch('sqlserver', 'UPDATE a SET x = 1\nSET @v = 2')).toBe(true);
    expect(isNonAtomicWriteBatch('sqlserver', 'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1\nSET @v = 2')).toBe(true);
    expect(isNonAtomicWriteBatch('sqlserver', 'UPDATE t SET a = 1 DELETE FROM t')).toBe(true);
    expect(isNonAtomicWriteBatch('sqlserver', 'INSERT INTO t VALUES (1) SELECT 1')).toBe(true);
    expect(isNonAtomicWriteBatch('sqlserver', 'UPDATE t SET a = 1; DELETE FROM t')).toBe(true);
    expect(isNonAtomicWriteBatch('sqlserver', 'UPDATE t SET a = 1 FROM t JOIN u ON (t.id = u.id) DELETE FROM t')).toBe(true);
    expect(isNonAtomicWriteBatch('sqlserver', 'EXEC dbo.rebuild')).toBe(true);
    expect(isNonAtomicWriteBatch('sqlserver', "UPDATE t SET a = 'unclosed")).toBe(true);
    expect(isNonAtomicWriteBatch('postgres', '; CALL p()')).toBe(true);
    expect(isNonAtomicWriteBatch('mysql', '; CALL p()')).toBe(true);
    expect(isNonAtomicWriteBatch('postgres', '; DO $$ BEGIN UPDATE t SET a = 1; END $$')).toBe(true);
  });
});
