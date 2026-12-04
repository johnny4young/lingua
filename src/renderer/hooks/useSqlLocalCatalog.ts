import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildSampleTable } from '../../shared/sqlSampleTable';
import { formatByteSize } from '../i18n/formatNumber';
import {
  configureDuckDbPersistence,
  estimateOriginStorageBytes,
  executeQuery,
  flushAndReleaseDuckDbEngine,
  getDuckDbEngine,
  getResolvedSqlStorageMode,
  getResolvedSqlStorageRequestMode,
  type DuckDbEngineHandle,
} from '../runtime/duckdbClient';
import { loadSqlCatalog } from '../runtime/sqlExplorerCatalog';
import { trackSqlStorageMode } from './sqlWorkspaceTelemetry';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import {
  EMPTY_SQL_CATALOG,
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
  const storageMode = useWorkspaceSqlStore((state) => state.storageMode);
  const storageRequestedMode = useWorkspaceSqlStore((state) => state.storageRequestedMode);
  const tableSources = useWorkspaceSqlStore((state) => state.tableSources);

  const [storageUsageLabel, setStorageUsageLabel] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<SqlCatalog>(EMPTY_SQL_CATALOG);
  const [isLoadingTables, setIsLoadingTables] = useState(false);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [isCreatingSample, setIsCreatingSample] = useState(false);
  const refreshTablesRef = useRef<() => void>(() => {});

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
    () =>
      schemaTables
        .filter(
          (table) =>
            table.kind !== 'view' &&
            (table.schemaName === undefined || table.schemaName === 'main')
        )
        .map((table) => table.name),
    [schemaTables]
  );

  const handleRefreshTables = useCallback(async () => {
    setIsLoadingTables(true);
    let engine: DuckDbEngineHandle;
    let connection;
    try {
      engine = await getDuckDbEngine();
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
    isCreatingSample,
    refreshTablesRef,
    handleRefreshTables,
    handleTrySample,
  };
}
