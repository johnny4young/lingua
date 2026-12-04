import { describe, expect, it } from 'vitest';
import { envCandidates } from '../../src/main/sqlImport/envFile';
import { draftFromJdbcUrl } from '../../src/main/sqlImport/jdbcUrl';
import { buildSqlResponseCapsule } from '../../src/renderer/runtime/sqlResponseCapsule';
import { connectionTarget, isFileSqlEngine, parseConnectionDraft, parseConnectionUrl } from '../../src/shared/sqlConnections';
import { isRemoteSqlResponse, parseSqlResponse } from '../../src/shared/sqlWorkspace';

describe('DuckDB file connection parsing, imports, and response isolation', () => {
  it('parses duckdb: file URLs and drafts while rejecting relative paths or passwords', () => {
    expect(isFileSqlEngine('duckdb')).toBe(true);
    expect(isFileSqlEngine('sqlite')).toBe(true);
    expect(isFileSqlEngine('postgres')).toBe(false);

    const parsed = parseConnectionUrl('duckdb:/Users/dev/analytics.duckdb');
    expect(parsed).toEqual({
      draft: {
        name: 'analytics.duckdb',
        engine: 'duckdb',
        path: '/Users/dev/analytics.duckdb',
        readOnly: false,
        passwordMode: 'none',
      },
    });
    expect(parseConnectionUrl('duckdb:///Users/dev/analytics.duckdb')).toEqual(parsed);
    expect(parseConnectionUrl('duckdb:relative/analytics.duckdb')).toEqual({ error: 'relative-path' });

    if ('draft' in parsed) {
      expect(parseConnectionDraft(parsed.draft)).toEqual(parsed.draft);
      expect(parseConnectionDraft({ ...parsed.draft, passwordMode: 'keychain' })).toBeNull();
      expect(connectionTarget(parsed.draft)).toBe('/Users/dev/analytics.duckdb');
    }

    expect(draftFromJdbcUrl('jdbc:duckdb:/Users/dev/warehouse.duckdb')).toMatchObject({
      engine: 'duckdb',
      path: '/Users/dev/warehouse.duckdb',
      passwordMode: 'none',
    });

    const env = envCandidates('DUCKDB_URL=duckdb:/var/data/metrics.duckdb\n', '.env.production');
    expect(env.found).toHaveLength(1);
    expect(env.found[0]?.draft).toMatchObject({
      engine: 'duckdb',
      path: '/var/data/metrics.duckdb',
      env: 'prod',
      readOnly: true,
    });
  });

  it('keeps .duckdb connection responses out of persisted storage and redacts them in capsules', async () => {
    const connResponse = parseSqlResponse({
      version: 1,
      status: 'success',
      rows: [{ secret_revenue: 99999 }],
      columns: [{ name: 'secret_revenue', type: 'INTEGER' }],
      rowCount: 1,
      durationMs: 4,
      tooLarge: false,
      statementCount: 1,
      recordedAt: '2026-12-04T00:00:00.000Z',
      engine: 'duckdb',
      fromConnection: true,
    });
    expect(connResponse).not.toBeNull();
    expect(isRemoteSqlResponse(connResponse!)).toBe(true);

    const capsule = await buildSqlResponseCapsule({
      appVersion: '2.5.0',
      platform: 'desktop',
      query: {
        version: 1,
        id: '00000000-0000-4000-8000-000000000099',
        name: 'Warehouse check',
        query: 'SELECT secret_revenue FROM finance',
        connectionId: 'conn_duckdb_1',
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      },
      response: connResponse!,
    });
    expect(capsule.result.stdout).toBeUndefined();
    expect(JSON.stringify(capsule)).not.toContain('99999');
  });
});
