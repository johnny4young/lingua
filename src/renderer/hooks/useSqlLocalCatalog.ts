import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { buildSampleTable } from '../../shared/sqlSampleTable';
import type { SqlLocalMountedFolder } from '../../shared/sqlLocal';
import { formatByteSize } from '../i18n/formatNumber';
import {
  configureDuckDbPersistence,
  estimateOriginStorageBytes,
  executeQuery,
  flushAndReleaseDuckDbEngine,
  getDuckDbEngine,
  getResolvedSqlStorageMode,
  getResolvedSqlStorageRequestMode,
  isSavedDatabaseBusy,
  restartDuckDbEngine,
  subscribeResolvedLocalEngine,
  type DuckDbEngineHandle,
} from '../runtime/duckdbClient';
import { loadSqlCatalog } from '../runtime/sqlExplorerCatalog';
import { trackSqlStorageMode } from './sqlWorkspaceTelemetry';
import { useProjectStore } from '../stores/projectStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import {
  EMPTY_SQL_CATALOG,
  listReplaceableMainTables,
  type SqlCatalog,
  type SqlSchemaTable,
} from '../components/SqlWorkspace/sqlExplorerModel';

/** Origin-wide usage, hence approximate (`~5 MB`). */
const formatApproxStorage = (bytes: number) => `~${formatByteSize(bytes)}`;

export interface UseSqlLocalCatalogOptions {
  queryTimeoutMs: number;
  onInvalidateForeignKeys: () => void;
  onCreateSampleQuery: (sql: string, name: string, connectionId?: string | null) => void;
}

export function useSqlLocalCatalog({
  queryTimeoutMs,
  onInvalidateForeignKeys,
  onCreateSampleQuery,
}: UseSqlLocalCatalogOptions) {
  const { t } = useTranslation();
  const persistTables = useSettingsStore((state) => state.sqlWorkspacePersistTables);
  const localEnginePref = useSettingsStore((state) => state.sqlWorkspaceLocalEngine);
  const currentProject = useProjectStore((state) => state.currentProject);
  const storageMode = useWorkspaceSqlStore((state) => state.storageMode);
  const storageRequestedMode = useWorkspaceSqlStore((state) => state.storageRequestedMode);
  const tableSources = useWorkspaceSqlStore((state) => state.tableSources);

  const [storageUsageLabel, setStorageUsageLabel] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<SqlCatalog>(EMPTY_SQL_CATALOG);
  const [isLoadingTables, setIsLoadingTables] = useState(false);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [isCreatingSample, setIsCreatingSample] = useState(false);
  const [nativeFolderCapable, setNativeFolderCapable] = useState(false);
  const [mountedFolder, setMountedFolder] = useState<SqlLocalMountedFolder | null>(null);
  const [isMountingFolder, setIsMountingFolder] = useState(false);
  const refreshTablesRef = useRef<() => void>(() => {});
  const databaseBusy = useSyncExternalStore(subscribeResolvedLocalEngine, isSavedDatabaseBusy, () => false);
  const wasBusyRef = useRef(false);

  const schemaTables = useMemo<SqlSchemaTable[]>(
    () =>
      catalog.tables.map((table) => {
        const format = tableSources[table.name];
        return format ? { ...table, source: format } : table;
      }),
    [catalog.tables, tableSources]
  );
  const explorerCatalog = useMemo(
    () => ({ ...catalog, tables: schemaTables }),
    [catalog, schemaTables]
  );
  const existingTableNames = useMemo(
    () => schemaTables.map((table) => table.name),
    [schemaTables]
  );
  const replaceableTableNames = useMemo(
    () => listReplaceableMainTables(schemaTables),
    [schemaTables]
  );

  const handleRefreshTables = useCallback(async () => {
    setIsLoadingTables(true);
    let engine: DuckDbEngineHandle;
    let connection;
    try {
      engine = await getDuckDbEngine();
      useWorkspaceSqlStore
        .getState()
        .setStorageMode(getResolvedSqlStorageMode(), getResolvedSqlStorageRequestMode());
      connection = await engine.connect();
    } catch (err) {
      useUIStore.getState().pushStatusNotice({
        tone: 'warning',
        messageKey: 'sqlWorkspace.response.engineLoadFailedBand',
        detail: err instanceof Error ? err.message : String(err ?? 'unknown'),
      });
      setIsLoadingTables(false);
      setCatalogLoaded(true);
      return;
    }
    try {
      const next = await loadSqlCatalog(connection);
      setCatalog(next);
      useWorkspaceSqlStore.getState().pruneTableSources(next.tables.map((table) => table.name));
    } catch (err) {
      useUIStore.getState().pushStatusNotice({
        tone: 'warning',
        messageKey: 'sqlWorkspace.response.errorBand',
        detail: err instanceof Error ? err.message : String(err ?? 'unknown'),
      });
    } finally {
      try {
        await connection.close();
      } catch {
        /* defensive */
      }
      setIsLoadingTables(false);
      setCatalogLoaded(true);
    }
  }, []);

  useEffect(() => {
    refreshTablesRef.current = () => {
      onInvalidateForeignKeys();
      void handleRefreshTables();
    };
  }, [handleRefreshTables, onInvalidateForeignKeys]);

  // Any run can be the one that opens the saved database, and a plain SELECT reloads nothing.
  useEffect(() => {
    if (wasBusyRef.current && !databaseBusy) refreshTablesRef.current();
    wasBusyRef.current = databaseBusy;
  }, [databaseBusy]);

  const handleTrySample = useCallback(async () => {
    setIsCreatingSample(true);
    try {
      const sample = buildSampleTable(existingTableNames);
      const outcome = await executeQuery(sample.createSql, { timeoutMs: queryTimeoutMs });
      if (outcome.status !== 'success') {
        useUIStore.getState().pushStatusNotice({
          tone: 'error',
          messageKey: 'sqlWorkspace.sample.failed',
          detail: outcome.errorMessage ?? outcome.status,
        });
        return;
      }
      onCreateSampleQuery(
        sample.selectSql,
        t('sqlWorkspace.sample.queryName', { name: sample.tableName }),
        null
      );
      await handleRefreshTables();
    } finally {
      setIsCreatingSample(false);
    }
  }, [existingTableNames, handleRefreshTables, onCreateSampleQuery, queryTimeoutMs, t]);

  useEffect(() => {
    configureDuckDbPersistence(persistTables);
    let cancelled = false;
    void getDuckDbEngine()
      .then(() => {
        if (cancelled) return;
        const resolved = getResolvedSqlStorageMode();
        const requested = getResolvedSqlStorageRequestMode();
        useWorkspaceSqlStore.getState().setStorageMode(resolved, requested);
        trackSqlStorageMode(resolved, requested);
        if (requested === 'opfs' && resolved === 'memory') {
          useUIStore.getState().pushStatusNotice({
            tone: 'warning',
            messageKey: 'sqlWorkspace.storage.unavailableNotice',
          });
        }
        refreshTablesRef.current();
      })
      .catch(() => {
        setCatalogLoaded(true);
      });
    return () => {
      cancelled = true;
    };
    // Mount-once: the engine is a session singleton.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (storageMode !== 'opfs') return;
    let cancelled = false;
    void estimateOriginStorageBytes().then((bytes) => {
      if (!cancelled) setStorageUsageLabel(bytes === null ? null : formatApproxStorage(bytes));
    });
    return () => {
      cancelled = true;
    };
  }, [storageMode]);

  useEffect(() => {
    const handlePageHide = () => {
      void flushAndReleaseDuckDbEngine();
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);

  useEffect(() => {
    const bridge = window.lingua?.sqlLocal;
    if (!bridge?.mountedFolder || localEnginePref === 'wasm') {
      setNativeFolderCapable(false);
      setMountedFolder(null);
      return;
    }
    let cancelled = false;
    void Promise.all([bridge.status(), bridge.mountedFolder()])
      .then(([status, current]) => {
        if (cancelled) return;
        setNativeFolderCapable(status.available);
        setMountedFolder(status.available ? current : null);
      })
      .catch(() => {
        if (!cancelled) setNativeFolderCapable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [localEnginePref]);

  const handleMountProjectFolder = useCallback(async () => {
    const bridge = window.lingua?.sqlLocal;
    if (!bridge?.mountProjectFolder || !currentProject) return;
    setIsMountingFolder(true);
    try {
      await flushAndReleaseDuckDbEngine();
      const result = await bridge.mountProjectFolder(currentProject.rootId);
      if (result.ok) {
        setMountedFolder(result.folder);
      } else if (result.reason === 'blocked') {
        useUIStore.getState().pushStatusNotice({
          tone: 'warning',
          messageKey: 'sqlWorkspace.explorer.mountFolderBlocked',
        });
      }
      await handleRefreshTables();
    } finally {
      setIsMountingFolder(false);
    }
  }, [currentProject, handleRefreshTables]);

  const handlePickMountedFolder = useCallback(async () => {
    const bridge = window.lingua?.sqlLocal;
    if (!bridge?.pickMountedFolder) return;
    setIsMountingFolder(true);
    try {
      const result = await bridge.pickMountedFolder();
      if (result.ok) {
        setMountedFolder(result.folder);
        await restartDuckDbEngine();
        await handleRefreshTables();
      } else if (result.reason === 'blocked') {
        useUIStore.getState().pushStatusNotice({
          tone: 'warning',
          messageKey: 'sqlWorkspace.explorer.mountFolderBlocked',
        });
      }
    } finally {
      setIsMountingFolder(false);
    }
  }, [handleRefreshTables]);

  const handleUnmountFolder = useCallback(async () => {
    const bridge = window.lingua?.sqlLocal;
    if (!bridge?.unmountFolder) return;
    setIsMountingFolder(true);
    try {
      await flushAndReleaseDuckDbEngine();
      await bridge.unmountFolder();
      setMountedFolder(null);
      await handleRefreshTables();
    } finally {
      setIsMountingFolder(false);
    }
  }, [handleRefreshTables]);

  const folderMount = useMemo(
    () =>
      nativeFolderCapable
        ? {
            mounted: mountedFolder,
            isBusy: isMountingFolder,
            projectName: currentProject?.name ?? null,
            ...(currentProject ? { onMountProject: () => void handleMountProjectFolder() } : {}),
            onPickFolder: () => void handlePickMountedFolder(),
            onUnmount: () => void handleUnmountFolder(),
          }
        : undefined,
    [
      nativeFolderCapable,
      mountedFolder,
      isMountingFolder,
      currentProject,
      handleMountProjectFolder,
      handlePickMountedFolder,
      handleUnmountFolder,
    ]
  );

  return {
    storageMode,
    storageRequestedMode,
    storageUsageLabel,
    catalog,
    schemaTables,
    explorerCatalog,
    existingTableNames,
    replaceableTableNames,
    isLoadingTables,
    catalogLoaded,
    databaseBusy,
    isCreatingSample,
    folderMount,
    refreshTablesRef,
    handleRefreshTables,
    handleTrySample,
  };
}
