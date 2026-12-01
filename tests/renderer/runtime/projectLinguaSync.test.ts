import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  importHttpFromProjectLingua,
  importSqlFromProjectLingua,
} from '@/runtime/projectLinguaSync';
import { useProjectStore } from '@/stores/projectStore';
import { useWorkspaceSqlStore } from '@/stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '@/stores/workspaceToolStore';
import { createBlankHttpRequest } from '../../../src/shared/httpWorkspaceSchema';
import { serializeProjectHttpRequest } from '../../../src/shared/projectLinguaSync';

const notices = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../../src/renderer/utils/statusNotice', () => ({
  pushInfoNotice: notices.info,
  pushSuccessNotice: notices.success,
  pushErrorNotice: notices.error,
  pushWarningNotice: vi.fn(),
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
});
