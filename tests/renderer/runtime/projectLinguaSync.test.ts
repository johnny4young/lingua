import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  importHttpFromProjectLingua,
  importSqlFromProjectLingua,
} from '@/runtime/projectLinguaSync';
import { useProjectStore } from '@/stores/projectStore';
import { useWorkspaceSqlStore } from '@/stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '@/stores/workspaceToolStore';
import { createBlankHttpRequest } from '../../../src/shared/httpWorkspaceSchema';
import { createBlankSqlQuery } from '../../../src/shared/sqlWorkspace';
import {
  detectProjectSqlSecretLiterals,
  projectSqlFingerprint,
  serializeProjectHttpRequest,
  serializeProjectSqlQuery,
} from '../../../src/shared/projectLinguaSync';

const notices = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../../src/renderer/utils/statusNotice', () => ({
  pushInfoNotice: notices.info,
  pushSuccessNotice: notices.success,
  pushErrorNotice: notices.error,
  pushWarningNotice: notices.warning,
}));

const initialProjectState = useProjectStore.getState();
const originalLingua = window.lingua;
const fs = {
  readdir: vi.fn(),
  read: vi.fn(),
};

function file(name: string) {
  return { name, isDirectory: false };
}

beforeEach(() => {
  Object.values(notices).forEach((mock) => mock.mockClear());
  fs.readdir.mockReset();
  fs.read.mockReset();
  Object.assign(window, { lingua: { ...(originalLingua ?? {}), fs } });
  useProjectStore.setState({
    currentProject: {
      id: '/proj',
      name: 'proj',
      rootId: 'root-proj',
      rootPath: '/proj',
      openedAt: Date.now(),
    },
  } as Partial<ReturnType<typeof useProjectStore.getState>>);
  useWorkspaceToolStore.setState({ requests: [], activeRequestId: null });
  useWorkspaceSqlStore.setState({ queries: [] });
});

afterEach(() => {
  useProjectStore.setState(initialProjectState, true);
  Object.assign(window, { lingua: originalLingua });
});

describe('.lingua/ project import', () => {
  it('does not duplicate a request whose secret query param was blanked on export', async () => {
    const live = {
      ...createBlankHttpRequest({ id: 'req-live', name: 'Signed download' }),
      url: 'https://cdn.example.com/file?X-Amz-Signature=live-sig&page=1',
    };
    useWorkspaceToolStore.setState({ requests: [live] });
    fs.readdir.mockResolvedValue([file('signed-download.json')]);
    fs.read.mockResolvedValue(serializeProjectHttpRequest(live));

    const result = await importHttpFromProjectLingua();

    expect(result).toEqual({ ok: true, count: 0 });
    expect(useWorkspaceToolStore.getState().requests).toHaveLength(1);
    expect(notices.info).toHaveBeenCalledWith('projectLingua.http.nothingToImport');
  });

  it('reports the SQL queries already imported when a later file cannot be read', async () => {
    fs.readdir.mockResolvedValue([file('a.sql'), file('b.sql'), file('c.sql')]);
    fs.read.mockImplementation(async (_root: string, rel: string) => {
      if (rel.endsWith('b.sql')) throw new Error('EACCES');
      return `-- lingua-sql-v1\n-- name: ${rel}\nSELECT 1;\n`;
    });

    const result = await importSqlFromProjectLingua();

    expect(result).toEqual({ ok: false, count: 2, reason: 'error' });
    expect(useWorkspaceSqlStore.getState().queries).toHaveLength(2);
    expect(notices.error).toHaveBeenCalledWith('projectLingua.sql.importPartial', {
      values: { count: 2, failed: 1 },
    });
    expect(notices.info).not.toHaveBeenCalled();
  });

  it('reports an unreadable .lingua/ folder as a failed sync instead of nothing to import', async () => {
    fs.readdir.mockRejectedValue(new Error("Error invoking remote method 'fs:readdir': Error: EACCES: permission denied"));

    expect(await importHttpFromProjectLingua()).toEqual({ ok: false, count: 0, reason: 'error' });
    expect(await importSqlFromProjectLingua()).toEqual({ ok: false, count: 0, reason: 'error' });
    expect(notices.error).toHaveBeenCalledWith('projectLingua.syncFailed');
    expect(notices.info).not.toHaveBeenCalled();
  });

  it('treats a missing .lingua/http/ folder as nothing to import', async () => {
    fs.readdir.mockRejectedValue(
      new Error("Error invoking remote method 'fs:readdir': Error: ENOENT: no such file or directory, scandir '.lingua/http'")
    );

    const result = await importHttpFromProjectLingua();

    expect(result).toEqual({ ok: true, count: 0 });
    expect(notices.info).toHaveBeenCalledWith('projectLingua.http.nothingToImport');
  });

  it('reports invalid HTTP and SQL files instead of dropping them silently', async () => {
    fs.readdir.mockResolvedValue([file('broken.json')]);
    fs.read.mockResolvedValue('{ "kind": "wrong-kind", "schemaVersion": 1 }');

    const httpResult = await importHttpFromProjectLingua();
    expect(httpResult).toEqual({ ok: false, count: 0, invalidCount: 1, reason: 'error' });
    expect(notices.error).toHaveBeenCalledWith('projectLingua.http.importWithInvalid', {
      values: { count: 0, failed: 1 },
    });

    notices.error.mockClear();
    fs.readdir.mockResolvedValue([file('empty.sql')]);
    fs.read.mockResolvedValue('-- lingua-sql-v1\n-- name: Empty\n');

    const sqlResult = await importSqlFromProjectLingua();
    expect(sqlResult).toEqual({ ok: false, count: 0, invalidCount: 1, reason: 'error' });
    expect(notices.error).toHaveBeenCalledWith('projectLingua.sql.importWithInvalid', {
      values: { count: 0, failed: 1 },
    });
  });

  it('warns when an HTTP request has invalid optional fields dropped on import', async () => {
    fs.readdir.mockResolvedValue([file('degraded.json')]);
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health',
        method: 'GET',
        url: 'https://api.example.com/health',
        assertions: [{ source: 'bogus', comparator: 'equals', expected: '200', enabled: true }],
      })
    );

    const result = await importHttpFromProjectLingua();
    expect(result).toEqual({ ok: true, count: 1, degradedCount: 1 });
    expect(useWorkspaceToolStore.getState().requests).toHaveLength(1);
    expect(notices.warning).toHaveBeenCalledWith('projectLingua.http.importDegraded', {
      values: { count: 1, degraded: 1 },
    });
  });

  it.each([
    ['unedited', '-- note\rSELECT 1', { updatedCount: 1 }, 'SELECT 2;'],
    ['locally edited', '-- note\rSELECT 10', { conflictCount: 1 }, '-- note\nSELECT 10'],
  ])('keeps the link of an %s query stored with lone CR breaks', async (_, stored, outcome, text) => {
    fs.readdir.mockResolvedValue([file('note.sql')]);
    fs.read.mockResolvedValue('-- lingua-sql-v1\n-- name: Note\nSELECT 1;\n');
    await importSqlFromProjectLingua();
    // As an older version left it: the text and the fingerprint of the file both with a lone CR.
    const linked = useWorkspaceSqlStore.getState().queries[0]!;
    const projectSourceHash = projectSqlFingerprint({ name: 'Note', query: '-- note\rSELECT 1' });
    localStorage.setItem(
      'lingua-workspace-sql-state',
      JSON.stringify({ state: { queries: [{ ...linked, query: stored, projectSourceHash }] }, version: 1 })
    );
    await useWorkspaceSqlStore.persist.rehydrate();

    fs.read.mockResolvedValue('-- lingua-sql-v1\n-- name: Note\nSELECT 2;\n');
    expect(await importSqlFromProjectLingua()).toEqual({ ok: true, count: 0, ...outcome });
    expect(useWorkspaceSqlStore.getState().queries[0]?.query).toBe(text);
  });

  it('links imported HTTP requests and SQL queries by path and updates them on re-import', async () => {
    fs.readdir.mockResolvedValue([file('health.json')]);
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health',
        method: 'GET',
        url: 'https://api.example.com/health',
      })
    );

    const first = await importHttpFromProjectLingua();
    expect(first).toEqual({ ok: true, count: 1 });
    expect(useWorkspaceToolStore.getState().requests[0]?.projectSourcePath).toBe(
      '.lingua/http/health.json'
    );

    // Identical re-import stays a no-op.
    notices.info.mockClear();
    const second = await importHttpFromProjectLingua();
    expect(second).toEqual({ ok: true, count: 0 });
    expect(notices.info).toHaveBeenCalledWith('projectLingua.http.nothingToImport');

    // Editing assertions on disk updates the existing request in place instead of duplicating or skipping.
    notices.success.mockClear();
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health',
        method: 'GET',
        url: 'https://api.example.com/health',
        assertions: [
          {
            id: 'a1',
            source: 'status',
            path: '',
            comparator: 'equals',
            expected: '200',
            enabled: true,
          },
        ],
      })
    );
    const third = await importHttpFromProjectLingua();
    expect(third).toEqual({ ok: true, count: 0, updatedCount: 1 });
    expect(useWorkspaceToolStore.getState().requests).toHaveLength(1);
    expect(useWorkspaceToolStore.getState().requests[0]?.assertions).toHaveLength(1);
    expect(notices.success).toHaveBeenCalledWith('projectLingua.http.updated', {
      values: { count: 1 },
    });

    // SQL update-on-reimport.
    fs.readdir.mockResolvedValue([file('orders.sql')]);
    fs.read.mockResolvedValue('-- lingua-sql-v1\n-- name: Orders\nSELECT 1;\n');
    expect(await importSqlFromProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(useWorkspaceSqlStore.getState().queries[0]?.projectSourcePath).toBe(
      '.lingua/sql/orders.sql'
    );

    notices.success.mockClear();
    fs.read.mockResolvedValue('-- lingua-sql-v1\n-- name: Orders\nSELECT 2;\n');
    expect(await importSqlFromProjectLingua()).toEqual({ ok: true, count: 0, updatedCount: 1 });
    expect(useWorkspaceSqlStore.getState().queries).toHaveLength(1);
    expect(useWorkspaceSqlStore.getState().queries[0]?.query).toBe('SELECT 2;');
    expect(notices.success).toHaveBeenCalledWith('projectLingua.sql.updated', {
      values: { count: 1 },
    });
  });

  it('scopes projectSourcePath per project, preserves local edits/secrets, and never overwrites with degraded files', async () => {
    fs.readdir.mockResolvedValue([file('health.json')]);
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health',
        method: 'GET',
        url: 'https://api-a.example.com/health',
        auth: { kind: 'bearer', token: '' },
        assertions: [
          { id: 'a1', source: 'status', path: '', comparator: 'equals', expected: '200', enabled: true },
        ],
        variables: [{ key: 'env', value: 'prod', secret: false }],
      })
    );

    // 1. Import into project A; a second import of the same id-less variables file is a no-op.
    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0 });

    // 2. Fill in a local bearer secret; upstream URL edit preserves the local secret!
    const reqA = useWorkspaceToolStore.getState().requests[0]!;
    useWorkspaceToolStore.getState().updateRequest(reqA.id, {
      auth: { kind: 'bearer', token: 'local-live-secret' },
    });
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health',
        method: 'GET',
        url: 'https://api-a.example.com/v2/health',
        auth: { kind: 'bearer', token: '' },
        assertions: [
          { id: 'a1', source: 'status', path: '', comparator: 'equals', expected: '200', enabled: true },
        ],
        variables: [{ key: 'env', value: 'prod', secret: false }],
      })
    );
    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0, updatedCount: 1 });
    expect(useWorkspaceToolStore.getState().requests[0]?.url).toBe('https://api-a.example.com/v2/health');
    expect(useWorkspaceToolStore.getState().requests[0]?.auth).toEqual({
      kind: 'bearer',
      token: 'local-live-secret',
    });

    // 3. Degraded disk file must NOT wipe valid local assertions on a linked request.
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health',
        method: 'GET',
        url: 'https://api-a.example.com/v2/health',
        assertions: [{ source: 'bogus', comparator: 'equals', expected: '200', enabled: true }],
      })
    );
    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0, degradedCount: 1 });
    expect(useWorkspaceToolStore.getState().requests[0]?.assertions).toHaveLength(1);

    // 4. Local non-secret edit when disk is unchanged stays intact; 3-way conflict surfaces warning.
    useWorkspaceToolStore.getState().updateRequest(reqA.id, { name: 'My Local Name' });
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health',
        method: 'GET',
        url: 'https://api-a.example.com/v2/health',
        auth: { kind: 'bearer', token: '' },
        assertions: [
          { id: 'a1', source: 'status', path: '', comparator: 'equals', expected: '200', enabled: true },
        ],
        variables: [{ key: 'env', value: 'prod', secret: false }],
      })
    );
    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0 });
    expect(useWorkspaceToolStore.getState().requests[0]?.name).toBe('My Local Name');

    // Disk ALSO changed -> conflict instead of silently discarding local edits.
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Upstream Rename',
        method: 'GET',
        url: 'https://api-a.example.com/v3/health',
        auth: { kind: 'bearer', token: '' },
      })
    );
    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(useWorkspaceToolStore.getState().requests[0]?.name).toBe('My Local Name');

    // 5. Switching to project B imports a new request instead of clobbering project A's request.
    useProjectStore.setState({
      currentProject: {
        id: '/proj-b',
        name: 'proj-b',
        rootId: 'root-proj-b',
        rootPath: '/proj-b',
        openedAt: Date.now(),
      },
    } as Partial<ReturnType<typeof useProjectStore.getState>>);
    fs.read.mockResolvedValue(
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health B',
        method: 'GET',
        url: 'https://api-b.example.com/health',
      })
    );
    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(useWorkspaceToolStore.getState().requests).toHaveLength(2);
  });
});

describe('.lingua/ SQL links recorded before a value was masked', () => {
  const BEFORE = "SELECT * FROM t WHERE jwt NOT IN ('abc')";
  const AFTER = `${BEFORE} AND id > 1`;
  // Fingerprint the previous release recorded for BEFORE, which it left unmasked.
  const RECORDED = '86c6fd125a407b85';

  function link(query: string, projectSourceHash = RECORDED) {
    useWorkspaceSqlStore.getState().createQuery({
      ...createBlankSqlQuery({ id: 'q-report', name: 'Report' }),
      query,
      projectSourcePath: '.lingua/sql/report.sql',
      projectSourceRoot: '/proj',
      projectSourceHash,
    });
  }
  function onDisk(sql: string) {
    fs.readdir.mockResolvedValue([file('report.sql')]);
    fs.read.mockResolvedValue(`-- lingua-sql-v1\n-- name: Report\n${sql}\n`);
  }
  const local = () => useWorkspaceSqlStore.getState().queries.map((q) => q.query);

  it('updates an unedited query when its file changes', async () => {
    link(BEFORE);
    onDisk(AFTER);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([AFTER]);
  });

  it('keeps local edits, without a conflict, while the file is unchanged', async () => {
    const edited = `${BEFORE} LIMIT 5`;
    link(edited);
    onDisk(BEFORE);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([edited]);
    expect(notices.warning).not.toHaveBeenCalled();
  });

  it.each([`${BEFORE} LIMIT 5`, BEFORE.replace('abc', 'xyz')])('reports a conflict and keeps the edited query %j', async (edited) => {
    link(edited);
    onDisk(AFTER);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([edited]);
    expect(notices.warning).toHaveBeenCalled();
  });

  it.each([
    [BEFORE, '86c6fd125a407b85'],
    ["SELECT * FROM t WHERE password = 'a' AND jwt NOT IN ('abc')", '334cf9ab1c019594'],
  ])('never replaces a change to a masked value of %j, even after an import of the unchanged file', async (query, recorded) => {
    const edited = query.replace('abc', 'xyz');
    link(edited, recorded);
    onDisk(query);
    await importSqlFromProjectLingua();
    onDisk(`${query} AND id > 1`);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([edited]);
  });

  it('follows the query through the line-break rewrite', async () => {
    link("SELECT 1 -- a\rFROM t WHERE jwt NOT IN ('abc')", '70a71aa56c701cba');
    onDisk(AFTER);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([AFTER]);
  });

  it('avoids that conflict after one import while the file is unchanged', async () => {
    const partial = "SELECT * FROM t WHERE password = 'a' AND jwt NOT IN ('abc')";
    link(partial, '334cf9ab1c019594');
    onDisk(partial);
    await importSqlFromProjectLingua();
    onDisk(`${partial} AND id > 1`);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([`${partial} AND id > 1`]);
  });

  it('updates an unedited query recorded when code after a credential name was masked too', async () => {
    const join = 'SELECT * FROM s JOIN t ON s.token = t.token';
    link(join, '5e3155c6b95b7cd2');
    onDisk(`${join} LIMIT 1`);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([`${join} LIMIT 1`]);
    expect(notices.warning).not.toHaveBeenCalled();
  });

  it.each([
    ['SELECT * FROM s JOIN t ON s.token = t.token', 'SELECT * FROM s JOIN t ON s.token = •••'],
    ["SELECT * FROM s WHERE token = t.token AND jwt = '•••'", "SELECT * FROM s WHERE token = ••• AND jwt = '•••'"],
    ['SELECT * FROM s WHERE s.token = t.token AND s.secret = t.secret', 'SELECT * FROM s WHERE s.token = ••• AND s.secret = •••'],
    ...["'abc'", '$$abc$$', '"abc"', "E'abc'"].map((literal) => [
      `SELECT * FROM s WHERE s.token = t.token AND s.secret = t.secret AND jwt = ${literal} LIMIT 5`,
      "SELECT * FROM s WHERE s.token = ••• AND s.secret = ••• AND jwt = '•••' LIMIT 5",
    ]),
  ])('restores code an older mask took out of an unedited query from %j', async (fixed, broken) => {
    link(broken, projectSqlFingerprint({ name: 'Report', query: broken }));
    onDisk(fixed);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([fixed]);
    expect(notices.warning).not.toHaveBeenCalled();
  });

  it.each([
    ['SELECT * FROM s JOIN t ON s.token = u.token', '5e3155c6b95b7cd2'],
    ['SELECT * FROM s JOIN t ON s.token = ••• LIMIT 5', '5e3155c6b95b7cd2'],
  ])('keeps the local edit %j while the file still matches the older mask', async (edited, recorded) => {
    link(edited, recorded);
    onDisk('SELECT * FROM s JOIN t ON s.token = t.token');
    await importSqlFromProjectLingua();
    expect(local()).toEqual([edited]);
    expect(notices.warning).not.toHaveBeenCalled();
  });

  it.each([
    ['s.token = u.token AND s.secret = •••', 's.token = t.token AND s.secret = t.secret'],
    ['s.secret = ••• AND s.token = u.token', 's.secret = t.secret AND s.token = t.token'],
    ['s.secret = ••• AND s.token = u.token AND s.password = •••', 's.secret = t.secret AND s.token = t.token AND s.password = t.password'],
    ["s.token = u.token AND jwt = '•••'", "s.token = t.token AND jwt = 'abc'"],
    ["jwt = '•••' AND s.token = u.token AND s.secret = •••", 'jwt = $$abc$$ AND s.token = t.token AND s.secret = t.secret'],
  ])('keeps an edited column next to a masked value in %j while the file is unchanged', async (edited, unchanged) => {
    const recorded = projectSqlFingerprint({ name: 'Report', query: unchanged.replace(/t\.\w+/g, '•••') });
    link(edited, recorded);
    onDisk(unchanged);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([edited]);
  });

  it('records the current fingerprint when the query and the file read the same', async () => {
    const join = 'SELECT * FROM s JOIN t ON s.token = t.token';
    link(join, '5e3155c6b95b7cd2');
    onDisk(join);
    await importSqlFromProjectLingua();
    expect(useWorkspaceSqlStore.getState().queries[0]?.projectSourceHash).toBe(projectSqlFingerprint({ name: 'Report', query: join }));
  });

  // The old masking of the password cannot be rebuilt from the text as written.
  it('reports a conflict when part of the query was already masked, until it is deleted and imported again', async () => {
    const partial = "SELECT * FROM t WHERE password = 'a' AND jwt NOT IN ('abc')";
    link(partial, '334cf9ab1c019594');
    onDisk(`${partial} AND id > 1`);
    await importSqlFromProjectLingua();
    expect(local()).toEqual([partial]);
    expect(notices.warning).toHaveBeenCalled();

    useWorkspaceSqlStore.getState().deleteQuery('q-report');
    await importSqlFromProjectLingua();
    expect(local()).toEqual([`${partial} AND id > 1`]);
  });
});

describe('.lingua/ SQL links on a connection across reloads', () => {
  const STORAGE = 'lingua-workspace-sql-state';
  const BEFORE = "SELECT * FROM t WHERE jwt NOT IN ('abc')";
  const AFTER = `${BEFORE} AND id > 1`;

  // Memory goes, what was saved is read back.
  async function reload() {
    const saved = localStorage.getItem(STORAGE)!;
    useWorkspaceSqlStore.setState({ queries: [] });
    localStorage.setItem(STORAGE, saved);
    await useWorkspaceSqlStore.persist.rehydrate();
  }
  /** Opens what the previous release saved, with its fingerprint of BEFORE, writes once and reloads. */
  async function upgrade(query: string, projectSourceHash = '86c6fd125a407b85') {
    const linked = {
      ...createBlankSqlQuery({ id: 'q-report', name: 'Report' }),
      query,
      connectionId: 'c1',
      projectSourcePath: '.lingua/sql/report.sql',
      projectSourceRoot: '/proj',
      projectSourceHash,
    };
    localStorage.setItem(STORAGE, JSON.stringify({ state: { queries: [linked] }, version: 1 }));
    await useWorkspaceSqlStore.persist.rehydrate();
    useWorkspaceSqlStore.getState().setActiveQuery('q-report');
    expect(localStorage.getItem(STORAGE)).not.toContain('abc');
    await reload();
  }
  async function importFile(sql: string) {
    fs.readdir.mockResolvedValue([file('report.sql')]);
    fs.read.mockResolvedValue(`-- lingua-sql-v1\n-- name: Report\n${sql}\n`);
    await importSqlFromProjectLingua();
  }
  const local = () => useWorkspaceSqlStore.getState().queries[0]?.query;

  it('takes a later file change into an unedited query', async () => {
    await upgrade(BEFORE);
    await importFile(BEFORE);
    await importFile(AFTER);
    expect(local()).toBe(AFTER);
    expect(notices.warning).not.toHaveBeenCalled();
  });

  it('keeps a column edited before the upgrade while the file is unchanged', async () => {
    const edited = 'SELECT * FROM s JOIN t ON s.token = u.token';
    await upgrade(edited, '5e3155c6b95b7cd2');
    await importFile('SELECT * FROM s JOIN t ON s.token = t.token');
    expect(local()).toBe(edited);
    expect(notices.warning).not.toHaveBeenCalled();
  });

  it('keeps an edited query and reports the conflict', async () => {
    await upgrade(`${BEFORE} LIMIT 5`);
    await importFile(AFTER);
    expect(local()).toBe("SELECT * FROM t WHERE jwt NOT IN ('•••') LIMIT 5");
    expect(notices.warning).toHaveBeenCalled();
  });
});

describe('.lingua/sql export/import round-trip with non-secret SQL code', () => {
  it('preserves valid SQL queries intact and masks literal secrets inside calls', async () => {
    const joinSql = [
      'SELECT * FROM sessions s JOIN tokens t ON s.token = t.token WHERE s.token = $1;',
      'SELECT * FROM "s" JOIN "t" ON "s"."token" = "t"."token";',
    ].join('\n');
    const updateSql = 'UPDATE users SET password = NULL, api_key = gen_random_uuid() WHERE id = 1;';
    const mixedSql = "UPDATE users SET api_key = md5('super-secret'), name = 'alice' WHERE token = excluded.token;";

    expect(detectProjectSqlSecretLiterals(joinSql)).toEqual([]);
    expect(detectProjectSqlSecretLiterals(updateSql)).toEqual([]);
    expect(detectProjectSqlSecretLiterals(mixedSql)).toHaveLength(1);

    const exportedJoin = serializeProjectSqlQuery({ name: 'Valid Join', query: joinSql });
    const exportedUpdate = serializeProjectSqlQuery({ name: 'Reset Credentials', query: updateSql });
    const exportedMixed = serializeProjectSqlQuery({ name: 'Rotate Key', query: mixedSql });
    expect(exportedMixed).not.toContain('super-secret');
    expect(exportedMixed).toContain("md5('•••')");
    expect(exportedMixed).toContain("name = 'alice'");

    fs.readdir.mockResolvedValue([file('valid-join.sql'), file('reset-credentials.sql'), file('rotate-key.sql')]);
    fs.read.mockImplementation(async (_root: string, rel: string) => {
      if (rel.endsWith('valid-join.sql')) return exportedJoin;
      if (rel.endsWith('reset-credentials.sql')) return exportedUpdate;
      return exportedMixed;
    });

    const imported = await importSqlFromProjectLingua();
    expect(imported).toEqual({ ok: true, count: 3 });
    const byName = new Map(useWorkspaceSqlStore.getState().queries.map((q) => [q.name, q.query]));
    expect(byName.get('Valid Join')).toBe(joinSql);
    expect(byName.get('Reset Credentials')).toBe(updateSql);
    expect(byName.get('Rotate Key')).toBe(
      "UPDATE users SET api_key = md5('•••'), name = 'alice' WHERE token = excluded.token;"
    );
  });
});
