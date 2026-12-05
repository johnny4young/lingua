import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { quoteSqlIdentifier, quoteSqlTableReference } from '../../shared/sqlQuote';
import { hasMaskedSqlSecret, isWriteSqlStatementOn, splitSqlStatements } from '../../shared/sqlStatements';
import { isValidTableName } from '../../shared/sqlWorkspace';
import { formatNumber } from '../i18n/formatNumber';
import { executeQuery } from '../runtime/duckdbClient';
import { copyConnectionResultToLocal, CopyToLocalError } from '../runtime/sqlCopyToLocal';
import { sqlDbBridge } from '../runtime/sqlRemote';
import { findConnection, useSqlConnectionsStore } from '../stores/sqlConnectionsStore';
import { useUIStore } from '../stores/uiStore';
import { useWorkspaceSqlStore, type SqlCopiedTableRecipe } from '../stores/workspaceSqlStore';
import {
  isMainSchemaName,
  type SqlSchemaTable,
} from '../components/SqlWorkspace/sqlExplorerModel';

interface UseSqlTableLifecycleArgs {
  readonly tables: ReadonlyArray<SqlSchemaTable>;
  readonly openedLocalTableName: string | null;
  readonly timeoutMs: number;
  readonly canLeaveTable: () => boolean;
  readonly onCloseOpenedTable: () => void;
  readonly onSchemaChanged: () => void | Promise<void>;
}

function findRecipeCaseInsensitive(
  copiedTables: Readonly<Record<string, SqlCopiedTableRecipe>>,
  tableName: string
): SqlCopiedTableRecipe | undefined {
  const lower = tableName.toLowerCase();
  for (const [name, recipe] of Object.entries(copiedTables)) {
    if (name.toLowerCase() === lower) return recipe;
  }
  return undefined;
}

function formatDisplayName(schemaName: string | undefined, rawName: string): string {
  return !isMainSchemaName(schemaName) && schemaName ? `${schemaName}.${rawName}` : rawName;
}

export function useSqlTableLifecycle({
  tables,
  openedLocalTableName,
  timeoutMs,
  canLeaveTable,
  onCloseOpenedTable,
  onSchemaChanged,
}: UseSqlTableLifecycleArgs) {
  const { i18n } = useTranslation();
  const copiedTables = useWorkspaceSqlStore((state) => state.copiedTables);
  const [dropTarget, setDropTarget] = useState<SqlSchemaTable | null>(null);
  const [isDropping, setIsDropping] = useState(false);
  const [refreshingTables, setRefreshingTables] = useState<ReadonlySet<string>>(new Set());
  const [busyTables, setBusyTables] = useState<ReadonlySet<string>>(new Set());

  const droppingRef = useRef(false);
  const busyTablesRef = useRef<Set<string>>(new Set());
  const refreshingDisplayNamesRef = useRef<Set<string>>(new Set());
  const refreshAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const openedLocalTableNameRef = useRef(openedLocalTableName);
  useEffect(() => {
    openedLocalTableNameRef.current = openedLocalTableName;
  }, [openedLocalTableName]);

  const markTableBusy = useCallback((key: string) => {
    busyTablesRef.current.add(key);
    setBusyTables(new Set(busyTablesRef.current));
  }, []);

  const unmarkTableBusy = useCallback((key: string) => {
    busyTablesRef.current.delete(key);
    setBusyTables(new Set(busyTablesRef.current));
  }, []);

  const pushNotice = useCallback(
    (
      tone: 'info' | 'success' | 'warning' | 'error',
      messageKey: string,
      values?: Record<string, string | number>,
      detail?: string
    ) => {
      useUIStore.getState().pushStatusNotice({
        tone,
        messageKey,
        ...(values ? { values } : {}),
        ...(detail ? { detail } : {}),
      });
    },
    []
  );

  const requestDropTable = useCallback((table: SqlSchemaTable) => {
    if (!isMainSchemaName(table.schemaName)) return;
    if (busyTablesRef.current.has(table.name.toLowerCase())) return;
    setDropTarget(table);
  }, []);

  const closeOpenedTableIfMatches = useCallback(
    (tableName: string) => {
      const lower = tableName.trim().toLowerCase();
      if (lower && openedLocalTableNameRef.current?.toLowerCase() === lower) {
        onCloseOpenedTable();
      }
    },
    [onCloseOpenedTable]
  );

  /**
   * Acquires the per-table lifecycle lock for external mutations (Import Replace/Append,
   * Save-as-Table Replace, Copy-to-Local Replace), enforcing both busy exclusion and
   * staged-row-edit confirmation on an opened preview of that table.
   */
  const beginTableMutation = useCallback(
    (tableName: string): (() => void) | null => {
      const trimmed = tableName.trim();
      const key = trimmed.toLowerCase();
      if (!key) return null;
      if (busyTablesRef.current.has(key)) {
        pushNotice('warning', 'sqlWorkspace.explorer.tableBusy', { name: trimmed });
        return null;
      }
      if (openedLocalTableNameRef.current?.toLowerCase() === key) {
        if (!canLeaveTable()) return null;
        onCloseOpenedTable();
      }
      setDropTarget((prev) =>
        prev && prev.name.toLowerCase() === key && !droppingRef.current ? null : prev
      );
      markTableBusy(key);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        unmarkTableBusy(key);
      };
    },
    [canLeaveTable, markTableBusy, onCloseOpenedTable, pushNotice, unmarkTableBusy]
  );

  const cancelDropTable = useCallback(() => {
    if (!droppingRef.current) setDropTarget(null);
  }, []);

  const confirmDropTable = useCallback(async () => {
    const target = dropTarget;
    if (!target || droppingRef.current) return;
    const key = target.name.toLowerCase();
    if (busyTablesRef.current.has(key)) return;
    const wasOpened = openedLocalTableNameRef.current?.toLowerCase() === key;
    if (wasOpened && !canLeaveTable()) {
      setDropTarget(null);
      return;
    }
    droppingRef.current = true;
    markTableBusy(key);
    setIsDropping(true);
    try {
      const ref = quoteSqlTableReference(target.sqlName ?? target.name, target.schemaName);
      const ddl = target.kind === 'view' ? `DROP VIEW ${ref};` : `DROP TABLE ${ref};`;
      const outcome = await executeQuery(ddl, { timeoutMs });
      if (outcome.status !== 'success') {
        pushNotice(
          'error',
          target.kind === 'view'
            ? 'sqlWorkspace.explorer.dropViewFailed'
            : 'sqlWorkspace.explorer.dropTableFailed',
          { name: target.name },
          outcome.errorMessage ?? outcome.status
        );
        return;
      }
      if (openedLocalTableNameRef.current?.toLowerCase() === key) onCloseOpenedTable();
      useWorkspaceSqlStore.getState().clearTableMetadata(target.name);
      setDropTarget(null);
      pushNotice(
        'success',
        target.kind === 'view'
          ? 'sqlWorkspace.explorer.droppedView'
          : 'sqlWorkspace.explorer.droppedTable',
        { name: target.name }
      );
      await Promise.resolve(onSchemaChanged()).catch(() => undefined);
    } finally {
      unmarkTableBusy(key);
      droppingRef.current = false;
      setIsDropping(false);
    }
  }, [canLeaveTable, dropTarget, markTableBusy, onCloseOpenedTable, onSchemaChanged, pushNotice, timeoutMs, unmarkTableBusy]);

  const renameTable = useCallback(
    async (table: SqlSchemaTable, rawNextName: string): Promise<boolean> => {
      if (!isMainSchemaName(table.schemaName)) return false;
      const key = table.name.toLowerCase();
      if (busyTablesRef.current.has(key)) return false;
      const next = rawNextName.trim();
      const currentRaw = table.sqlName ?? table.name;
      if (next.length === 0 || next === currentRaw) return false;
      if (!isValidTableName(next)) {
        pushNotice('error', 'sqlWorkspace.import.invalidName');
        return false;
      }
      const schema = table.schemaName ?? 'main';
      const collides = tables.some(
        (other) =>
          other.name !== table.name &&
          (other.schemaName ?? 'main') === schema &&
          (other.sqlName ?? other.name).toLowerCase() === next.toLowerCase()
      );
      if (collides) {
        pushNotice('error', 'sqlWorkspace.import.nameTaken');
        return false;
      }
      if (openedLocalTableNameRef.current?.toLowerCase() === key && !canLeaveTable()) return false;

      setDropTarget((prev) =>
        prev && prev.name.toLowerCase() === key && !droppingRef.current ? null : prev
      );
      markTableBusy(key);
      try {
        const ref = quoteSqlTableReference(currentRaw, table.schemaName);
        const ddl =
          table.kind === 'view'
            ? `ALTER VIEW ${ref} RENAME TO ${quoteSqlIdentifier(next)};`
            : `ALTER TABLE ${ref} RENAME TO ${quoteSqlIdentifier(next)};`;
        const outcome = await executeQuery(ddl, { timeoutMs });
        if (outcome.status !== 'success') {
          pushNotice(
            'error',
            'sqlWorkspace.explorer.renameFailed',
            { name: table.name },
            outcome.errorMessage ?? outcome.status
          );
          return false;
        }
        const nextDisplayName = formatDisplayName(table.schemaName, next);
        if (openedLocalTableNameRef.current?.toLowerCase() === key) onCloseOpenedTable();
        useWorkspaceSqlStore.getState().renameTableMetadata(table.name, nextDisplayName);
        pushNotice('success', 'sqlWorkspace.explorer.renamed', {
          from: table.name,
          to: nextDisplayName,
        });
        await Promise.resolve(onSchemaChanged()).catch(() => undefined);
        return true;
      } finally {
        unmarkTableBusy(key);
      }
    },
    [canLeaveTable, markTableBusy, onCloseOpenedTable, onSchemaChanged, pushNotice, tables, timeoutMs, unmarkTableBusy]
  );

  const canRefreshTable = useCallback(
    (table: SqlSchemaTable): boolean => {
      if (table.kind === 'view' || !isMainSchemaName(table.schemaName)) return false;
      return findRecipeCaseInsensitive(copiedTables, table.name) !== undefined;
    },
    [copiedTables]
  );

  const cancelRefreshTable = useCallback((table: SqlSchemaTable): void => {
    refreshAbortControllersRef.current.get(table.name.toLowerCase())?.abort();
  }, []);

  const refreshTable = useCallback(
    async (table: SqlSchemaTable): Promise<void> => {
      if (table.kind === 'view' || !isMainSchemaName(table.schemaName)) return;
      const key = table.name.toLowerCase();
      if (busyTablesRef.current.has(key)) return;
      const recipe = findRecipeCaseInsensitive(
        useWorkspaceSqlStore.getState().copiedTables,
        table.name
      );
      if (!recipe) return;

      const db = sqlDbBridge();
      if (!db) {
        pushNotice('warning', 'sqlWorkspace.connection.missing');
        return;
      }
      if (openedLocalTableNameRef.current?.toLowerCase() === key) {
        if (!canLeaveTable()) return;
        onCloseOpenedTable();
      }

      // Acquire lock synchronously before any await so rapid clicks or Drop/Rename cannot race.
      setDropTarget((prev) =>
        prev && prev.name.toLowerCase() === key && !droppingRef.current ? null : prev
      );
      const controller = new AbortController();
      refreshAbortControllersRef.current.set(key, controller);
      markTableBusy(key);
      refreshingDisplayNamesRef.current.add(table.name);
      setRefreshingTables(new Set(refreshingDisplayNamesRef.current));
      let refreshed = false;
      try {
        try {
          if (useSqlConnectionsStore.getState().catalog === null) {
            await useSqlConnectionsStore.getState().refresh();
          }
          if (controller.signal.aborted) {
            pushNotice('info', 'sqlWorkspace.handoff.copyCancelled');
            return;
          }
          const connection = findConnection(recipe.connectionId);
          if (!connection) {
            pushNotice('warning', 'sqlWorkspace.connection.missing');
            return;
          }
          if (hasMaskedSqlSecret(recipe.sql)) {
            pushNotice('warning', 'sqlWorkspace.connection.maskedSecret');
            return;
          }
          if (
            splitSqlStatements(recipe.sql, connection.engine).length !== 1 ||
            isWriteSqlStatementOn(connection.engine, recipe.sql)
          ) {
            pushNotice('error', 'sqlWorkspace.handoff.copyFailed');
            return;
          }

          const targetRaw = table.sqlName ?? table.name;
          const copied = await copyConnectionResultToLocal({
            db,
            connectionId: connection.id,
            connectionName: connection.name,
            sql: recipe.sql,
            table: targetRaw,
            timeoutMs,
            replace: true,
            signal: controller.signal,
          });
          useWorkspaceSqlStore.getState().setCopiedTable(table.name, recipe);
          if (openedLocalTableNameRef.current?.toLowerCase() === key) onCloseOpenedTable();
          pushNotice(
            copied.truncated ? 'warning' : 'success',
            copied.truncated ? 'sqlWorkspace.handoff.copiedTruncated' : 'sqlWorkspace.explorer.refreshedCopied',
            {
              name: table.name,
              count: copied.rowCount,
              formatted: formatNumber(copied.rowCount, i18n.language),
            }
          );
          refreshed = true;
        } catch (err) {
          const cancelled = err instanceof CopyToLocalError && err.cancelled;
          if (cancelled) pushNotice('info', 'sqlWorkspace.handoff.copyCancelled');
          else if (err instanceof CopyToLocalError && err.value) {
            pushNotice('error', 'sqlWorkspace.handoff.copyBadValue', err.value);
          } else if (err instanceof CopyToLocalError && err.repeated !== undefined) {
            pushNotice('error', 'sqlWorkspace.handoff.copyRepeatedName', { name: err.repeated });
          } else {
            pushNotice(
              'error',
              'sqlWorkspace.handoff.copyFailed',
              undefined,
              err instanceof Error ? err.message : String(err)
            );
          }
        }
        if (refreshed) {
          await Promise.resolve(onSchemaChanged()).catch(() => undefined);
        }
      } finally {
        if (refreshAbortControllersRef.current.get(key) === controller) {
          refreshAbortControllersRef.current.delete(key);
        }
        unmarkTableBusy(key);
        refreshingDisplayNamesRef.current.delete(table.name);
        setRefreshingTables(new Set(refreshingDisplayNamesRef.current));
      }
    },
    [canLeaveTable, i18n.language, markTableBusy, onCloseOpenedTable, onSchemaChanged, pushNotice, timeoutMs, unmarkTableBusy]
  );

  return useMemo(
    () => ({
      dropTarget,
      isDropping,
      refreshingTables,
      busyTables,
      requestDropTable,
      cancelDropTable,
      confirmDropTable,
      renameTable,
      canRefreshTable,
      refreshTable,
      cancelRefreshTable,
      beginTableMutation,
      closeOpenedTableIfMatches,
    }),
    [
      beginTableMutation,
      busyTables,
      canRefreshTable,
      cancelDropTable,
      cancelRefreshTable,
      closeOpenedTableIfMatches,
      confirmDropTable,
      dropTarget,
      isDropping,
      refreshTable,
      refreshingTables,
      renameTable,
      requestDropTable,
    ]
  );
}
