/**
 * Root of the SQL workspace tab. Local (DuckDB) is the connection in the
 * bar on top; below it the Explorer (or its 44 px rail, Cmd/Ctrl+B) sits
 * beside the query tabs and editor, with the results under the editor.
 * Below 640 px the Explorer is the rail and opens as a drawer (SqlExplorerLayout).
 *
 * Runs go through `useSqlRunner`; query tabs share the Free tab budget
 * (`admitSqlQueryTab`). A single DuckDB engine is shared per session;
 * connections open per call.
 */

import { X } from 'lucide-react';
import { Group, Panel, useDefaultLayout } from 'react-resizable-panels';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useWorkspaceSqlStore } from '../../stores/workspaceSqlStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { ProjectLinguaSyncButtons } from '../ui/ProjectLinguaSyncButtons';
import type { SqlQueryV1, SqlResponseV1 } from '../../../shared/sqlWorkspace';
import { useSqlImportFileRequest, useSqlQueryRequest, useSqlSampleRequest } from './pendingSqlSample';
import { splitSqlStatements } from '../../../shared/sqlStatements';
import { profileSqlQuery } from '../../runtime/sqlColumnProfile';
import { trackSqlProfileOpened } from '../../hooks/sqlWorkspaceTelemetry';
import { useEffectiveTier } from '../../hooks/useEntitlement';
import { moreRowsKey, sessionRunSources, useSqlRunner } from '../../hooks/useSqlRunner';
import { useSqlTablePreview } from '../../hooks/useSqlTablePreview';
import { useSqlQueryTabActions } from '../../hooks/useSqlQueryTabActions';
import { useSqlImport } from '../../hooks/useSqlImport';
import { useSqlLocalCatalog } from '../../hooks/useSqlLocalCatalog';
import { useSqlTableLifecycle } from '../../hooks/useSqlTableLifecycle';
import { useSqlResultHandoffs, type SqlCopySource } from '../../hooks/useSqlResultHandoffs';
import type { SqlImportSource } from '../../hooks/sqlWorkspaceTelemetry';
import { SqlEmptyState } from './SqlEmptyState';
import { SqlQueryList } from './SqlQueryList';
import { SqlQueryEditor } from './SqlQueryEditor';
import { SqlInstantPreview } from './SqlInstantPreview';
import { saveSqlSnippet } from './sqlSnippet';
import { useInstantPreviewActive, useInstantSqlChannel } from './instantSqlChannel';
import { SqlResultPreview, type SqlResultSource } from './SqlResultPreview';
import { AskSqlButton } from './AskSqlButton';
import { SqlStarterPrompts } from './SqlStarterPrompts';
import { SqlExplorer, type SqlExplorerSection } from './SqlExplorer';
import { SqlExplorerLayout } from './SqlExplorerLayout';
import { toggleSqlExplorer, useSqlExplorerDrawerStore } from '../../stores/sqlExplorerDrawerStore';
import { ResizeHandle } from '../ui/ResizeHandle';
import { SqlConnectionPicker } from './SqlConnectionPicker';
import { CommandBarSlot } from '../Chrome/CommandBarSlot';
import { SqlImportButton } from './SqlImportButton';
import { SqlQueryTabs } from './SqlQueryTabs';
import { connectionContextLabel, toneOf } from './sqlConnectionStyle';
import { SqlSaveQueryPopover } from './SqlSaveQueryPopover';
import { SqlHistorySection } from './SqlHistorySection';
import { lastDurationByQuery } from './sqlLatency';
import { SqlPlanView } from './SqlPlanView';
import { SqlResultTabs, SqlRunMessages, SqlStuckQueryBand } from './SqlRunOutput';
import { SqlProdBanner } from './SqlConnectionDialogs';
import { SqlWorkspaceOverlays } from './SqlWorkspaceOverlays';
import { useSqlRemoteCatalogStore } from '../../stores/sqlRemoteCatalogStore';
import { findConnection, useSqlConnectionsStore } from '../../stores/sqlConnectionsStore';
import { quoteSqlTableReference } from '../../../shared/sqlQuote';
import { useSqlRowEdits } from '../../hooks/useSqlRowEdits';
import { useSqlConnectionObjects, type SqlObjectView } from '../../hooks/useSqlConnectionObjects';
import { sqlDialect } from '../../../shared/sqlDialect';

export interface SqlWorkspacePanelProps {
  /**
   * The stable workspace tab id. The SQL surface is one collection tab, so
   * the panel binds to the store's `activeQueryId`, not to this id.
   */
  tabId?: string;
}

export function SqlWorkspacePanel(_props: SqlWorkspacePanelProps = {}) {
  const { t } = useTranslation();
  const tier = useEffectiveTier();
  const mainLayout = useDefaultLayout({
    id: 'lingua-sql-workspace-editor-results-layout',
    panelIds: ['sql-editor-pane', 'sql-results-pane'],
    storage: localStorage,
  });
  const queries = useWorkspaceSqlStore((state) => state.queries);
  const activeQueryId = useWorkspaceSqlStore((state) => state.activeQueryId);
  const openQueryIds = useWorkspaceSqlStore((state) => state.openQueryIds);
  const history = useWorkspaceSqlStore((state) => state.history);
  const lastDurations = useMemo(() => lastDurationByQuery(history), [history]);

  // The editor is never blank while a query tab is open.
  useEffect(() => {
    const store = useWorkspaceSqlStore.getState();
    if (store.activeQueryId !== null && store.openQueryIds.includes(store.activeQueryId)) return;
    const first = store.openQueryIds[0];
    if (first) store.setActiveQuery(first);
    else if (store.activeQueryId !== null) store.setActiveQuery(null);
  }, [openQueryIds, activeQueryId]);
  const responsesByQueryId = useWorkspaceSqlStore((state) => state.responsesByQueryId);
  const rowDisplayLimit = useSettingsStore((state) => state.sqlWorkspaceRowDisplayLimit);
  const queryTimeoutMs = useSettingsStore((state) => state.sqlWorkspaceQueryTimeoutMs);
  const instantEnabled = useSettingsStore((state) => state.sqlWorkspaceInstantPreview);

  const [explorerFilter, setExplorerFilter] = useState('');
  const [explorerSection, setExplorerSection] = useState<SqlExplorerSection>('split');
  const [collapsedInstantQueryIds, setCollapsedInstantQueryIds] = useState<ReadonlySet<string>>(new Set());
  const [dismissedRemoteHintConnIds, setDismissedRemoteHintConnIds] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!instantEnabled) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset per-query collapse overrides when Instant SQL is turned off globally so re-enabling starts expanded.
      setCollapsedInstantQueryIds(new Set());
    }
  }, [instantEnabled]);
  const [selectedResponseIndex, setSelectedResponseIndex] = useState(0);
  // The nonce makes the editor append even when the text repeats.
  const [insertSignal, setInsertSignal] = useState<{ text: string; nonce: number } | null>(null);
  const [predicateSignal, setPredicateSignal] = useState<{ text: string; nonce: number; raw?: boolean } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  // A connection's object in the results area, and the connection whose catalog waits for a password.
  const [objectView, setObjectView] = useState<SqlObjectView | null>(null);
  const editorPaneRef = useRef<HTMLDivElement | null>(null);

  const invalidateForeignKeysRef = useRef<() => void>(() => {});
  const createSampleQueryRef = useRef<(sql: string, name: string, connectionId?: string | null) => void>(() => {});
  const localCatalog = useSqlLocalCatalog({
    queryTimeoutMs,
    onInvalidateForeignKeys: useCallback(() => invalidateForeignKeysRef.current(), []),
    onCreateSampleQuery: useCallback(
      (sql: string, name: string, connectionId?: string | null) =>
        createSampleQueryRef.current(sql, name, connectionId),
      []
    ),
  });
  const {
    storageMode,
    storageRequestedMode,
    storageUsageLabel,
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
  } = localCatalog;

  // Set below, once the staged edits exist; they depend on the table preview.
  const confirmLeaveRef = useRef<() => boolean>(() => true);
  const canLeaveTable = useCallback(() => confirmLeaveRef.current(), []);
  const tables = useSqlTablePreview(queryTimeoutMs, schemaTables, canLeaveTable);
  const { preview: tablePreview, show: showTablePreview } = tables;
  // After a commit the table is read again, from the same SQL, so its rows show what the database holds.
  const rowEdits = useSqlRowEdits(tablePreview, (shown) => {
    const engine = shown.connectionId ? findConnection(shown.connectionId)?.engine : undefined;
    return tables.read(shown.table, shown.sql, shown.back, shown.connectionId && engine ? { connectionId: shown.connectionId, engine } : undefined);
  });
  useLayoutEffect(() => {
    invalidateForeignKeysRef.current = tables.invalidate;
    confirmLeaveRef.current = rowEdits.confirmLeave;
  }, [invalidateForeignKeysRef, tables.invalidate, rowEdits.confirmLeave]);

  const activeQuery: SqlQueryV1 | undefined = useMemo(
    () => queries.find((q) => q.id === activeQueryId),
    [queries, activeQueryId]
  );
  const openQueries = useMemo(
    () =>
      openQueryIds
        .map((id) => queries.find((q) => q.id === id))
        .filter((q): q is SqlQueryV1 => q !== undefined),
    [openQueryIds, queries]
  );
  const folders = useMemo(
    () => [...new Set(queries.flatMap((q) => (q.folder !== undefined ? [q.folder] : [])))].sort(),
    [queries]
  );
  const activeResponses: ReadonlyArray<SqlResponseV1> = activeQuery
    ? (responsesByQueryId[activeQuery.id] ?? [])
    : [];
  // Clamped so a shrinking history never points past the end.
  const safeResponseIndex =
    activeResponses.length === 0 ? 0 : Math.min(selectedResponseIndex, activeResponses.length - 1);
  const activeResponse: SqlResponseV1 | null = activeResponses[safeResponseIndex] ?? null;
  const profileSource =
    activeQuery !== undefined && activeResponse !== null && safeResponseIndex === 0
      ? sessionRunSources.get(activeQuery.id)
      : undefined;
  const editorSource =
    profileSource !== undefined && profileSource.recordedAt === activeResponse?.recordedAt ? profileSource : undefined;
  const editorSourceSql = editorSource?.query;

  const shownResponse = tablePreview?.response ?? activeResponse;
  const resultSource = useMemo<SqlResultSource | undefined>(() => {
    if (tablePreview) {
      return {
        origin: 'table',
        sql: tablePreview.sql,
        tableName: tablePreview.table.name,
        ...(tablePreview.back ? { backTo: tablePreview.back.table.name } : {}),
      };
    }
    return editorSourceSql !== undefined ? { origin: 'editor', sql: editorSourceSql } : undefined;
  }, [tablePreview, editorSourceSql]);

  const resetView = useCallback(() => {
    setSelectedResponseIndex(0);
    setObjectView(null);
    showTablePreview(null);
  }, [showTablePreview]);
  const tabActions = useSqlQueryTabActions(resetView, canLeaveTable);
  const { create: handleCreate, select: handleSelect, saveDialog } = tabActions;
  createSampleQueryRef.current = handleCreate;

  const handleEditInEditor = useCallback(
    (sql: string) => {
      if (!canLeaveTable()) return;
      const previewConnectionId = tablePreview?.connectionId;
      showTablePreview(null);
      if (useWorkspaceSqlStore.getState().activeQueryId === null) {
        handleCreate(sql, '', previewConnectionId ?? null);
        return;
      }
      setInsertSignal((prev) => ({ text: sql, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [canLeaveTable, handleCreate, showTablePreview, tablePreview?.connectionId]
  );

  const handleSelectResponse = useCallback((index: number) => {
    setSelectedResponseIndex(index);
  }, []);

  // Patch the query the editor names, not a closed-over one that may have switched mid-debounce.
  const handlePatch = useCallback((queryId: string, patch: Partial<SqlQueryV1>) => {
    useWorkspaceSqlStore.getState().updateQuery(queryId, patch);
  }, []);

  const handleBeforeRun = useCallback(() => {
    showTablePreview(null);
    setObjectView(null);
    setSelectedResponseIndex(0);
  }, [showTablePreview]);
  const handleSchemaChanged = useCallback((connectionId?: string) => {
    if (connectionId) useSqlRemoteCatalogStore.getState().refresh(connectionId);
    else refreshTablesRef.current();
  }, []);
  const runner = useSqlRunner({
    timeoutMs: queryTimeoutMs,
    onBeforeRun: handleBeforeRun,
    canStartRun: canLeaveTable,
    onSchemaChanged: handleSchemaChanged,
  });
  const runWhole = useCallback(
    (query: SqlQueryV1) => {
      const engine = findConnection(query.connectionId)?.engine;
      void runner.run({
        query,
        mode: 'all',
        statements: splitSqlStatements(query.query, engine).map((statement) => statement.text),
      });
    },
    [runner]
  );

  // A profile is secondary exploration, not a run: no response, history or ledger entry.
  const markEngineStuck = runner.markStuck;
  const handleProfileQuery = useCallback(
    async (query: string, signal?: AbortSignal) => {
      trackSqlProfileOpened();
      const outcome = await profileSqlQuery(query, {
        timeoutMs: queryTimeoutMs,
        ...(signal ? { signal } : {}),
      });
      if ('stillRunning' in outcome && outcome.stillRunning) markEngineStuck();
      return outcome;
    },
    [markEngineStuck, queryTimeoutMs]
  );

  // Apply-&-re-run: run the fresh store object, not the closed-over query.
  const handleApplyFix = useCallback(
    (sql: string) => {
      const store = useWorkspaceSqlStore.getState();
      const id = store.activeQueryId;
      if (id === null) return;
      store.updateQuery(id, { query: sql });
      const updated = useWorkspaceSqlStore.getState().queries.find((q) => q.id === id);
      if (updated) runWhole(updated);
    },
    [runWhole]
  );

  const tableLifecycle = useSqlTableLifecycle({
    tables: schemaTables,
    openedLocalTableName:
      tablePreview && tablePreview.connectionId === undefined ? tablePreview.table.name : null,
    timeoutMs: queryTimeoutMs,
    canLeaveTable,
    onCloseOpenedTable: () => showTablePreview(null),
    onSchemaChanged: () => refreshTablesRef.current(),
  });
  const sqlImport = useSqlImport({
    existingTableNames,
    tables: schemaTables,
    beginTableMutation: tableLifecycle.beginTableMutation,
    onCloseMutatedTable: tableLifecycle.closeOpenedTableIfMatches,
    onImported: ({ tableName, format, created }) => {
      if (created) useWorkspaceSqlStore.getState().setTableSource(tableName, format);
      else useWorkspaceSqlStore.getState().clearCopiedTable(tableName);
      void handleRefreshTables();
    },
  });
  const importBusy = sqlImport.isPreviewing || sqlImport.isImporting || sqlImport.modal !== null;

  const handleStartImport = useCallback(
    (file: File, source: SqlImportSource) => {
      void sqlImport.startImport(file, source);
    },
    [sqlImport]
  );
  const handleStartImports = useCallback(
    (files: ReadonlyArray<File>, source: SqlImportSource) => {
      void sqlImport.startImports(files, source);
    },
    [sqlImport]
  );
  const handleDroppedImport = useCallback((file: File) => handleStartImport(file, 'drop'), [handleStartImport]);
  const handleDroppedImports = useCallback(
    (files: ReadonlyArray<File>) => handleStartImports(files, 'drop'),
    [handleStartImports]
  );
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const handlePickImport = useCallback(() => importInputRef.current?.click(), []);

  const connectionCatalog = useSqlConnectionsStore((state) => state.catalog);
  // A connection's result copies to Local: a whole Explorer table, or the editor's statement.
  const copySource = useMemo<SqlCopySource | undefined>(() => {
    // The connection the shown result came from, not the one the bar points at now.
    const connectionId = tablePreview ? tablePreview.connectionId : editorSource?.connectionId;
    const connection = connectionId
      ? (connectionCatalog?.connections.find((entry) => entry.id === connectionId) ??
        connectionCatalog?.adhoc.find((entry) => entry.id === connectionId))
      : undefined;
    if (!connectionId || !connection) return undefined;
    if (tablePreview) {
      const table = tablePreview.table;
      return {
        connectionId,
        connectionName: connection.name,
        sql: `SELECT * FROM ${quoteSqlTableReference(table.sqlName ?? table.name, table.schemaName, connection.engine)}`,
        name: table.sqlName ?? table.name,
        engine: connection.engine,
      };
    }
    return editorSourceSql !== undefined ? { connectionId, connectionName: connection.name, sql: editorSourceSql, name: 'result', engine: connection.engine } : undefined;
  }, [tablePreview, editorSource?.connectionId, editorSourceSql, connectionCatalog]);

  const handoffs = useSqlResultHandoffs({
    response: shownResponse,
    copySource,
    source: safeResponseIndex === 0 || tablePreview ? resultSource : undefined,
    query: tablePreview ? undefined : activeQuery,
    existingTableNames,
    replaceableTableNames,
    timeoutMs: queryTimeoutMs,
    beginTableMutation: tableLifecycle.beginTableMutation,
    onCloseMutatedTable: tableLifecycle.closeOpenedTableIfMatches,
    onTableCreated: () => refreshTablesRef.current(),
  });

  // Stash the query in the snippet library; `addSnippet` enforces the Free ceiling.
  const handleSaveSnippet = useCallback(
    (query: SqlQueryV1) => {
      saveSqlSnippet(query.query, query.name);
    },
    []
  );

  // Whatever the compact drawer opened, a query, a table or an object, it steps aside for it.
  useEffect(() => useSqlExplorerDrawerStore.getState().setOpen(false), [activeQueryId, tablePreview, objectView]);

  const remote = useSqlConnectionObjects({
    activeQuery,
    objectView,
    setObjectView,
    tables,
    localTables: schemaTables,
    queries,
    explorerFilter,
    createQuery: handleCreate,
    selectQuery: handleSelect,
    insertAtCursor: (text) => setPredicateSignal((prev) => ({ text, raw: true, nonce: (prev?.nonce ?? 0) + 1 })),
    insertSql: handleEditInEditor,
    canLeave: canLeaveTable,
  });
  const { activeConnection } = remote;
  useSqlSampleRequest(catalogLoaded, activeConnection ? null : handleTrySample);
  // Same gates as an Explorer drop: never over an open preview, a running import, or a remote tree.
  useSqlImportFileRequest(
    handleDroppedImport,
    importBusy ? 'busy' : remote.renderRemoteTree ? 'remote' : null,
    !activeQuery?.connectionId || remote.catalogSettled,
    handleDroppedImports
  );
  const handleSeedLocalQuery = useCallback(
    (sql: string) => handleCreate(sql, '', null),
    [handleCreate]
  );
  useSqlQueryRequest(handleSeedLocalQuery);
  const instantSql = useInstantSqlChannel(!activeConnection);
  const instantPreviewActive = useInstantPreviewActive(instantSql, activeQuery?.id);

  // Stays mounted while the explorer is folded: the rail's Import clicks its input.
  const importButton = (inputOnly: boolean) => (
    <SqlImportButton
      inputRef={importInputRef}
      isBusy={importBusy}
      isPreviewing={sqlImport.isPreviewing}
      onImportFile={(file) => handleStartImport(file, 'picker')}
      onImportFiles={(files) => handleStartImports(files, 'picker')}
      inputOnly={inputOnly}
    />
  );

  const explorer = (
    <SqlExplorer
      catalog={explorerCatalog}
      isLoading={activeConnection ? remote.loading : isLoadingTables}
      hasLoaded={catalogLoaded}
      onRefresh={() => (activeConnection ? remote.refreshCatalog() : void handleRefreshTables())}
      onOpenTable={(table) => void tables.open(table)}
      openedTableName={tablePreview?.table.name ?? null}
      onFold={toggleSqlExplorer}
      onImportFile={handleStartImport}
      onImportFiles={handleStartImports}
      isImportBusy={importBusy}
      onDropTable={tableLifecycle.requestDropTable}
      onRenameTable={tableLifecycle.renameTable}
      canRefreshTable={tableLifecycle.canRefreshTable}
      onRefreshTable={(table) => void tableLifecycle.refreshTable(table)}
      onCancelRefreshTable={tableLifecycle.cancelRefreshTable}
      refreshingTables={tableLifecycle.refreshingTables}
      busyTables={tableLifecycle.busyTables}
      onTrySample={() => void handleTrySample()}
      isCreatingSample={isCreatingSample}
      storageMode={storageMode}
      persistRequested={storageRequestedMode === 'opfs'}
      storageUsageLabel={storageUsageLabel}
      filter={explorerFilter}
      onFilterChange={setExplorerFilter}
      section={explorerSection}
      onSectionChange={setExplorerSection}
      {...(localCatalog.folderMount ? { folderMount: localCatalog.folderMount } : {})}
      {...(remote.renderRemoteTree ? { renderRemoteTree: remote.renderRemoteTree } : {})}
      footer={<><ProjectLinguaSyncButtons surface="sql" className="flex items-center gap-1 border-b border-border-subtle px-2 py-1.5" />{importButton(false)}</>}
    >
      <SqlQueryList
        queries={queries}
        activeQueryId={activeQueryId}
        onSelect={(id) => {
          // Choosing the query already on screen changes no state the effect above watches.
          useSqlExplorerDrawerStore.getState().setOpen(false);
          handleSelect(id);
        }}
        onCreate={() => handleCreate()}
        onRename={tabActions.rename}
        onDelete={tabActions.remove}
        onDuplicate={tabActions.duplicate}
        filter={explorerFilter}
        connectionLabel={remote.connectionLabel}
        lastDurations={lastDurations}
      />
      <SqlHistorySection
        entries={history}
        {...(activeConnection ? { connectionId: activeConnection.id } : {})}
        connectionLabel={activeConnection?.name ?? t('sqlWorkspace.connection.localName')}
        open={historyOpen}
        bounded={explorerSection === 'split'}
        onToggle={() => setHistoryOpen((open) => !open)}
        onOpenEntry={tabActions.openHistoryEntry}
        onClear={() => useWorkspaceSqlStore.getState().clearSqlHistory(activeConnection?.id ?? null)}
      />
    </SqlExplorer>
  );

  const emptyState = (
    <SqlEmptyState
      onCreate={() => handleCreate()}
      onImportFile={(file) => handleStartImport(file, 'picker')}
      onImportFiles={(files) => handleStartImports(files, 'picker')}
      onTrySample={() => void handleTrySample()}
      isCreatingSample={isCreatingSample}
    />
  );

  const runSet = runner.runSet?.queryId === activeQuery?.id ? runner.runSet : null;
  const plan = runner.plan?.queryId === activeQuery?.id ? runner.plan : null;
  const lastResult = runSet ? runSet.results.length - 1 : 0;
  const view = runner.view ?? { kind: 'result' as const, index: lastResult };
  const showResultTabs = !tablePreview && !objectView && (runSet !== null || plan !== null);
  const runSetResponse =
    !tablePreview && runSet && view.kind === 'result' && view.index < lastResult
      ? runSet.results[view.index]?.response
      : undefined;
  const isExecuting = activeQuery !== undefined && runner.runningQueryId === activeQuery.id;
  // Load more continues the open stream of the newest run of this query only.
  const moreKey = activeQuery && activeResponse ? moreRowsKey(activeQuery.id, activeResponse.recordedAt) : null;
  const more =
    !tablePreview && !runSetResponse && safeResponseIndex === 0 && runner.more && runner.more.key === moreKey
      ? { rows: runner.more.rows, canRead: !runner.more.done, complete: runner.more.complete, loading: runner.more.loading }
      : undefined;
  const handleLoadMore = () => {
    if (moreKey && activeResponse) {
      void runner.loadMore(moreKey, rowDisplayLimit, activeResponse.rows.length, activeResponse.columns.length);
    }
  };
  const handleInsertPredicate = (predicate: string) => setPredicateSignal((prev) => ({ text: predicate, nonce: (prev?.nonce ?? 0) + 1 }));
  const activeQueryInstantCollapsed =
    activeQuery !== undefined && collapsedInstantQueryIds.has(activeQuery.id);
  const setActiveQueryInstantCollapsed = useCallback(
    (collapsed: boolean) => {
      if (!activeQuery) return;
      setCollapsedInstantQueryIds((prev) => {
        const next = new Set(prev);
        if (collapsed) next.add(activeQuery.id);
        else next.delete(activeQuery.id);
        return next;
      });
    },
    [activeQuery]
  );
  const hasEmptyResult =
    (runSetResponse ?? shownResponse) === null &&
    !isExecuting &&
    !tablePreview &&
    !objectView &&
    !showResultTabs;
  const instantReplacesEmptyResult =
    hasEmptyResult && Boolean(instantSql && activeQuery && instantPreviewActive && !activeQueryInstantCollapsed);

  const runBody =
    showResultTabs && view.kind === 'plan' && plan ? (
      <SqlPlanView result={plan} />
    ) : showResultTabs && view.kind === 'messages' && runSet ? (
      <SqlRunMessages runSet={runSet} />
    ) : (
      <SqlResultPreview
        key={tablePreview ? `table:${tablePreview.table.name}` : (activeQuery?.id ?? 'none')}
        response={runSetResponse ?? shownResponse}
        isExecuting={isExecuting}
        rowDisplayLimit={rowDisplayLimit}
        responses={tablePreview || runSetResponse ? undefined : activeResponses}
        selectedResponseIndex={tablePreview ? 0 : safeResponseIndex}
        onSelectResponse={handleSelectResponse}
        querySource={tablePreview || runSetResponse ? undefined : activeQuery?.query}
        profileQuerySource={tablePreview ? tablePreview.sql : editorSourceSql}
        onApplyFix={handleApplyFix}
        onProfileQuery={handleProfileQuery}
        canRun={activeQuery !== undefined && runner.runningQueryId === null}
        compactEmpty={instantReplacesEmptyResult}
        onRun={activeQuery ? () => runWhole(activeQuery) : undefined}
        onSaveSnippet={activeQuery && !tablePreview ? () => handleSaveSnippet(activeQuery) : undefined}
        {...(resultSource !== undefined && !runSetResponse ? { source: resultSource } : {})}
        onEditInEditor={handleEditInEditor}
        {...(tablePreview?.back ? { onBack: () => canLeaveTable() && showTablePreview(tablePreview.back!) } : {})}
        handoffs={handoffs}
        {...(more ? { more, onLoadMore: handleLoadMore } : {})}
        {...(tablePreview && tables.foreignKeys ? { foreignKeys: tables.foreignKeys } : {})}
        {...(activeQuery ? { onInsertPredicate: handleInsertPredicate } : {})}
        {...((tablePreview || (!runSetResponse && safeResponseIndex === 0)) ? { onApplySql: handleEditInEditor } : {})}
        {...(tablePreview?.edit ? { rowEdits } : {})}
        {...(activeQuery ? { snippetLabel: activeQuery.name } : {})}
        statementPosition={tablePreview ? undefined : runSet && view.kind === 'result' && (runSetResponse || safeResponseIndex === 0) ? { index: view.index + 1, total: runSet.results.length + runSet.notRun.length } : editorSource?.position}
      />
    );

  const resultBody = remote.renderObjectDetail(runBody);

  const showRemoteInstantHint = Boolean(
    activeConnection &&
      activeQuery &&
      instantEnabled &&
      hasEmptyResult &&
      !dismissedRemoteHintConnIds.has(activeConnection.id)
  );

  const editorPane = activeQuery ? (
    <div ref={editorPaneRef} className="relative flex h-full min-h-0 flex-col">
      <SqlQueryEditor
        query={activeQuery}
        onPatch={handlePatch}
        onRun={(request) => void runner.run(request)}
        onCancel={runner.cancel}
        onSave={tabActions.save}
        isExecuting={isExecuting}
        isBusy={runner.runningQueryId !== null && !isExecuting}
        tables={remote.editorTables}
        hideRemoteInstantBadge={showRemoteInstantHint}
        {...(activeConnection
          ? { engine: activeConnection.engine, functions: remote.functions }
          : localCatalog.catalog.functions
            ? { functions: localCatalog.catalog.functions }
            : {})}
        {...(insertSignal !== null ? { insertSignal } : {})}
        {...(predicateSignal !== null ? { predicateSignal } : {})}
        {...(instantSql ? { instantSql } : {})}
        headerExtra={(iconOnly) => (
          <AskSqlButton
            iconOnly={iconOnly}
            tables={remote.editorTables}
            {...(activeConnection ? { dialect: sqlDialect(activeConnection.engine).label } : {})}
            // Insert-only: generated SQL lands in the editor for review, never auto-runs.
            onInsert={(sql) => handlePatch(activeQuery.id, { query: sql })}
          />
        )}
      />
      {activeQuery.query.trim() === '' ? <SqlStarterPrompts tables={remote.editorTables} /> : null}
      {saveDialog !== null && saveDialog.queryId === activeQuery.id ? (
        <SqlSaveQueryPopover
          key={`${activeQuery.id}:${saveDialog.mode}`}
          anchor={editorPaneRef}
          mode={saveDialog.mode}
          initialName={
            saveDialog.mode === 'saveAs'
              ? t('sqlWorkspace.queryList.duplicateName', { name: activeQuery.name })
              : activeQuery.name
          }
          {...(activeQuery.folder !== undefined ? { initialFolder: activeQuery.folder } : {})}
          folders={folders}
          onSave={tabActions.confirmSave}
          onCancel={tabActions.cancelSave}
          {...(activeConnection ? { connectionLabel: connectionContextLabel(activeConnection) } : {})}
        />
      ) : null}
    </div>
  ) : (
    emptyState
  );

  // With nothing to edit or show, the empty state gets the whole area instead of a split.
  const split = !activeQuery && !tablePreview && !objectView ? (
    emptyState
  ) : (
    <Group
      orientation="vertical"
      defaultLayout={mainLayout.defaultLayout}
      onLayoutChanged={mainLayout.onLayoutChanged}
      resizeTargetMinimumSize={{ coarse: 24, fine: 24 }}
      className="h-full min-h-0"
    >
      <Panel id="sql-editor-pane" defaultSize="40%" minSize={96}>
        {editorPane}
      </Panel>
      <ResizeHandle orientation="horizontal" />
      <Panel id="sql-results-pane" defaultSize="60%" minSize={140}>
        {/* A short pane scrolls as a whole, so the preview keeps its rows and the results stay in reach. */}
        <div className="flex h-full min-h-0 flex-col overflow-y-auto">
          {runner.stuck ? (
            <SqlStuckQueryBand onRestart={() => void runner.restartEngine()} isRestarting={runner.isRestarting} />
          ) : null}
          {showRemoteInstantHint && activeConnection ? (
            <div
              role="status"
              data-testid="sql-instant-remote-hint"
              className="flex items-center justify-between gap-2 border-b border-border-subtle bg-bg-panel px-3 py-1.5 text-caption text-fg-muted"
            >
              <span>{t('sqlWorkspace.instant.remoteNotice', { connection: activeConnection.name })}</span>
              <button
                type="button"
                data-testid="sql-instant-remote-hint-dismiss"
                aria-label={t('sqlWorkspace.instant.dismissNotice')}
                title={t('sqlWorkspace.instant.dismissNotice')}
                onClick={() =>
                  setDismissedRemoteHintConnIds((prev) => new Set(prev).add(activeConnection.id))
                }
                className="focus-ring inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-subtle hover:bg-bg-panel-alt hover:text-fg-base"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          ) : null}
          {instantSql && activeQuery && !tablePreview && !objectView ? (
            <SqlInstantPreview
              key={activeQuery.id}
              channel={instantSql}
              queryId={activeQuery.id}
              busy={runner.runningQueryId !== null || importBusy || rowEdits.busy}
              replacesEmptyResult={instantReplacesEmptyResult}
              collapsed={activeQueryInstantCollapsed}
              onCollapsedChange={setActiveQueryInstantCollapsed}
            />
          ) : null}
          {showResultTabs ? (
            <SqlResultTabs runSet={runSet} hasPlan={plan !== null} view={view} onSelect={runner.setView} />
          ) : null}
          {instantReplacesEmptyResult ? (
            <div className="shrink-0">{resultBody}</div>
          ) : (
            <div className="min-h-[6.5rem] flex-1">{resultBody}</div>
          )}
        </div>
      </Panel>
    </Group>
  );

  const hasMixedConnections = useMemo(() => {
    const keys = new Set(openQueries.map((q) => q.connectionId ?? '__local__'));
    return keys.size > 1;
  }, [openQueries]);
  const connectionBadgeFor = useCallback(
    (connectionId: string | undefined) => {
      if (!connectionId) {
        return hasMixedConnections
          ? { label: t('sqlWorkspace.connection.localName'), tone: 'local' as const }
          : null;
      }
      const conn =
        connectionCatalog?.connections.find((entry) => entry.id === connectionId) ??
        connectionCatalog?.adhoc.find((entry) => entry.id === connectionId);
      if (!conn && connectionCatalog === null) return null;
      return {
        label: conn?.name ?? t('sqlWorkspace.connection.missingName'),
        tone: conn ? toneOf(conn.env) : ('none' as const),
      };
    },
    [connectionCatalog, hasMixedConnections, t]
  );

  const main = (
    <div className="flex h-full min-h-0 flex-col">
      {openQueries.length > 0 ? (
        <SqlQueryTabs
          tabs={openQueries}
          activeId={activeQueryId}
          runningId={runner.runningQueryId}
          onSelect={handleSelect}
          onClose={tabActions.close}
          onCreate={() => handleCreate()}
          freeHint={tier === 'free' ? t('sqlWorkspace.tabs.freeHint') : null}
          tone={activeConnection ? toneOf(activeConnection.env) : 'local'}
          connectionBadgeFor={connectionBadgeFor}
        />
      ) : null}
      <div className="min-h-0 flex-1">{split}</div>
    </div>
  );

  const closePrompt = tabActions.closePromptId
    ? queries.find((q) => q.id === tabActions.closePromptId)
    : undefined;

  return (
    <div
      data-testid="sql-workspace-panel"
      className="flex h-full min-w-0 flex-col bg-bg-base text-fg-base"
    >
      <CommandBarSlot slot="context">
        <SqlConnectionPicker remote={remote.barRemote} />
      </CommandBarSlot>
      {activeConnection?.env === 'prod' ? <SqlProdBanner name={activeConnection.name} readOnly={activeConnection.readOnly} /> : null}
      <SqlExplorerLayout
        explorer={explorer}
        main={main}
        importInput={importButton}
        onCreate={() => handleCreate()}
        onImport={handlePickImport}
        onShowHistory={() => {
          setHistoryOpen(true);
          setExplorerSection((current) => (current === 'schema' ? 'queries' : current));
        }}
        isImportBusy={importBusy}
      />
      <SqlWorkspaceOverlays
        sqlImport={sqlImport}
        existingTableNames={existingTableNames}
        schemaTables={schemaTables}
        connectionSheetElement={remote.connectionSheetElement}
        runnerConfirm={runner.confirm}
        onResolveRunnerConfirm={runner.resolveConfirm}
        rowEditsConfirm={rowEdits.confirm}
        onResolveRowEditsConfirm={rowEdits.resolveConfirm}
        runnerPasswordPrompt={runner.passwordPrompt}
        onSubmitRunnerPassword={(password) => {
          const connectionId = runner.passwordPrompt?.connectionId;
          void runner.submitPassword(password).then(() => {
            if (connectionId) remote.retryCatalogAfterPassword(connectionId);
          });
        }}
        onDismissRunnerPassword={runner.dismissPassword}
        catalogPasswordPrompt={remote.catalogPasswordPrompt}
        tableLifecycle={tableLifecycle}
        closePrompt={closePrompt}
        tabActions={tabActions}
      />
    </div>
  );
}
