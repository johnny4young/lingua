import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearRegistryForTests, mintFileCapability, mintRootCapability } from '../../../src/main/ipc/projectCapabilities';
import { createSqlLocalEngine } from '../../../src/main/sqlLocal/engine';
import type { SqlLocalOpened, SqlLocalQueryResult } from '../../../src/shared/sqlLocal';
import { prepareMountedLocalSql } from '../../../src/shared/sqlMountedPaths';

describe('sqlLocal zero-copy folder mount and security guards', () => {
  let root = '';
  let mountedDir = '';
  let realMountedDir = '';
  let outsideDir = '';
  let engineRoot = '';
  const engine = createSqlLocalEngine(async () => ({ DuckDBInstance }));

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'lingua-folder-mount-test-'));
    mountedDir = path.join(root, 'project');
    outsideDir = path.join(root, 'outside');
    engineRoot = path.join(root, 'engine');
    mkdirSync(path.join(mountedDir, 'data'), { recursive: true });
    mkdirSync(path.join(mountedDir, 'tainted'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    mkdirSync(path.join(mountedDir, 'deep'), { recursive: true });
    writeFileSync(path.join(mountedDir, 'campaigns.csv'), 'campaign_id,channel\n1,search\n2,social\n');
    writeFileSync(path.join(outsideDir, 'secrets.csv'), 'key,val\naws,SECRET123\n');
    symlinkSync(path.join(outsideDir, 'secrets.csv'), path.join(mountedDir, 'tainted', 'evil-link.csv'));
    symlinkSync(path.join(mountedDir, 'tainted'), path.join(mountedDir, 'deep', 'tainted-dir-link'));

    // Generate two real Parquet files inside `mountedDir/data/` for glob scanning.
    const builder = await DuckDBInstance.create(':memory:');
    const conn = await builder.connect();
    const p1 = path.join(mountedDir, 'data', 'events_2025.parquet').replaceAll("'", "''");
    const p2 = path.join(mountedDir, 'data', 'events_2026.parquet').replaceAll("'", "''");
    await conn.run(`COPY (SELECT 1 AS event_id, 'CO' AS country UNION ALL SELECT 2, 'MX') TO '${p1}' (FORMAT PARQUET)`);
    await conn.run(`COPY (SELECT 3 AS event_id, 'BR' AS country) TO '${p2}' (FORMAT PARQUET)`);
    conn.closeSync();
    builder.closeSync();

    realMountedDir = realpathSync(mountedDir);
  });

  afterAll(async () => {
    clearRegistryForTests();
    await engine.dispose();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('queries relative Parquet globs and CSV files zero-copy inside the mounted folder', async () => {
    const opened = await engine.handle<SqlLocalOpened>({
      type: 'open',
      owner: 7,
      persist: false,
      paths: {
        database: path.join(engineRoot, 'lingua.duckdb'),
        files: path.join(engineRoot, 'files'),
        temp: path.join(engineRoot, 'tmp'),
        mountedDir,
        realMountedDir,
        mountedName: 'project',
      },
    });
    expect(opened.mountedFolder).toEqual({ name: 'project', readOnly: true });

    const connId = await engine.handle<string>({ type: 'connect', owner: 7, engineId: opened.engineId });

    const parquetRes = await engine.handle<SqlLocalQueryResult>({
      type: 'query',
      owner: 7,
      connectionId: connId,
      sql: "SELECT event_id, country FROM 'data/*.parquet' ORDER BY event_id",
    });
    expect(parquetRes.rows).toEqual([
      { event_id: 1, country: 'CO' },
      { event_id: 2, country: 'MX' },
      { event_id: 3, country: 'BR' },
    ]);

    const csvRes = await engine.handle<SqlLocalQueryResult>({
      type: 'query',
      owner: 7,
      connectionId: connId,
      sql: "SELECT channel FROM read_csv_auto('campaigns.csv') ORDER BY campaign_id",
    });
    expect(csvRes.rows).toEqual([{ channel: 'search' }, { channel: 'social' }]);

    const commaFromRes = await engine.handle<SqlLocalQueryResult>({
      type: 'query',
      owner: 7,
      connectionId: connId,
      sql: "SELECT a.event_id, b.country AS next_country FROM 'data/events_2025.parquet' a, 'data/events_2026.parquet' b WHERE a.event_id = 1",
    });
    expect(commaFromRes.rows).toEqual([{ event_id: 1, next_country: 'BR' }]);

    // Exporting to a valid lingua_export_* file inside `filesDir` continues to work while mounted.
    const exportName = 'lingua_export_12345678-1234-4123-8123-1234567890ab.csv';
    const exportPath = path.join(opened.filesDir, exportName).replaceAll("'", "''");
    await engine.handle({
      type: 'query',
      owner: 7,
      connectionId: connId,
      sql: `COPY (SELECT 42 AS answer) TO '${exportPath}' (HEADER, DELIMITER ',')`,
    });
    const exportedBytes = await engine.handle<Uint8Array>({ type: 'read-file', owner: 7, engineId: opened.engineId, name: exportName });
    expect(Buffer.from(exportedBytes).toString('utf8')).toContain('42');
  });

  it('blocks writes into the mounted folder, traversal paths, dynamic expressions, and external symlinks', async () => {
    const opened = await engine.handle<SqlLocalOpened>({
      type: 'open',
      owner: 8,
      persist: false,
      paths: {
        database: path.join(engineRoot, 'lingua2.duckdb'),
        files: path.join(engineRoot, 'files2'),
        temp: path.join(engineRoot, 'tmp2'),
        mountedDir,
        realMountedDir,
        mountedName: 'project',
      },
    });
    const connId = await engine.handle<string>({ type: 'connect', owner: 8, engineId: opened.engineId });

    const dotTraversalFromFilesDir = `${opened.filesDir}/../../project/tainted/evil-link.csv`.replaceAll("'", "''");
    for (const badSql of [
      "SELECT * FROM '../outside/secrets.csv'",
      "SELECT * FROM 'tainted/evil-link.csv'",
      "SELECT * FROM 'campaigns.csv', 'tainted/evil-link.csv'",
      "SELECT * FROM 'tainted/*.csv'",
      "SELECT * FROM 'deep/**/*.csv'",
      `SELECT * FROM '${dotTraversalFromFilesDir}'`,
      "SELECT E'\\'' AS q; COPY (SELECT 1) TO 'data/out.parquet'",
      "SELECT * FROM read_csv_auto('campaigns' || '.csv')",
      "COPY (SELECT 1) TO 'data/out.parquet'",
      `COPY (SELECT 1) TO '${path.join(realMountedDir, 'out.parquet').replaceAll("'", "''")}'`,
      "EXPLAIN ANALYZE COPY (SELECT 1) TO 'data/out.parquet'",
      `EXPORT DATABASE '${realMountedDir.replaceAll("'", "''")}'`,
      "ATTACH 'warehouse.duckdb' AS ext",
      "PRAGMA import_database('deep/tainted-dir-link')",
      "INSERT INTO trim (FROM 'tainted/evil-link.csv')",
      "INSERT INTO extract (SELECT * FROM 'tainted/evil-link.csv')",
      "SELECT * FROM t, trim (FROM 'tainted/evil-link.csv')",
    ]) {
      await expect(
        engine.handle({ type: 'query', owner: 8, connectionId: connId, sql: badSql }),
        `expected rejection for: ${badSql}`
      ).rejects.toThrow(/Permission Error|Cannot access/i);
    }
  });

  it('rewrites array literal paths in read_parquet and leaves non-file string literals untouched', () => {
    const prepared = prepareMountedLocalSql(
      "SELECT * FROM read_parquet(['data/a.parquet', 'data/b.parquet']) WHERE country = 'CO/MX'",
      '/workspace/proj',
      '/app/files'
    );
    expect(prepared.sql).toBe(
      "SELECT * FROM read_parquet(['/workspace/proj/data/a.parquet', '/workspace/proj/data/b.parquet']) WHERE country = 'CO/MX'"
    );
    expect(prepared.referencedPaths).toEqual(['/workspace/proj/data/a.parquet', '/workspace/proj/data/b.parquet']);
  });

  it('leaves FROM-argument literals in EXTRACT, TRIM and SUBSTRING unrewritten but still checks them', () => {
    for (const [sql, checked] of [
      ["SELECT trim(BOTH '0' FROM '000123')", ['/workspace/proj/000123']],
      ["SELECT EXTRACT(year FROM '2020-05-01'::DATE)", ['/workspace/proj/2020-05-01']],
      ["SELECT substring('abc' FROM 2), overlay('abc' PLACING 'x' FROM 2)", []],
    ] as const) {
      expect(prepareMountedLocalSql(sql, '/workspace/proj', '/app/files')).toEqual({ sql, referencedPaths: checked });
    }
    const nested = prepareMountedLocalSql("SELECT EXTRACT(year FROM (SELECT d FROM 'dates.csv'))", '/workspace/proj', '/app/files');
    expect(nested.referencedPaths).toEqual(['/workspace/proj/dates.csv']);
    const fromFirst = prepareMountedLocalSql("SELECT trim(FROM (FROM 'secrets.csv' SELECT v))", '/workspace/proj', '/app/files');
    expect(fromFirst.referencedPaths).toEqual(['/workspace/proj/secrets.csv']);
    for (const tableNamed of ["INSERT INTO trim (FROM 'secrets.csv')", "INSERT INTO extract (SELECT * FROM 'secrets.csv')", "SELECT * FROM main.trim (FROM 'secrets.csv')"]) {
      expect(prepareMountedLocalSql(tableNamed, '/workspace/proj', '/app/files').referencedPaths).toEqual(['/workspace/proj/secrets.csv']);
    }
  });

  it('blocks the PRAGMA spelling of IMPORT DATABASE', () => {
    for (const sql of ["PRAGMA import_database('dump')", "PRAGMA \"Import_Database\"('dump')"]) {
      expect(() => prepareMountedLocalSql(sql, '/workspace/proj', '/app/files')).toThrow(/IMPORT DATABASE/);
    }
  });

  it('distinguishes directory capabilities from single-file capabilities for project mounts', async () => {
    const { resolveCapabilityPath } = await import('../../../src/main/ipc/projectCapabilities');
    const dirCap = mintRootCapability(process.cwd());
    const fileCap = mintFileCapability(path.join(process.cwd(), 'package.json'));
    const sshCap = mintRootCapability(path.join(homedir(), '.ssh'));

    expect((await resolveCapabilityPath(dirCap.rootId, '', 'read')).ok).toBe(true);
    expect((await resolveCapabilityPath(fileCap.rootId, '', 'read')).ok).toBe(false);
    expect(await resolveCapabilityPath(sshCap.rootId, '', 'read')).toEqual({ ok: false, error: 'blocked-path' });
  });
});
