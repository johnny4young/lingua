import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { getBundledAppInfo } from '../../shared/appInfo';
import { formatNumber } from '../i18n/formatNumber';
import { dedupeTableName, isValidTableName, type SqlQueryV1, type SqlResponseV1 } from '../../shared/sqlWorkspace';
import { isWriteSqlStatementOn, splitSqlStatements } from '../../shared/sqlStatements';
import type { SqlRemoteEngine } from '../../shared/sqlConnections';
import { executeSqlInTransaction } from '../runtime/duckdbClient';
import { executeCrossSourceQuery, prepareCrossSourceStatement } from '../runtime/sqlCrossSourceClient';
import { copyConnectionResultToLocal, CopyToLocalError } from '../runtime/sqlCopyToLocal';
import { sqlDbBridge } from '../runtime/sqlRemote';
import { buildColumnProfileQuery, profileableReadSql } from '../runtime/sqlColumnProfile';
import { buildSqlResponseCapsule } from '../runtime/sqlResponseCapsule';
import { exportCapsuleOnDemand } from '../components/Editor/runCapsuleExportLoader';
import { useEditorStore } from '../stores/editorStore';
import { useUIStore } from '../stores/uiStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import { canReplaceMainTable } from '../components/SqlWorkspace/sqlExplorerModel';
import { quoteSqlIdentifier } from '../components/SqlWorkspace/sqlResultFormatters';
import { rowsToPythonSource } from '../components/SqlWorkspace/sqlResultExport';
import type { SqlResultHandoffs } from '../components/SqlWorkspace/SqlExportDialog';
import type { SqlResultSource } from '../components/SqlWorkspace/SqlResultPreview';
import { appPlatform } from '../utils/appPlatform';

/** The connection a result came from and the read that gives all of it, for Copy to Local. */
export interface SqlCopySource {
  connectionId: string;
  connectionName: string;
  /** The editor's statement, or the whole table for one opened from the Explorer. */
  sql: string;
  /** A suggested name for the Local table. */
  name: string;
  /** The connection's engine, which decides whether the statement reads. */
  engine: SqlRemoteEngine;
}

interface HandoffInput {
  response: SqlResponseV1 | null;
  /** Set when the result came from a connection. */
  copySource?: SqlCopySource;
  source: SqlResultSource | undefined;
  /** The query whose run is on screen; absent for a table opened from the Explorer. */
  query: SqlQueryV1 | undefined;
  existingTableNames: ReadonlyArray<string>;
  /** Unqualified base tables in `main` that may be atomically replaced; views stay excluded. */
  replaceableTableNames?: ReadonlyArray<string>;
  timeoutMs: number;
  beginTableMutation?: (tableName: string) => (() => void) | null;
  onCloseMutatedTable?: (tableName: string) => void;
  onTableCreated: () => void;
}

const notice = (
  tone: 'success' | 'warning' | 'error',
  messageKey: string,
  values?: Record<string, string | number>
) => useUIStore.getState().pushStatusNotice({ tone, messageKey, ...(values ? { values } : {}) });

/** The hand-offs under Export full result…: Save as table (Copy to Local for a connection), Send to Python tab, Save as run capsule. */
export function useSqlResultHandoffs({
  response,
  copySource,
  source,
  query,
  existingTableNames,
  replaceableTableNames = [],
  timeoutMs,
  beginTableMutation,
  onCloseMutatedTable,
  onTableCreated,
}: HandoffInput): SqlResultHandoffs {
  const { t, i18n } = useTranslation();
  return useMemo(() => {
    if (response === null || (response.status !== 'success' && response.status !== 'too-large')) {
      return {};
    }
    // CREATE TABLE … AS and the full export re-run the source on Local DuckDB, so it must be one
    // read statement that ran there, not on a saved connection.
    // Offered only where Profile is, so a source near the size cap never re-runs inside a longer statement.
    const readSource =
      response.engine === undefined && source !== undefined && buildColumnProfileQuery(source.sql) !== null
        ? profileableReadSql(source.sql)
        : null;
    // Quoted identifiers may hold line breaks; one would end the Python comment the label sits in.
    const label = (
      source?.origin === 'table'
        ? source.tableName
        : query?.name.trim() || t('sqlWorkspace.queryList.renamePlaceholder')
    ).replace(/[\r\n\u2028\u2029]+/g, ' ');

    const handoffs: SqlResultHandoffs = {
      ...(response.engine !== undefined ? { remote: true as const } : {}),
      onSendToPython: rows => {
        const { source: code, included } = rowsToPythonSource(
          response.columns,
          rows,
          (shown) =>
            t('sqlWorkspace.handoff.pythonHeader', { name: label, shown, total: response.rowCount })
        );
        const id = crypto.randomUUID();
        useEditorStore
          .getState()
          .addTab({ id, name: 'sql_rows.py', language: 'python', content: code });
        // addTab refuses past the Free tab limit and shows the upsell itself.
        if (useEditorStore.getState().tabs.some(tab => tab.id === id)) {
          notice('success', 'sqlWorkspace.handoff.pythonSent', { count: included });
        }
      },
    };

    if (readSource !== null) {
      // An opened Explorer table reads through its 100-row preview, so replacing it with
      // itself would truncate it.
      const localReplaceable =
        source?.origin === 'table'
          ? replaceableTableNames.filter((name) => name.toLowerCase() !== source.tableName.toLowerCase())
          : replaceableTableNames;
      handoffs.fullResult = { sql: readSource, timeoutMs };
      handoffs.saveAsTable = {
        suggestedName: dedupeTableName('result', existingTableNames),
        existingNames: existingTableNames,
        replaceableNames: localReplaceable,
        onSave: async (rawTableName, context) => {
          const tableName = rawTableName.trim();
          if (tableName.length === 0) {
            notice('error', 'sqlWorkspace.import.invalidName');
            return false;
          }
          const replace = context?.replace === true;
          if (replace) {
            if (!canReplaceMainTable(tableName, localReplaceable)) {
              notice('error', 'sqlWorkspace.import.nameTaken');
              return false;
            }
            const releaseMutation = beginTableMutation ? beginTableMutation(tableName) : undefined;
            if (beginTableMutation && !releaseMutation) return false;
            try {
              const prepared = await prepareCrossSourceStatement(readSource, { timeoutMs });
              if (prepared.kind === 'failure') {
                notice('error', 'sqlWorkspace.handoff.tableFailed', {
                  detail: prepared.outcome.errorMessage ?? prepared.outcome.status,
                });
                return false;
              }
              const sourceSql = prepared.kind === 'staged' ? prepared.rewrittenSql : prepared.sql;
              const staging = `__lingua_replace_${crypto.randomUUID().replaceAll('-', '_')}`;
              let outcomes;
              try {
                outcomes = await executeSqlInTransaction(
                  [
                    `CREATE TABLE ${quoteSqlIdentifier(staging)} AS ${sourceSql}`,
                    `DROP TABLE IF EXISTS ${quoteSqlIdentifier(tableName)}`,
                    `ALTER TABLE ${quoteSqlIdentifier(staging)} RENAME TO ${quoteSqlIdentifier(tableName)}`,
                  ],
                  { timeoutMs }
                );
              } finally {
                if (prepared.kind === 'staged') await prepared.cleanup();
              }
              const failed = outcomes.find((entry) => entry.status !== 'success' && entry.status !== 'too-large');
              if (outcomes.length !== 3 || failed !== undefined) {
                notice('error', 'sqlWorkspace.handoff.tableFailed', {
                  detail: failed?.errorMessage ?? failed?.status ?? 'transaction-aborted',
                });
                return false;
              }
              onCloseMutatedTable?.(tableName);
              useWorkspaceSqlStore.getState().clearTableMetadata(tableName);
              notice('success', 'sqlWorkspace.handoff.tableReplaced', { name: tableName });
              onTableCreated();
              return true;
            } finally {
              releaseMutation?.();
            }
          }
          const prepared = await prepareCrossSourceStatement(readSource, { timeoutMs });
          if (prepared.kind === 'failure') {
            notice('error', 'sqlWorkspace.handoff.tableFailed', {
              detail: prepared.outcome.errorMessage ?? prepared.outcome.status,
            });
            return false;
          }
          const sourceSql = prepared.kind === 'staged' ? prepared.rewrittenSql : prepared.sql;
          let outcome;
          try {
            outcome = await executeCrossSourceQuery(
              `CREATE TABLE ${quoteSqlIdentifier(tableName)} AS ${sourceSql};`,
              { timeoutMs }
            );
          } finally {
            if (prepared.kind === 'staged') await prepared.cleanup();
          }
          if (outcome.status !== 'success') {
            notice('error', 'sqlWorkspace.handoff.tableFailed', {
              detail: outcome.errorMessage ?? outcome.status,
            });
            return false;
          }
          notice('success', 'sqlWorkspace.handoff.tableCreated', { name: tableName });
          onTableCreated();
          return true;
        },
      };
    }

    // Copy to Local runs the read again on its connection and fills a new Local table.
    const db = sqlDbBridge();
    const copySql = copySource?.sql.trim().replace(/;\s*$/, '');
    if (response.engine !== undefined && copySource && copySql && db && splitSqlStatements(copySql, copySource.engine).length === 1 && !isWriteSqlStatementOn(copySource.engine, copySql)) {
      handoffs.saveAsTable = {
        copy: true,
        suggestedName: dedupeTableName(isValidTableName(copySource.name) ? copySource.name : 'result', existingTableNames),
        existingNames: existingTableNames,
        replaceableNames: replaceableTableNames,
        onSave: async (rawTableName, context) => {
          const tableName = rawTableName.trim();
          if (tableName.length === 0) {
            notice('error', 'sqlWorkspace.import.invalidName');
            return false;
          }
          const replace = context?.replace === true;
          if (replace && !canReplaceMainTable(tableName, replaceableTableNames)) {
            notice('error', 'sqlWorkspace.import.nameTaken');
            return false;
          }
          const releaseMutation =
            replace && beginTableMutation ? beginTableMutation(tableName) : undefined;
          if (replace && beginTableMutation && !releaseMutation) return false;
          try {
            const copied = await copyConnectionResultToLocal({
              db,
              connectionId: copySource.connectionId,
              connectionName: copySource.connectionName,
              sql: copySql,
              table: tableName,
              timeoutMs,
              ...(replace ? { replace: true } : {}),
              ...(context?.signal ? { signal: context.signal } : {}),
              ...(context?.onProgress ? { onProgress: context.onProgress } : {}),
            });
            if (replace) onCloseMutatedTable?.(tableName);
            useWorkspaceSqlStore.getState().setCopiedTable(tableName, {
              connectionId: copySource.connectionId,
              sql: copySql,
            });
            notice(copied.truncated ? 'warning' : 'success', copied.truncated ? 'sqlWorkspace.handoff.copiedTruncated' : replace ? 'sqlWorkspace.handoff.copiedReplaced' : 'sqlWorkspace.handoff.copied', {
              name: tableName,
              count: copied.rowCount,
              formatted: formatNumber(copied.rowCount, i18n.language),
            });
            onTableCreated();
            return true;
          } catch (err) {
            const cancelled = err instanceof CopyToLocalError && err.cancelled;
            if (cancelled) useUIStore.getState().pushStatusNotice({ tone: 'info', messageKey: 'sqlWorkspace.handoff.copyCancelled' });
            else if (err instanceof CopyToLocalError && err.value) notice('error', 'sqlWorkspace.handoff.copyBadValue', err.value);
            else if (err instanceof CopyToLocalError && err.repeated !== undefined) notice('error', 'sqlWorkspace.handoff.copyRepeatedName', { name: err.repeated });
            else useUIStore.getState().pushStatusNotice({ tone: 'error', messageKey: 'sqlWorkspace.handoff.copyFailed', detail: err instanceof Error ? err.message : String(err) });
            return false;
          } finally {
            releaseMutation?.();
          }
        },
      };
    }

    if (source !== undefined) {
      handoffs.onSaveCapsule = () => {
        const now = new Date().toISOString();
        const capsuleQuery: SqlQueryV1 = query
          ? { ...query, query: source.sql }
          : {
              version: 1,
              id: crypto.randomUUID(),
              name: label,
              query: source.sql,
              createdAt: now,
              updatedAt: now,
            };
        void buildSqlResponseCapsule({
          appVersion: getBundledAppInfo().version,
          query: capsuleQuery,
          response,
          platform: appPlatform(),
        }).then(exportCapsuleOnDemand, () => notice('warning', 'results.actions.exportCapsule.loadFailed'));
      };
    }
    return handoffs;
  }, [
    response,
    copySource,
    source,
    query,
    existingTableNames,
    replaceableTableNames,
    timeoutMs,
    beginTableMutation,
    onCloseMutatedTable,
    onTableCreated,
    t,
    i18n.language,
  ]);
}
