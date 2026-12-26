import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  exportHttpToProjectLingua,
  exportSqlToProjectLingua,
  importHttpFromProjectLingua,
  importSqlFromProjectLingua,
} from '@/runtime/projectLinguaSync';
import { useProjectStore } from '@/stores/projectStore';
import { useWorkspaceSqlStore } from '@/stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '@/stores/workspaceToolStore';
import { createBlankHttpRequest } from '../../../src/shared/httpWorkspaceSchema';
import { parseHttpRequest } from '../../../src/shared/httpWorkspacePersistence';
import { createBlankSqlQuery, parseSqlQuery } from '../../../src/shared/sqlWorkspace';
import {
  detectProjectSqlSecretLiterals,
  parseProjectHttpRequestWithDiagnostics,
  parseProjectSqlQuery,
  projectHttpFingerprint,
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
  readBytes: vi.fn(),
  writeDocument: vi.fn(),
  mkdir: vi.fn(),
};

function file(name: string) {
  return { name, isDirectory: false };
}

beforeEach(() => {
  Object.values(notices).forEach((mock) => mock.mockClear());
  fs.readdir.mockReset();
  fs.read.mockReset();
  fs.readBytes.mockReset();
  fs.writeDocument.mockReset();
  fs.mkdir.mockReset();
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
    createMemoryFs({
      '.lingua/sql/report.sql':
        '-- lingua-sql-v1\n-- name: Report\nSELECT * FROM s JOIN t ON s.token = t.token\n',
    });
    await importSqlFromProjectLingua();
    expect(local()).toEqual([edited]);
    expect(notices.warning).not.toHaveBeenCalled();
    // That mask hides an edit to the file as well, so the import must not vouch for it.
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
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

interface MemoryFsOptions {
  missingDirs?: ReadonlyArray<string>;
  /** Files saved as Latin-1 until something writes them again. */
  latin1?: ReadonlyArray<string>;
}

function createMemoryFs(initialFiles: Record<string, string> = {}, options: MemoryFsOptions = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const missingDirs = new Set(options.missingDirs ?? []);

  const findExactOrThrow = (rel: string): string => {
    const content = files.get(rel);
    if (content === undefined) {
      throw new Error(`Error invoking remote method 'fs:read': Error: ENOENT: no such file or directory, open '${rel}'`);
    }
    return content;
  };

  fs.mkdir.mockImplementation(async (_root: string, dir: string) => {
    missingDirs.delete(dir);
    return true;
  });

  fs.readdir.mockImplementation(async (_root: string, dir: string) => {
    if (missingDirs.has(dir)) {
      throw new Error(`Error invoking remote method 'fs:readdir': Error: ENOENT: no such file or directory, scandir '${dir}'`);
    }
    const prefix = `${dir}/`;
    const entries: Array<{ name: string; isDirectory: boolean }> = [];
    for (const rel of files.keys()) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      if (rest.includes('/')) continue;
      entries.push(file(rest));
    }
    return entries;
  });

  const latin1 = new Set(options.latin1);
  const bytesOf = (rel: string) =>
    new Uint8Array(Buffer.from(findExactOrThrow(rel), latin1.has(rel) ? 'latin1' : 'utf8'));
  fs.readBytes.mockImplementation(async (_root: string, rel: string) => bytesOf(rel));
  fs.read.mockImplementation(async (_root: string, rel: string) =>
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytesOf(rel))
  );

  const sha256 = (content: string | Uint8Array) =>
    createHash('sha256').update(content).digest('hex');
  fs.writeDocument.mockImplementation(
    async (_root: string, rel: string, content: string, expectedHash: string | null) => {
      const actualHash = files.has(rel) ? sha256(bytesOf(rel)) : null;
      if (actualHash !== expectedHash) return { status: 'conflict', actualHash };
      latin1.delete(rel);
      files.set(rel, content);
      return { status: 'saved', hash: sha256(content) };
    }
  );

  return files;
}

/** Rejects only the nth write. */
function failWrite(nth: number) {
  const write = fs.writeDocument.getMockImplementation()!;
  let calls = 0;
  fs.writeDocument.mockImplementation(async (...args: unknown[]) => {
    calls += 1;
    if (calls === nth) throw new Error('ENOSPC');
    return write(...args);
  });
}

function makeHttpRequest(
  id: string,
  name: string,
  url: string,
  extra: Partial<ReturnType<typeof createBlankHttpRequest>> = {}
) {
  return {
    ...createBlankHttpRequest({ id, name }),
    url,
    ...extra,
  };
}

function makeSqlQuery(
  id: string,
  name: string,
  query: string,
  extra: Partial<ReturnType<typeof createBlankSqlQuery>> = {}
) {
  return {
    ...createBlankSqlQuery({ id, name }),
    query,
    ...extra,
  };
}

function switchProject(rootPath: string) {
  useProjectStore.setState({
    currentProject: {
      id: rootPath,
      name: rootPath.slice(1) || 'proj',
      rootId: `root-${rootPath}`,
      rootPath,
      openedAt: Date.now(),
    },
  } as Partial<ReturnType<typeof useProjectStore.getState>>);
}

describe('.lingua/ project export guards', () => {
  it('allocates -2 for an unlinked HTTP or SQL item when a linked item with the same name appears later', async () => {
    const files = createMemoryFs();
    const unlinkedHttp = makeHttpRequest('http-new', 'Users', 'https://api.example.com/new');
    const linkedHttp = makeHttpRequest('http-linked', 'Users', 'https://api.example.com/existing', {
      projectSourcePath: '.lingua/http/users.json',
      projectSourceRoot: '/proj',
    });
    const linkedHttpDisk = serializeProjectHttpRequest(linkedHttp);
    files.set('.lingua/http/users.json', linkedHttpDisk);
    linkedHttp.projectSourceHash = projectHttpFingerprint(linkedHttp);
    useWorkspaceToolStore.setState({ requests: [unlinkedHttp, linkedHttp] });

    const httpResult = await exportHttpToProjectLingua();

    expect(httpResult).toEqual({ ok: true, count: 2 });
    expect([...files.keys()].sort()).toEqual(['.lingua/http/users-2.json', '.lingua/http/users.json']);
    expect(useWorkspaceToolStore.getState().requests.map((r) => r.projectSourcePath)).toEqual([
      '.lingua/http/users-2.json',
      '.lingua/http/users.json',
    ]);
    expect(notices.warning).not.toHaveBeenCalled();

    const sqlFiles = createMemoryFs();
    const unlinkedSql = makeSqlQuery('sql-new', 'Report', 'SELECT 2;');
    const linkedSql = makeSqlQuery('sql-linked', 'Report', 'SELECT 1;', {
      projectSourcePath: '.lingua/sql/report.sql',
      projectSourceRoot: '/proj',
    });
    sqlFiles.set('.lingua/sql/report.sql', serializeProjectSqlQuery(linkedSql));
    linkedSql.projectSourceHash = projectSqlFingerprint(linkedSql);
    useWorkspaceSqlStore.setState({ queries: [unlinkedSql, linkedSql] });

    const sqlResult = await exportSqlToProjectLingua();

    expect(sqlResult).toEqual({ ok: true, count: 2 });
    expect([...sqlFiles.keys()].sort()).toEqual(['.lingua/sql/report-2.sql', '.lingua/sql/report.sql']);
    expect(useWorkspaceSqlStore.getState().queries.map((q) => q.projectSourcePath)).toEqual([
      '.lingua/sql/report-2.sql',
      '.lingua/sql/report.sql',
    ]);
    expect(notices.warning).not.toHaveBeenCalled();
  });

  it('reserves existing unimported files on disk instead of overwriting them', async () => {
    const existingHttp = serializeProjectHttpRequest(
      makeHttpRequest('disk-http', 'Users', 'https://api.example.com/from-git')
    );
    const existingSql = serializeProjectSqlQuery(makeSqlQuery('disk-sql', 'Report', 'SELECT 99;'));
    const files = createMemoryFs({
      '.lingua/http/users.json': existingHttp,
      '.lingua/sql/report.sql': existingSql,
    });
    useWorkspaceToolStore.setState({
      requests: [makeHttpRequest('local-http', 'Users', 'https://api.example.com/local')],
    });
    useWorkspaceSqlStore.setState({
      queries: [makeSqlQuery('local-sql', 'Report', 'SELECT 1;')],
    });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(files.get('.lingua/http/users.json')).toBe(existingHttp);
    expect(files.has('.lingua/http/users-2.json')).toBe(true);

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(files.get('.lingua/sql/report.sql')).toBe(existingSql);
    expect(files.has('.lingua/sql/report-2.sql')).toBe(true);
  });

  it('prevents case-only filename collisions and keeps exact on-disk casing for linked files', async () => {
    const diskHttp = makeHttpRequest('disk-h', 'Users', 'https://api.example.com/v1');
    const diskSql = makeSqlQuery('disk-s', 'Report', 'SELECT 1;');
    const files = createMemoryFs({
      '.lingua/http/Users.json': serializeProjectHttpRequest(diskHttp),
      '.lingua/sql/Report.sql': serializeProjectSqlQuery(diskSql),
    });

    const linkedHttp = makeHttpRequest('h1', 'Users', 'https://api.example.com/v2', {
      projectSourcePath: '.lingua/http/users.json',
      projectSourceRoot: '/proj',
      projectSourceHash: projectHttpFingerprint(diskHttp),
    });
    const newHttp = makeHttpRequest('h2', 'users', 'https://api.example.com/other');
    useWorkspaceToolStore.setState({ requests: [linkedHttp, newHttp] });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 2 });
    expect([...files.keys()].filter((k) => k.startsWith('.lingua/http/')).sort()).toEqual([
      '.lingua/http/Users.json',
      '.lingua/http/users-2.json',
    ]);
    expect(useWorkspaceToolStore.getState().requests[0]?.projectSourcePath).toBe('.lingua/http/Users.json');
    expect(files.get('.lingua/http/Users.json')).toContain('https://api.example.com/v2');

    const linkedSql = makeSqlQuery('s1', 'Report', 'SELECT 2;', {
      projectSourcePath: '.lingua/sql/report.sql',
      projectSourceRoot: '/proj',
      projectSourceHash: projectSqlFingerprint(diskSql),
    });
    const newSql = makeSqlQuery('s2', 'report', 'SELECT 3;');
    useWorkspaceSqlStore.setState({ queries: [linkedSql, newSql] });

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 2 });
    expect([...files.keys()].filter((k) => k.startsWith('.lingua/sql/')).sort()).toEqual([
      '.lingua/sql/Report.sql',
      '.lingua/sql/report-2.sql',
    ]);
    expect(useWorkspaceSqlStore.getState().queries[0]?.projectSourcePath).toBe('.lingua/sql/Report.sql');
    expect(files.get('.lingua/sql/Report.sql')).toContain('SELECT 2;');
  });

  it('skips linked HTTP and SQL files modified on disk, surfaces a sticky overwrite CTA, and scopes overwrite consent to project and snapshot', async () => {
    const baseHttp = makeHttpRequest('h1', 'Users', 'https://api.example.com/v1');
    const diskEditedHttp = serializeProjectHttpRequest(
      makeHttpRequest('h1', 'Users', 'https://api.example.com/upstream')
    );
    const localHttp = makeHttpRequest('h1', 'Users', 'https://api.example.com/local', {
      projectSourcePath: '.lingua/http/users.json',
      projectSourceRoot: '/proj',
      projectSourceHash: projectHttpFingerprint(baseHttp),
    });
    const files = createMemoryFs({ '.lingua/http/users.json': diskEditedHttp });
    useWorkspaceToolStore.setState({ requests: [localHttp] });

    const firstHttp = await exportHttpToProjectLingua();

    expect(firstHttp).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get('.lingua/http/users.json')).toBe(diskEditedHttp);
    expect(notices.warning).toHaveBeenCalledWith(
      'projectLingua.http.exportConflict',
      expect.objectContaining({
        sticky: true,
        values: { count: 0, conflicts: 1 },
        actions: [expect.objectContaining({ labelKey: 'projectLingua.exportOverwrite' })],
      })
    );

    const httpOverwriteAction = notices.warning.mock.calls[0]?.[1]?.actions?.[0]?.onClick as () => void;

    // Switching projects aborts the stale CTA without writing.
    switchProject('/proj-other');
    httpOverwriteAction();
    await vi.waitFor(() => {
      expect(notices.info).toHaveBeenCalledWith('projectLingua.exportProjectChanged');
    });
    expect(files.get('.lingua/http/users.json')).toBe(diskEditedHttp);

    // Returning to the original project after disk changed AGAIN refuses to overwrite the newer disk content.
    switchProject('/proj');
    const newerDiskHttp = serializeProjectHttpRequest(
      makeHttpRequest('h1', 'Users', 'https://api.example.com/upstream-v2')
    );
    files.set('.lingua/http/users.json', newerDiskHttp);
    notices.warning.mockClear();
    httpOverwriteAction();
    await vi.waitFor(() => {
      expect(notices.warning).toHaveBeenCalledWith(
        'projectLingua.http.exportConflict',
        expect.objectContaining({ sticky: true })
      );
    });
    expect(files.get('.lingua/http/users.json')).toBe(newerDiskHttp);

    // Clicking the fresh CTA while disk still matches the reviewed snapshot overwrites and updates projectSourceHash.
    const freshHttpOverwrite = notices.warning.mock.calls[0]?.[1]?.actions?.[0]?.onClick as () => void;
    notices.success.mockClear();
    freshHttpOverwrite();
    await vi.waitFor(() => {
      expect(notices.success).toHaveBeenCalledWith('projectLingua.http.exported', {
        values: { count: 1 },
      });
    });
    expect(files.get('.lingua/http/users.json')).toContain('https://api.example.com/local');
    expect(useWorkspaceToolStore.getState().requests[0]?.projectSourceHash).toBe(
      projectHttpFingerprint(localHttp)
    );

    // Same conflict + scoped CTA lifecycle for SQL.
    const baseSql = makeSqlQuery('s1', 'Report', 'SELECT 1;');
    const diskEditedSql = serializeProjectSqlQuery(makeSqlQuery('s1', 'Report', 'SELECT 2;'));
    const localSql = makeSqlQuery('s1', 'Report', 'SELECT 3;', {
      projectSourcePath: '.lingua/sql/report.sql',
      projectSourceRoot: '/proj',
      projectSourceHash: projectSqlFingerprint(baseSql),
    });
    files.set('.lingua/sql/report.sql', diskEditedSql);
    useWorkspaceSqlStore.setState({ queries: [localSql] });
    notices.warning.mockClear();
    notices.info.mockClear();
    notices.success.mockClear();

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get('.lingua/sql/report.sql')).toBe(diskEditedSql);
    expect(notices.warning).toHaveBeenCalledWith(
      'projectLingua.sql.exportConflict',
      expect.objectContaining({
        sticky: true,
        values: { count: 0, conflicts: 1 },
        actions: [expect.objectContaining({ labelKey: 'projectLingua.exportOverwrite' })],
      })
    );

    const sqlOverwriteAction = notices.warning.mock.calls[0]?.[1]?.actions?.[0]?.onClick as () => void;
    switchProject('/proj-other');
    sqlOverwriteAction();
    await vi.waitFor(() => {
      expect(notices.info).toHaveBeenCalledWith('projectLingua.exportProjectChanged');
    });
    expect(files.get('.lingua/sql/report.sql')).toBe(diskEditedSql);

    switchProject('/proj');
    const newerDiskSql = serializeProjectSqlQuery(makeSqlQuery('s1', 'Report', 'SELECT 4;'));
    files.set('.lingua/sql/report.sql', newerDiskSql);
    notices.warning.mockClear();
    sqlOverwriteAction();
    await vi.waitFor(() => {
      expect(notices.warning).toHaveBeenCalledWith(
        'projectLingua.sql.exportConflict',
        expect.objectContaining({ sticky: true })
      );
    });
    expect(files.get('.lingua/sql/report.sql')).toBe(newerDiskSql);

    const freshSqlOverwrite = notices.warning.mock.calls[0]?.[1]?.actions?.[0]?.onClick as () => void;
    freshSqlOverwrite();
    await vi.waitFor(() => {
      expect(notices.success).toHaveBeenCalledWith('projectLingua.sql.exported', {
        values: { count: 1 },
      });
    });
    expect(files.get('.lingua/sql/report.sql')).toContain('SELECT 3;');
    expect(useWorkspaceSqlStore.getState().queries[0]?.projectSourceHash).toBe(
      projectSqlFingerprint(localSql)
    );
  });

  it('recreates deleted linked files and handles first export when .lingua folders do not exist yet', async () => {
    const files = createMemoryFs({}, { missingDirs: ['.lingua/http', '.lingua/sql'] });
    const httpReq = makeHttpRequest('h1', 'Health', 'https://api.example.com/health', {
      projectSourcePath: '.lingua/http/health.json',
      projectSourceRoot: '/proj',
      projectSourceHash: 'old-hash',
    });
    const sqlQuery = makeSqlQuery('s1', 'Health', 'SELECT 1;', {
      projectSourcePath: '.lingua/sql/health.sql',
      projectSourceRoot: '/proj',
      projectSourceHash: 'old-hash',
    });
    useWorkspaceToolStore.setState({ requests: [httpReq] });
    useWorkspaceSqlStore.setState({ queries: [sqlQuery] });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(files.has('.lingua/http/health.json')).toBe(true);

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(files.has('.lingua/sql/health.sql')).toBe(true);

    // File present during readdir but deleted (ENOENT) before read also recreates without conflict.
    const originalRead = fs.readBytes.getMockImplementation()!;
    fs.readBytes.mockImplementationOnce(async (_root: string, rel: string) => {
      files.delete(rel);
      throw new Error("Error invoking remote method 'fs:read-bytes': Error: ENOENT: no such file");
    });
    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    fs.readBytes.mockImplementationOnce(async (_root: string, rel: string) => {
      files.delete(rel);
      throw new Error("Error invoking remote method 'fs:read-bytes': Error: ENOENT: no such file");
    });
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
    fs.readBytes.mockImplementation(originalRead);
  });

  it('relinks moved/re-cloned HTTP and SQL projects without duplicating base, non-slug, or suffixed files, and skips degraded HTTP files', async () => {
    const baseHttp = makeHttpRequest('h-base', 'Health', 'https://api.example.com/health', {
      projectSourcePath: '.lingua/http/health.json',
      projectSourceRoot: '/old-proj',
    });
    const customSlugHttp = makeHttpRequest('h-custom', 'Get users', 'https://api.example.com/users', {
      projectSourcePath: '.lingua/http/users-list.json',
      projectSourceRoot: '/old-proj',
    });
    const dupHttp1 = makeHttpRequest('h-dup-1', 'Orders', 'https://api.example.com/orders/v1', {
      projectSourcePath: '.lingua/http/orders.json',
      projectSourceRoot: '/old-proj',
    });
    const dupHttp2 = makeHttpRequest('h-dup-2', 'Orders', 'https://api.example.com/orders/v2', {
      projectSourcePath: '.lingua/http/orders-2.json',
      projectSourceRoot: '/old-proj',
    });
    const degradedTargetHttp = makeHttpRequest('h-deg', 'Metrics', 'https://api.example.com/metrics');
    const degradedDiskHttp = JSON.stringify({
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Metrics',
      method: 'GET',
      url: 'https://api.example.com/metrics',
      assertions: [{ source: 'bogus', comparator: 'equals', expected: '200', enabled: true }],
    });

    const baseSql = makeSqlQuery('s-base', 'Health', 'SELECT 1;', {
      projectSourcePath: '.lingua/sql/health.sql',
      projectSourceRoot: '/old-proj',
    });
    const customSlugSql = makeSqlQuery('s-custom', 'Monthly Orders', 'SELECT * FROM orders;', {
      projectSourcePath: '.lingua/sql/orders-report.sql',
      projectSourceRoot: '/old-proj',
    });
    const dupSql1 = makeSqlQuery('s-dup-1', 'Summary', 'SELECT 10;', {
      projectSourceRoot: '/old-proj',
    });
    const dupSql2 = makeSqlQuery('s-dup-2', 'Summary', 'SELECT 20;', {
      projectSourceRoot: '/old-proj',
    });

    const files = createMemoryFs({
      '.lingua/http/health.json': serializeProjectHttpRequest(baseHttp),
      '.lingua/http/users-list.json': serializeProjectHttpRequest(customSlugHttp),
      '.lingua/http/orders.json': serializeProjectHttpRequest(dupHttp1),
      '.lingua/http/orders-2.json': serializeProjectHttpRequest(dupHttp2),
      '.lingua/http/metrics.json': degradedDiskHttp,
      '.lingua/sql/health.sql': serializeProjectSqlQuery(baseSql),
      '.lingua/sql/orders-report.sql': serializeProjectSqlQuery(customSlugSql),
      '.lingua/sql/summary.sql': serializeProjectSqlQuery(dupSql1),
      '.lingua/sql/summary-2.sql': serializeProjectSqlQuery(dupSql2),
    });

    useWorkspaceToolStore.setState({
      requests: [baseHttp, customSlugHttp, dupHttp2, dupHttp1, degradedTargetHttp],
    });
    useWorkspaceSqlStore.setState({
      queries: [baseSql, customSlugSql, dupSql2, dupSql1],
    });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 5 });
    expect([...files.keys()].filter((k) => k.startsWith('.lingua/http/')).sort()).toEqual([
      '.lingua/http/health.json',
      '.lingua/http/metrics-2.json',
      '.lingua/http/metrics.json',
      '.lingua/http/orders-2.json',
      '.lingua/http/orders.json',
      '.lingua/http/users-list.json',
    ]);
    expect(files.get('.lingua/http/metrics.json')).toBe(degradedDiskHttp);
    expect(useWorkspaceToolStore.getState().requests.map((r) => [r.id, r.projectSourcePath])).toEqual([
      ['h-base', '.lingua/http/health.json'],
      ['h-custom', '.lingua/http/users-list.json'],
      ['h-dup-2', '.lingua/http/orders-2.json'],
      ['h-dup-1', '.lingua/http/orders.json'],
      ['h-deg', '.lingua/http/metrics-2.json'],
    ]);

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 4 });
    expect([...files.keys()].filter((k) => k.startsWith('.lingua/sql/')).sort()).toEqual([
      '.lingua/sql/health.sql',
      '.lingua/sql/orders-report.sql',
      '.lingua/sql/summary-2.sql',
      '.lingua/sql/summary.sql',
    ]);
    expect(useWorkspaceSqlStore.getState().queries.map((q) => [q.id, q.projectSourcePath])).toEqual([
      ['s-base', '.lingua/sql/health.sql'],
      ['s-custom', '.lingua/sql/orders-report.sql'],
      ['s-dup-2', '.lingua/sql/summary-2.sql'],
      ['s-dup-1', '.lingua/sql/summary.sql'],
    ]);
  });

  it('keeps the file of a moved project when only the local copy was edited', async () => {
    const synced = makeHttpRequest('h1', 'Users', 'https://api.example.com/v1');
    const files = createMemoryFs({
      '.lingua/http/users.json': serializeProjectHttpRequest(synced),
    });
    useWorkspaceToolStore.setState({
      requests: [
        makeHttpRequest('h1', 'Users', 'https://api.example.com/v2', {
          projectSourcePath: '.lingua/http/users.json',
          projectSourceRoot: '/old-proj',
          projectSourceHash: projectHttpFingerprint(synced),
        }),
      ],
    });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect([...files.keys()]).toEqual(['.lingua/http/users.json']);
    expect(files.get('.lingua/http/users.json')).toContain('https://api.example.com/v2');
  });

  it('reports a changed file of a moved project, and overwrites only the version reported', async () => {
    const link = { projectSourceRoot: '/old-proj', projectSourceHash: '0'.repeat(16) };
    const request = makeHttpRequest('h1', 'Users', 'https://api.example.com/local', {
      ...link,
      projectSourcePath: '.lingua/http/users.json',
    });
    const query = makeSqlQuery('s1', 'Report', "SELECT 'local'", {
      ...link,
      projectSourcePath: '.lingua/sql/report.sql',
    });
    const files = createMemoryFs({
      '.lingua/http/users.json': serializeProjectHttpRequest({
        ...request,
        url: 'https://api.example.com/disk',
      }),
      '.lingua/sql/report.sql': serializeProjectSqlQuery({ ...query, query: "SELECT 'disk'" }),
    });
    const onDisk = new Map(files);
    useWorkspaceToolStore.setState({ requests: [request] });
    useWorkspaceSqlStore.setState({ queries: [query] });

    for (const [path, run] of [
      ['.lingua/http/users.json', exportHttpToProjectLingua],
      ['.lingua/sql/report.sql', exportSqlToProjectLingua],
    ] as const) {
      const overwrite = () => notices.warning.mock.lastCall![1].actions[0].onClick();
      notices.warning.mockClear();
      notices.success.mockClear();
      expect(await run()).toEqual({ ok: true, count: 0, conflictCount: 1 });
      expect([...files.keys()]).toEqual([...onDisk.keys()]);
      expect(files.get(path)).toBe(onDisk.get(path));

      const newer = onDisk.get(path)!.replace('disk', 'newer');
      files.set(path, newer);
      overwrite();
      await vi.waitFor(() => expect(notices.warning).toHaveBeenCalledTimes(2));
      expect(files.get(path)).toBe(newer);

      overwrite();
      await vi.waitFor(() => expect(notices.success).toHaveBeenCalledTimes(1));
      expect(files.get(path)).toContain('local');
    }
    expect(files.size).toBe(2);
    expect(useWorkspaceToolStore.getState().requests[0]?.projectSourceRoot).toBe('/proj');
  });

  it('reports the previous SQL file of a moved project when it lost its name', async () => {
    const path = '.lingua/sql/get-users.sql';
    const files = createMemoryFs({ [path]: 'SELECT 2;\n' });
    useWorkspaceSqlStore.setState({
      queries: [
        makeSqlQuery('s1', 'Get users', 'SELECT 1;', {
          projectSourcePath: path,
          projectSourceRoot: '/old-proj',
        }),
      ],
    });

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect([...files]).toEqual([[path, 'SELECT 2;\n']]);
  });

  it.each([
    ['holds merge markers', '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> main\n', 1],
    ['was only read in part', { name: 'Users', assertions: [{ source: 'bogus' }] }, 1],
    [
      'was only read in part and is another item',
      { name: 'Accounts', assertions: [{ source: 'bogus' }] },
      0,
    ],
  ])('checks the previous file of a moved project when it %s', async (_, edit, conflictCount) => {
    const request = makeHttpRequest('h1', 'Users', 'https://api.example.com/v1', {
      projectSourcePath: '.lingua/http/users.json',
      projectSourceRoot: '/old-proj',
    });
    const content =
      typeof edit === 'string'
        ? edit
        : JSON.stringify({ ...JSON.parse(serializeProjectHttpRequest(request)), ...edit });
    const files = createMemoryFs({ '.lingua/http/users.json': content });
    useWorkspaceToolStore.setState({ requests: [request] });

    expect(await exportHttpToProjectLingua()).toEqual(
      conflictCount ? { ok: true, count: 0, conflictCount } : { ok: true, count: 1 }
    );
    expect(files.get('.lingua/http/users.json')).toBe(content);
    expect(files.has('.lingua/http/users-2.json')).toBe(conflictCount === 0);
  });

  it('gives an item from another project a new name when the file there is a different item', async () => {
    const other = serializeProjectHttpRequest(
      makeHttpRequest('x', 'Accounts', 'https://other.example.com')
    );
    const files = createMemoryFs({ '.lingua/http/users.json': other });
    useWorkspaceToolStore.setState({
      requests: [
        makeHttpRequest('h1', 'Users', 'https://api.example.com/v1', {
          projectSourcePath: '.lingua/http/users.json',
          projectSourceRoot: '/old-proj',
        }),
      ],
    });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(files.get('.lingua/http/users.json')).toBe(other);
    expect(files.get('.lingua/http/users-2.json')).toContain('/v1');
  });

  it('reports a conflict instead of overwriting a linked Latin-1 .lingua/ file', async () => {
    const rel = '.lingua/sql/cafe.sql';
    const latin1Sql = '-- lingua-sql-v1\n-- name: Cafe\nSELECT \'café\';\n';
    const files = createMemoryFs({ [rel]: latin1Sql }, { latin1: [rel] });
    const rawHash = createHash('sha256').update(Buffer.from(latin1Sql, 'latin1')).digest('hex');
    useWorkspaceSqlStore.setState({
      queries: [
        makeSqlQuery('s1', 'Cafe', "SELECT 'café';", {
          projectSourcePath: rel,
          projectSourceRoot: '/proj',
          projectSourceFileHash: rawHash,
        }),
      ],
    });

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get(rel)).toBe(latin1Sql);
    expect(fs.writeDocument).not.toHaveBeenCalled();
  });

  it('preserves parsed itemName on a Latin-1 file in a moved project so another item does not claim it', async () => {
    const otherLatin1 = serializeProjectHttpRequest(
      makeHttpRequest('x', 'Accounts', 'https://other.example.com/café')
    );
    const files = createMemoryFs(
      { '.lingua/http/users.json': otherLatin1 },
      { latin1: ['.lingua/http/users.json'] }
    );
    useWorkspaceToolStore.setState({
      requests: [
        makeHttpRequest('h1', 'Users', 'https://api.example.com/v1', {
          projectSourcePath: '.lingua/http/users.json',
          projectSourceRoot: '/old-proj',
        }),
      ],
    });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(files.get('.lingua/http/users.json')).toBe(otherLatin1);
    expect(files.get('.lingua/http/users-2.json')).toContain('/v1');
  });

  it('exports a SQL scratch only once it is saved, and leaves its older file alone', async () => {
    const files = createMemoryFs({ '.lingua/sql/scratch-1.sql': 'older' });
    useWorkspaceSqlStore.setState({
      queries: [
        makeSqlQuery('s1', 'Scratch 1', 'SELECT 1', {
          kind: 'scratch',
          projectSourcePath: '.lingua/sql/scratch-1.sql',
          projectSourceRoot: '/proj',
        }),
        makeSqlQuery('s2', 'Scratch 2', 'SELECT 2', { kind: 'scratch' }),
      ],
    });

    expect(await exportSqlToProjectLingua()).toEqual({ ok: false, count: 0, reason: 'empty' });
    expect(notices.info).toHaveBeenCalledWith('projectLingua.sql.empty');
    expect([...files]).toEqual([['.lingua/sql/scratch-1.sql', 'older']]);

    useWorkspaceSqlStore.getState().saveQuery('s2', { name: 'Orders' });
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect([...files.keys()]).toEqual(['.lingua/sql/scratch-1.sql', '.lingua/sql/orders.sql']);
  });

  it('exports two linked files whose names differ only by case back to their own file', async () => {
    const link = (path: string) => ({ projectSourcePath: path, projectSourceRoot: '/proj' });
    const upper = makeHttpRequest(
      'h1',
      'Upper',
      'https://api.example.com/1',
      link('.lingua/http/Users.json')
    );
    const lower = makeHttpRequest(
      'h2',
      'Lower',
      'https://api.example.com/2',
      link('.lingua/http/users.json')
    );
    const files = createMemoryFs({
      '.lingua/http/Users.json': serializeProjectHttpRequest(upper),
      '.lingua/http/users.json': serializeProjectHttpRequest(lower),
    });
    const before = new Map(files);
    useWorkspaceToolStore.setState({ requests: [upper, lower] });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 2 });
    expect(files).toEqual(before);
  });

  it('fails without writing when a linked file exists but cannot be read, and ignores an unrelated one', async () => {
    const files = createMemoryFs({ '.lingua/http/locked.json': 'x' });
    fs.readBytes.mockRejectedValue(new Error('EACCES: permission denied'));
    const request = makeHttpRequest('h1', 'Users', 'https://api.example.com/1');
    useWorkspaceToolStore.setState({ requests: [request] });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(files.has('.lingua/http/users.json')).toBe(true);

    fs.writeDocument.mockClear();
    expect(await exportHttpToProjectLingua()).toEqual({ ok: false, count: 0, reason: 'error' });
    expect(fs.writeDocument).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty name', { name: '' }],
    ['a trailing space in the name', { name: 'Users ' }],
    ['an empty variable row', { variables: [{ id: 'v1', key: '', value: '', secret: false }] }],
  ])('keeps exporting an HTTP request with %s to its own file', async (_, extra) => {
    const files = createMemoryFs();
    const request = () => parseHttpRequest(useWorkspaceToolStore.getState().requests[0])!;
    useWorkspaceToolStore.setState({
      requests: [makeHttpRequest('h1', 'Users', 'https://api.example.com/v1', extra)],
    });
    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });

    for (const [version, root] of [
      ['v1', '/proj'],
      ['v2', '/proj'],
      ['v3', '/moved'],
    ] as const) {
      switchProject(root);
      const url = `https://api.example.com/${version}`;
      useWorkspaceToolStore.setState({ requests: [{ ...request(), url }] });
      expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
      expect(files.size).toBe(1);
      expect([...files.values()][0]).toContain(url);
    }
  });

  it.each([
    ['CRLF line breaks', 'SELECT 1,\r\n2'],
    ['a leading blank line', '\n  SELECT 1'],
    ['a leading name comment', '-- name: GetUser :one\nSELECT 1'],
    ['no text', ''],
  ])('keeps exporting a SQL query with %s to its own file', async (_, sql) => {
    const files = createMemoryFs();
    const query = () => parseSqlQuery(useWorkspaceSqlStore.getState().queries[0])!;
    useWorkspaceSqlStore.setState({ queries: [makeSqlQuery('s1', 'Report', sql)] });
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });

    for (const [suffix, root] of [
      ['', '/proj'],
      [' -- v2', '/proj'],
      [' -- v3', '/moved'],
    ] as const) {
      switchProject(root);
      useWorkspaceSqlStore.setState({ queries: [{ ...query(), query: `${sql}${suffix}` }] });
      expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
      expect(files.size).toBe(1);
      expect([...files.values()][0]).toContain(suffix.trim());
    }
  });

  it.each(['export', 'import'])(
    'reports an edit to a blanked or unknown field after an %s',
    async (sync) => {
      const headers = [{ name: 'Authorization', value: '', enabled: true }];
      const request = makeHttpRequest('h1', 'Users', 'https://api.example.com/v1', { headers });
      const synced = serializeProjectHttpRequest(request);
      const files = createMemoryFs(sync === 'import' ? { '.lingua/http/users.json': synced } : {});
      useWorkspaceToolStore.setState({ requests: sync === 'import' ? [] : [request] });
      await (sync === 'import' ? importHttpFromProjectLingua() : exportHttpToProjectLingua());

      const json = JSON.parse(synced);
      for (const edited of [
        { ...json, headers: [{ ...headers[0], value: 'Bearer {{apiToken}}' }] },
        { ...json, description: 'Lists users' },
      ]) {
        const content = JSON.stringify(edited, null, 2);
        files.set('.lingua/http/users.json', content);
        expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
        expect(files.get('.lingua/http/users.json')).toBe(content);
      }
    }
  );

  it('keeps a file that was imported without the blocks it could not read', async () => {
    const content = JSON.stringify({
      ...JSON.parse(
        serializeProjectHttpRequest(makeHttpRequest('h1', 'Users', 'https://api.example.com/v1'))
      ),
      assertions: [{ source: 'bogus' }],
    });
    const files = createMemoryFs({ '.lingua/http/users.json': content });
    await importHttpFromProjectLingua();

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get('.lingua/http/users.json')).toBe(content);
  });

  const linkedRequest = (extra: Partial<ReturnType<typeof createBlankHttpRequest>> = {}) =>
    makeHttpRequest('h1', 'Users', 'https://api.example.com/v1', {
      headers: [{ name: 'Authorization', value: '', enabled: true }],
      ...extra,
    });
  const editLocalUrl = (url: string) => {
    const [request] = useWorkspaceToolStore.getState().requests;
    useWorkspaceToolStore.setState({ requests: [{ ...request!, url }] });
  };

  it('accepts a reformatted file on import, so later exports write it again', async () => {
    const files = createMemoryFs();
    const query = makeSqlQuery('s1', 'Report', 'SELECT 1');
    useWorkspaceToolStore.setState({ requests: [linkedRequest()] });
    useWorkspaceSqlStore.setState({ queries: [query] });
    await exportHttpToProjectLingua();
    await exportSqlToProjectLingua();

    // Another formatter: no indent, other key order, a blank line before the statement.
    const json = JSON.parse(files.get('.lingua/http/users.json')!);
    files.set(
      '.lingua/http/users.json',
      JSON.stringify(Object.fromEntries(Object.entries(json).reverse()))
    );
    files.set(
      '.lingua/sql/report.sql',
      files.get('.lingua/sql/report.sql')!.replace('SELECT', '\nSELECT')
    );
    editLocalUrl('https://api.example.com/v2');
    const [linkedQuery] = useWorkspaceSqlStore.getState().queries;
    useWorkspaceSqlStore.setState({ queries: [{ ...linkedQuery!, query: 'SELECT 2' }] });
    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });

    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0 });
    expect(await importSqlFromProjectLingua()).toEqual({ ok: true, count: 0 });
    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(files.get('.lingua/http/users.json')).toContain('/v2');
    expect(files.get('.lingua/sql/report.sql')).toContain('SELECT 2');
  });

  it.each([
    [
      'a placeholder',
      { headers: [{ name: 'Authorization', value: 'Bearer {{apiToken}}', enabled: true }] },
    ],
    ['an unknown key', { description: 'Lists users' }],
  ])('reports %s that import cannot take, until the overwrite', async (_, edit) => {
    const files = createMemoryFs();
    const path = '.lingua/http/users.json';
    useWorkspaceToolStore.setState({ requests: [linkedRequest()] });
    await exportHttpToProjectLingua();
    const content = JSON.stringify({ ...JSON.parse(files.get(path)!), ...edit });
    files.set(path, content);

    for (const url of ['https://api.example.com/v1', 'https://api.example.com/v2']) {
      editLocalUrl(url);
      expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
      expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
      expect(files.get(path)).toBe(content);
    }

    notices.warning.mock.lastCall![1].actions[0].onClick();
    await vi.waitFor(() => expect(files.get(path)).toContain('/v2'));
    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0 });
  });

  it.each(['a new request', 'an updated one', 'a link from an older version'])(
    'asks before an export drops an unknown key that came with %s',
    async (kind) => {
      const path = '.lingua/http/users.json';
      const files = createMemoryFs();
      if (kind !== 'a new request') {
        useWorkspaceToolStore.setState({ requests: [linkedRequest()] });
        await exportHttpToProjectLingua();
      }
      if (kind === 'a link from an older version') {
        const [{ projectSourceFileHash: _, ...older }] = useWorkspaceToolStore.getState()
          .requests as [ReturnType<typeof linkedRequest>];
        useWorkspaceToolStore.setState({ requests: [older] });
      }
      const url = `https://api.example.com/${kind === 'an updated one' ? 'v2' : 'v1'}`;
      const content = JSON.stringify({
        ...JSON.parse(serializeProjectHttpRequest(linkedRequest({ url }))),
        description: 'Lists users',
      });
      files.set(path, content);

      const first = await importHttpFromProjectLingua();
      expect(first.conflictCount).toBeUndefined();
      // Nothing changed since, so importing again has nothing to report.
      expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0 });
      expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
      expect(files.get(path)).toBe(content);
    }
  );

  it('accepts an unchanged file that an older version wrote with less blanked', async () => {
    const headers = [{ name: 'Authorization', value: 'Bearer abc', enabled: true }];
    const request = linkedRequest({ headers });
    const content = JSON.stringify({
      ...JSON.parse(serializeProjectHttpRequest(request)),
      headers,
    });
    createMemoryFs({ '.lingua/http/users.json': content });
    useWorkspaceToolStore.setState({
      requests: [
        {
          ...request,
          projectSourcePath: '.lingua/http/users.json',
          projectSourceRoot: '/proj',
          projectSourceHash: projectHttpFingerprint(request),
          projectSourceFileHash: createHash('sha256').update(content).digest('hex'),
        },
      ],
    });

    expect(await importHttpFromProjectLingua()).toEqual({ ok: true, count: 0 });
    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
  });

  it.each(['latin1', 'bom'])(
    'overwrites a changed %s file once that is approved',
    async (encoding) => {
      const path = '.lingua/sql/report.sql';
      const content = "-- lingua-sql-v1\n-- name: Report\nSELECT 'caf\u00e9'\n";
      const files = createMemoryFs(
        { [path]: encoding === 'bom' ? `\uFEFF${content}` : content },
        { latin1: encoding === 'latin1' ? [path] : [] }
      );
      useWorkspaceSqlStore.setState({
        queries: [
          makeSqlQuery('s1', 'Report', 'SELECT 1', {
            projectSourcePath: path,
            projectSourceRoot: '/proj',
            projectSourceHash: '0'.repeat(16),
          }),
        ],
      });

      expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
      notices.warning.mock.lastCall![1].actions[0].onClick();
      await vi.waitFor(() => expect(files.get(path)).toContain('SELECT 1'));
      expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
    }
  );

  it('keeps the link to a file with an upper-case extension across a restart', async () => {
    const http = serializeProjectHttpRequest(linkedRequest());
    const files = createMemoryFs({
      '.lingua/http/Users.JSON': http,
      '.lingua/sql/Report.SQL': '-- lingua-sql-v1\n-- name: Report\nSELECT 1\n',
    });
    await importHttpFromProjectLingua();
    await importSqlFromProjectLingua();
    const request = parseHttpRequest(useWorkspaceToolStore.getState().requests[0])!;
    const query = parseSqlQuery(useWorkspaceSqlStore.getState().queries[0])!;
    useWorkspaceToolStore.setState({
      requests: [{ ...request, url: 'https://api.example.com/v2' }],
    });
    useWorkspaceSqlStore.setState({ queries: [{ ...query, query: 'SELECT 2' }] });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect([...files.keys()]).toEqual(['.lingua/http/Users.JSON', '.lingua/sql/Report.SQL']);
  });

  it('reports an edit to masked SQL text, and ignores a checkout with CRLF breaks', async () => {
    const files = createMemoryFs({
      '.lingua/sql/users.sql':
        "-- lingua-sql-v1\n-- name: Users\nSELECT 1 WHERE password = '•••'\n",
    });
    await importSqlFromProjectLingua();
    const edited = files.get('.lingua/sql/users.sql')!.replace('•••', 'second');
    files.set('.lingua/sql/users.sql', edited);
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(await importSqlFromProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get('.lingua/sql/users.sql')).toBe(edited);

    files.set('.lingua/sql/users.sql', edited.replace('second', '•••').replace(/\n/g, '\r\n'));
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
  });

  it('exports later edits after an import finds the same change on both sides', async () => {
    const files = createMemoryFs();
    const setLocal = (version: string) => {
      const [request] = useWorkspaceToolStore.getState().requests;
      const [query] = useWorkspaceSqlStore.getState().queries;
      useWorkspaceToolStore.setState({
        requests: [{ ...request!, url: `https://api.example.com/${version}` }],
      });
      useWorkspaceSqlStore.setState({ queries: [{ ...query!, query: `SELECT '${version}'` }] });
    };
    useWorkspaceToolStore.setState({ requests: [makeHttpRequest('h1', 'Users', '')] });
    useWorkspaceSqlStore.setState({ queries: [makeSqlQuery('s1', 'Users', '')] });
    setLocal('one');
    await exportHttpToProjectLingua();
    await exportSqlToProjectLingua();

    for (const [path, content] of files) files.set(path, content.replace('one', 'two'));
    setLocal('two');
    await importHttpFromProjectLingua();
    await importSqlFromProjectLingua();
    setLocal('three');

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 1 });
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 1 });
  });

  it('keeps an edit that lands on disk after the files were read', async () => {
    const files = createMemoryFs();
    const request = makeHttpRequest('h1', 'Users', 'https://api.example.com/v1');
    useWorkspaceToolStore.setState({ requests: [request] });
    await exportHttpToProjectLingua();
    const linked = useWorkspaceToolStore.getState().requests[0]!;
    const added = makeHttpRequest('h2', 'Orders', 'https://api.example.com/orders');
    useWorkspaceToolStore.setState({ requests: [linked, added] });

    // The folder call sits between the reads and the writes.
    fs.mkdir.mockImplementationOnce(async () => {
      files.set('.lingua/http/users.json', 'pulled');
      files.set('.lingua/http/orders.json', 'pulled');
      return true;
    });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 2 });
    expect([...files.values()]).toEqual(['pulled', 'pulled']);
    expect(useWorkspaceToolStore.getState().requests[1]?.projectSourcePath).toBeUndefined();

    // Approving that notice replaces the reviewed file and gives the new request its own name.
    const overwrite = notices.warning.mock.calls[0]?.[1]?.actions?.[0]?.onClick as () => void;
    overwrite();
    await vi.waitFor(() => expect(notices.success).toHaveBeenCalledTimes(2));
    expect(files.get('.lingua/http/users.json')).toContain('/v1');
    expect(files.get('.lingua/http/orders.json')).toBe('pulled');
    expect(files.get('.lingua/http/orders-2.json')).toContain('/orders');
  });

  it('treats unparseable or corrupted linked files on disk as conflicts until explicitly overwritten', async () => {
    const files = createMemoryFs({
      '.lingua/http/broken.json': '{not valid json',
      '.lingua/sql/empty.sql': '-- lingua-sql-v1\n-- name: Empty\n',
    });
    const req = makeHttpRequest('h1', 'Broken', 'https://api.example.com/ok', {
      projectSourcePath: '.lingua/http/broken.json',
      projectSourceRoot: '/proj',
      projectSourceHash: 'prev',
    });
    const sql = makeSqlQuery('s1', 'Empty', 'SELECT 1;', {
      projectSourcePath: '.lingua/sql/empty.sql',
      projectSourceRoot: '/proj',
      projectSourceHash: 'prev',
    });
    useWorkspaceToolStore.setState({ requests: [req] });
    useWorkspaceSqlStore.setState({ queries: [sql] });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get('.lingua/http/broken.json')).toBe('{not valid json');

    const overwriteHttp = notices.warning.mock.calls[0]?.[1]?.actions?.[0]?.onClick as () => void;
    overwriteHttp();
    await vi.waitFor(() => {
      expect(files.get('.lingua/http/broken.json')).toContain('https://api.example.com/ok');
    });

    notices.warning.mockClear();
    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get('.lingua/sql/empty.sql')).toBe('-- lingua-sql-v1\n-- name: Empty\n');

    const overwriteSql = notices.warning.mock.calls[0]?.[1]?.actions?.[0]?.onClick as () => void;
    overwriteSql();
    await vi.waitFor(() => {
      expect(files.get('.lingua/sql/empty.sql')).toContain('SELECT 1;');
    });
  });

  it('keeps strict SQL fingerprint compatibility and blocks clobbering real code or teammate edits under old hashes', async () => {
    // 1. Unchanged disk file carrying a pre-masking unmasked hash exports cleanly without conflict.
    const insertSql = "INSERT INTO users (email, password) VALUES ('a@b.c', 'clave');";
    const jwtSql = "SELECT * FROM t WHERE jwt NOT IN ('abc')";
    const files = createMemoryFs({
      '.lingua/sql/seed-users.sql': `-- lingua-sql-v1\n-- name: Seed Users\n${insertSql}\n`,
      '.lingua/sql/jwt-check.sql': `-- lingua-sql-v1\n-- name: Report\n${jwtSql}\n`,
    });
    useWorkspaceSqlStore.setState({
      queries: [
        makeSqlQuery('s-seed', 'Seed Users', `${insertSql}\n-- updated`, {
          projectSourcePath: '.lingua/sql/seed-users.sql',
          projectSourceRoot: '/proj',
          projectSourceHash: 'e0d46d82447d02da',
        }),
        makeSqlQuery('s-jwt', 'Report', `${jwtSql} LIMIT 5`, {
          projectSourcePath: '.lingua/sql/jwt-check.sql',
          projectSourceRoot: '/proj',
          projectSourceHash: '86c6fd125a407b85',
        }),
      ],
    });

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 2 });
    expect(notices.warning).not.toHaveBeenCalled();

    // 2. Local masked placeholder must conflict against real code on disk under an old hash.
    const realJoinDisk = '-- lingua-sql-v1\n-- name: Join\nSELECT * FROM s JOIN t ON s.token = t.token\n';
    files.set('.lingua/sql/join.sql', realJoinDisk);
    useWorkspaceSqlStore.setState({
      queries: [
        makeSqlQuery('s-join-masked', 'Join', 'SELECT * FROM s JOIN t ON s.token = •••', {
          projectSourcePath: '.lingua/sql/join.sql',
          projectSourceRoot: '/proj',
          projectSourceHash: '5e3155c6b95b7cd2',
        }),
      ],
    });

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get('.lingua/sql/join.sql')).toBe(realJoinDisk);

    // 3. Teammate edit to a column after a credential name on disk under an old hash must also conflict.
    const teammateDisk = '-- lingua-sql-v1\n-- name: Join\nSELECT * FROM s JOIN t ON s.token = u.token\n';
    files.set('.lingua/sql/join.sql', teammateDisk);
    useWorkspaceSqlStore.setState({
      queries: [
        makeSqlQuery('s-join-edit', 'Join', 'SELECT * FROM s JOIN t ON s.token = t.token LIMIT 5', {
          projectSourcePath: '.lingua/sql/join.sql',
          projectSourceRoot: '/proj',
          projectSourceHash: '5e3155c6b95b7cd2',
        }),
      ],
    });

    expect(await exportSqlToProjectLingua()).toEqual({ ok: true, count: 0, conflictCount: 1 });
    expect(files.get('.lingua/sql/join.sql')).toBe(teammateDisk);
  });

  it('handles a failed folder, mid-export rejections, unreadable folders, malformed paths, and duplicate links cleanly', async () => {
    // 1. A folder that cannot be created (web adapter returns false) and a failed write leave links untouched.
    createMemoryFs();
    const h1 = makeHttpRequest('h1', 'First', 'https://api.example.com/1');
    const h2 = makeHttpRequest('h2', 'Second', 'https://api.example.com/2');
    useWorkspaceToolStore.setState({ requests: [h1, h2] });
    fs.mkdir.mockResolvedValueOnce(false);
    expect(await exportHttpToProjectLingua()).toEqual({ ok: false, count: 0, reason: 'error' });
    failWrite(2);

    expect(await exportHttpToProjectLingua()).toEqual({ ok: false, count: 1, reason: 'error' });
    expect(useWorkspaceToolStore.getState().requests[0]?.projectSourcePath).toBe('.lingua/http/first.json');
    expect(useWorkspaceToolStore.getState().requests[1]?.projectSourcePath).toBeUndefined();
    expect(notices.error).toHaveBeenCalledWith('projectLingua.syncFailed');

    // 2. a write rejecting midway preserves accurate exportedCount and conflictCount.
    notices.error.mockClear();
    const baseSql = makeSqlQuery('s-conflict', 'Conflict', 'SELECT 1;');
    createMemoryFs({
      '.lingua/sql/conflict.sql': serializeProjectSqlQuery(makeSqlQuery('s-conflict', 'Conflict', 'SELECT 2;')),
    });
    const sConflict = makeSqlQuery('s-conflict', 'Conflict', 'SELECT 3;', {
      projectSourcePath: '.lingua/sql/conflict.sql',
      projectSourceRoot: '/proj',
      projectSourceHash: projectSqlFingerprint(baseSql),
    });
    const sOk = makeSqlQuery('s-ok', 'First', 'SELECT 10;');
    const sFail = makeSqlQuery('s-fail', 'Second', 'SELECT 20;');
    useWorkspaceSqlStore.setState({ queries: [sConflict, sOk, sFail] });
    failWrite(2);

    expect(await exportSqlToProjectLingua()).toEqual({
      ok: false,
      count: 1,
      conflictCount: 1,
      reason: 'error',
    });
    expect(notices.error).toHaveBeenCalledWith('projectLingua.syncFailed');

    // 3. Unreadable folder returns error with zero writes.
    notices.error.mockClear();
    fs.writeDocument.mockClear();
    fs.readdir.mockRejectedValue(new Error('EACCES: permission denied'));
    expect(await exportHttpToProjectLingua()).toEqual({ ok: false, count: 0, reason: 'error' });
    expect(await exportSqlToProjectLingua()).toEqual({ ok: false, count: 0, reason: 'error' });
    expect(fs.writeDocument).not.toHaveBeenCalled();

    // 4. Malformed projectSourcePath and duplicate links fall back to safe fresh slug allocation.
    const files = createMemoryFs();
    useWorkspaceToolStore.setState({
      requests: [
        makeHttpRequest('h-trav', 'Alpha', 'https://api.example.com/a', {
          projectSourcePath: '../evil.json',
          projectSourceRoot: '/proj',
        }),
        makeHttpRequest('h-sub', 'Beta', 'https://api.example.com/b', {
          projectSourcePath: '.lingua/http/sub/a.json',
          projectSourceRoot: '/proj',
        }),
        makeHttpRequest('h-dup1', 'Dup', 'https://api.example.com/d1', {
          projectSourcePath: '.lingua/http/dup.json',
          projectSourceRoot: '/proj',
        }),
        makeHttpRequest('h-dup2', 'Dup', 'https://api.example.com/d2', {
          projectSourcePath: '.lingua/http/dup.json',
          projectSourceRoot: '/proj',
        }),
      ],
    });

    expect(await exportHttpToProjectLingua()).toEqual({ ok: true, count: 4 });
    expect([...files.keys()].sort()).toEqual([
      '.lingua/http/alpha.json',
      '.lingua/http/beta.json',
      '.lingua/http/dup-2.json',
      '.lingua/http/dup.json',
    ]);
  });
});

describe('.lingua/ files that others write', () => {
  const surfaces = {
    http: {
      path: '.lingua/http/users.json',
      importAll: importHttpFromProjectLingua,
      exportAll: exportHttpToProjectLingua,
      /** The file as an export would have written it. */
      synced: (content: string) => {
        const { request } = parseProjectHttpRequestWithDiagnostics(content, 'users', () => 'id');
        return serializeProjectHttpRequest(request!);
      },
    },
    sql: {
      path: '.lingua/sql/users.sql',
      importAll: importSqlFromProjectLingua,
      exportAll: exportSqlToProjectLingua,
      synced: (content: string) => {
        const parsed = parseProjectSqlQuery(content, 'users')!;
        return serializeProjectSqlQuery({ ...parsed, query: parsed.sql });
      },
    },
  };
  type Surface = keyof typeof surfaces;
  const http = (extra: object) =>
    JSON.stringify({
      schemaVersion: 1,
      kind: 'lingua-http-request',
      name: 'Users',
      method: 'POST',
      url: 'https://api.example.com/users',
      headers: [],
      ...extra,
    });
  const sql = (text: string) => `-- lingua-sql-v1\n-- name: Users\n${text}\n`;
  const CONFLICT = { ok: true, count: 0, conflictCount: 1 };

  const overwrite = async () => {
    notices.success.mockClear();
    notices.warning.mock.lastCall![1].actions[0].onClick();
    await vi.waitFor(() => expect(notices.success).toHaveBeenCalled());
  };

  it.each<[Surface, string, string]>([
    ['http', 'a compact JSON body', http({ body: { kind: 'json', content: '{"a":1}' } })],
    ['http', 'a templated JSON body', http({ body: { kind: 'json', content: '{"a":{{id}}}' } })],
    [
      'http',
      'numbers written another way',
      http({
        body: {
          kind: 'json',
          content: '[1.0, 1e3, -0.50, 0.1, 0e5, 1E-7, "12345678901234567890"]',
        },
      }),
    ],
    ['http', 'the default transport', http({ transport: 'http' })],
    ['http', 'no auth', http({ auth: { kind: 'none' } })],
    ['http', 'no body', http({ body: { kind: 'none' } })],
    ['http', 'a lower-case method', http({ method: 'post' })],
    [
      'http',
      'spaces around names',
      http({ name: ' Users ', headers: [{ name: ' Accept ', value: '*/*', enabled: true }] }),
    ],
    [
      'http',
      'empty blocks',
      http({
        queryParams: [],
        assertions: [],
        captures: [],
        variables: [],
        description: '',
        meta: {},
      }),
    ],
    ['http', 'no name', http({ name: undefined })],
    [
      'http',
      'a blank API key without a header name',
      http({ auth: { kind: 'apiKey', apiKeyValue: '' } }),
    ],
    [
      'http',
      'a secret-looking variable not marked secret',
      http({ variables: [{ id: 'v1', key: 'API_TOKEN', value: '', secret: false }] }),
    ],
    [
      'http',
      'a placeholder outside a blanked field',
      http({ url: '{{base}}/users?page={{page}}' }),
    ],
    ['sql', 'masked text', sql("CREATE USER a PASSWORD '•••'")],
    ['sql', 'no header', 'SELECT 1'],
    ['sql', 'blank lines and CRLF', sql('\n  SELECT 1\n\n').replace(/\n/g, '\r\n')],
    ['sql', 'a placeholder outside a credential', sql("SELECT '{{day}}'")],
  ])('imports and exports %s with %s without asking', async (surface, _, content) => {
    const { path, importAll, exportAll, synced } = surfaces[surface];
    const files = createMemoryFs({ [path]: content });
    expect(await importAll()).toEqual({ ok: true, count: 1 });
    expect(await exportAll()).toEqual({ ok: true, count: 1 });
    expect(files.get(path)).toBe(synced(content));

    // The same text again, now as an edit to a linked file.
    files.set(path, content);
    expect(await importAll()).toEqual({ ok: true, count: 0 });
    expect(await exportAll()).toEqual({ ok: true, count: 1 });
    expect([...files.keys()]).toEqual([path]);
  });

  it.each<[Surface, string, string]>([
    [
      'http',
      'a header',
      http({ headers: [{ name: 'Authorization', value: 'Bearer {{t}}', enabled: true }] }),
    ],
    ['http', 'the auth block', http({ auth: { kind: 'bearer', token: '{{t}}' } })],
    [
      'http',
      'an auth field of another kind',
      http({ auth: { kind: 'basic', username: 'a', token: '{{t}}' } }),
    ],
    ['http', 'the URL', http({ url: 'https://api.example.com/users?token={{t}}' })],
    [
      'http',
      'a query parameter',
      http({ queryParams: [{ key: 'token', value: '{{t}}', enabled: true }] }),
    ],
    [
      'http',
      'a secret variable',
      http({ variables: [{ id: 'v1', key: 'pw', value: '{{t}}', secret: true }] }),
    ],
    ['http', 'a JSON body', http({ body: { kind: 'json', content: '{"password":"{{t}}"}' } })],
    [
      'http',
      'a long number',
      http({ body: { kind: 'json', content: '{"n":12345678901234567890}' } }),
    ],
    ['http', 'a huge number', http({ body: { kind: 'json', content: '{"n":-1e400}' } })],
    ['http', 'a repeated key', http({ body: { kind: 'json', content: '{"a":1,"a":2}' } })],
    ['http', 'a timeout over the limit', http({ timeoutMs: 999_999_999 })],
    ['http', 'an unknown key', http({ description: 'Lists users' })],
    [
      'http',
      'an unknown key in a row',
      http({ headers: [{ name: 'Accept', value: '*/*', enabled: true, note: 'x' }] }),
    ],
    ['sql', 'a {{variable}} password', sql("CREATE USER a PASSWORD '{{pw}}'")],
    ['sql', 'a ${VARIABLE} password', sql("CREATE USER a PASSWORD '${DB_PW}'")],
  ])('asks before a %s export drops text in %s', async (surface, _, content) => {
    const { path, importAll, exportAll, synced } = surfaces[surface];
    const files = createMemoryFs({ [path]: content });
    expect(await importAll()).toEqual({ ok: true, count: 1 });
    expect(await importAll()).toEqual({ ok: true, count: 0 });
    expect(await exportAll()).toEqual(CONFLICT);
    expect(files.get(path)).toBe(content);
    await overwrite();
    expect(files.get(path)).toBe(synced(content));
    expect(await importAll()).toEqual({ ok: true, count: 0 });
    expect(await exportAll()).toEqual({ ok: true, count: 1 });

    // The same text again, now as an edit the local copy does not have.
    useWorkspaceToolStore.setState({ requests: [] });
    useWorkspaceSqlStore.setState({ queries: [] });
    await importAll();
    files.set(path, content);
    expect(await importAll()).toEqual(CONFLICT);
    expect(await exportAll()).toEqual(CONFLICT);
    expect(files.get(path)).toBe(content);
    await overwrite();
    expect(await exportAll()).toEqual({ ok: true, count: 1 });
  });

  it.each<[Surface, string, string]>([
    ['http', 'body', http({ body: { kind: 'text', content: 'theirs' } })],
    ['sql', 'folder', sql('SELECT 1').replace('SELECT', '-- folder: Team\nSELECT')],
  ])('asks before a %s item replaces a file with another %s', async (surface, _, content) => {
    const { path, importAll, exportAll } = surfaces[surface];
    const files = createMemoryFs({ [path]: content });
    useWorkspaceToolStore.setState({
      requests: [
        makeHttpRequest('h1', 'Users', 'https://api.example.com/users', {
          method: 'POST',
          body: { kind: 'text', content: 'mine' },
        }),
      ],
    });
    useWorkspaceSqlStore.setState({ queries: [makeSqlQuery('s1', 'Users', 'SELECT 1')] });

    expect(await importAll()).toEqual(CONFLICT);
    expect(await importAll()).toEqual({ ok: true, count: 0 });
    expect(await exportAll()).toEqual(CONFLICT);

    // Another layout of the same file settles nothing while the copy still differs.
    const reformatted = `${content}\n\n`;
    files.set(path, reformatted);
    expect(await importAll()).toEqual({ ok: true, count: 0 });
    expect(await exportAll()).toEqual(CONFLICT);
    expect(files.get(path)).toBe(reformatted);
    await overwrite();
    expect(files.get(path)).not.toBe(reformatted);
    expect(await exportAll()).toEqual({ ok: true, count: 1 });
    expect([...files.keys()]).toEqual([path]);
  });

  it('stops asking once the copy reads as the file does', async () => {
    const { path, importAll, exportAll, synced } = surfaces.http;
    const theirs = http({ body: { kind: 'text', content: 'theirs' } });
    const files = createMemoryFs({ [path]: theirs });
    const mine = makeHttpRequest('h1', 'Users', 'https://api.example.com/users', {
      method: 'POST',
    });
    useWorkspaceToolStore.setState({ requests: [mine] });
    expect(await importAll()).toEqual(CONFLICT);
    useWorkspaceToolStore
      .getState()
      .updateRequest('h1', { body: { kind: 'text', content: 'theirs' } });
    expect(await importAll()).toEqual({ ok: true, count: 0 });
    expect(await exportAll()).toEqual({ ok: true, count: 1 });
    expect(files.get(path)).toBe(synced(theirs));
  });

  it.each([
    ['{"n":12345678901234567890}', '{"n":12345678901234567891}'],
    ['{"n":1}', '{"n":2,"n":1}'],
  ])('reports a linked JSON body edited from %s to %s', async (before, after) => {
    const { path, importAll, exportAll } = surfaces.http;
    const file = (content: string) => http({ body: { kind: 'json', content } });
    const files = createMemoryFs({ [path]: file(before) });
    await importAll();
    files.set(path, file(after));
    expect(await importAll()).toEqual(CONFLICT);
    expect(await exportAll()).toEqual(CONFLICT);
    expect(files.get(path)).toBe(file(after));
  });

  it('rejects non-UTF-8 .lingua/sql and .lingua/http files on import without importing replacement characters', async () => {
    const latin1Sql = "-- lingua-sql-v1\n-- name: Cafe\nSELECT 'café';\n";
    const validSql = "-- lingua-sql-v1\n-- name: Health\nSELECT 1;\n";
    const latin1Http = JSON.stringify({
      schemaVersion: 1,
      name: 'Café',
      method: 'GET',
      url: 'https://api.example.com/café',
    });
    createMemoryFs(
      {
        '.lingua/sql/cafe.sql': latin1Sql,
        '.lingua/sql/health.sql': validSql,
        '.lingua/http/cafe.json': latin1Http,
      },
      { latin1: ['.lingua/sql/cafe.sql', '.lingua/http/cafe.json'] }
    );

    const existingLinked = makeSqlQuery('s-linked', 'Cafe', "SELECT 'clean';", {
      projectSourcePath: '.lingua/sql/cafe.sql',
      projectSourceRoot: '/proj',
    });
    useWorkspaceSqlStore.setState({ queries: [existingLinked] });

    const sqlResult = await importSqlFromProjectLingua();
    expect(sqlResult).toEqual({
      ok: false,
      count: 1,
      invalidCount: 1,
      reason: 'error',
    });
    const queries = useWorkspaceSqlStore.getState().queries;
    expect(queries.find((q) => q.id === 's-linked')?.query).toBe("SELECT 'clean';");
    expect(queries.some((q) => q.query.includes('\uFFFD') || q.name.includes('\uFFFD'))).toBe(false);
    expect(queries.some((q) => q.name === 'Health')).toBe(true);
    expect(notices.error).toHaveBeenCalledWith('projectLingua.sql.importWithInvalid', {
      values: { count: 1, failed: 1 },
    });

    const httpResult = await importHttpFromProjectLingua();
    expect(httpResult).toEqual({
      ok: false,
      count: 0,
      invalidCount: 1,
      reason: 'error',
    });
    expect(useWorkspaceToolStore.getState().requests).toHaveLength(0);
    expect(notices.error).toHaveBeenCalledWith('projectLingua.http.importWithInvalid', {
      values: { count: 0, failed: 1 },
    });
  });
});
