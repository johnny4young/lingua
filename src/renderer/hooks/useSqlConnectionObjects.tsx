/**
 * The SQL panel's database connections: the active one, the picker and the
 * connection sheet, the catalog tree in the Explorer, objects in the results
 * area, completion tables, the password the catalog may wait for, and the
 * Quick Open rows of the tab.
 */

import { useCallback, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { SqlDbConnectionView, SqlDbSecretKind } from '../../shared/sqlDb';
import type { SqlQueryV1 } from '../../shared/sqlWorkspace';
import { SqlPasswordPrompt } from '../components/SqlWorkspace/SqlConnectionDialogs';
import { SqlConnectionManager } from '../components/SqlWorkspace/SqlConnectionManager';
import { SqlConnectionSheet, type SqlConnectionSheetMode } from '../components/SqlWorkspace/SqlConnectionSheet';
import { SqlObjectDetail } from '../components/SqlWorkspace/SqlObjectDetail';
import { buildSelectStarter } from '../components/SqlWorkspace/sqlResultFormatters';
import type { SqlSchemaTable } from '../components/SqlWorkspace/sqlExplorerModel';
import type { SqlObjectTab } from '../components/SqlWorkspace/SqlObjectDetail';
import { buildSqlQuickOpenItems, type SqlQuickOpenSources } from '../components/SqlWorkspace/sqlQuickOpenScope';
import { SqlRemoteTree } from '../components/SqlWorkspace/SqlRemoteTree';
import { QUERYABLE_KINDS } from '../components/SqlWorkspace/sqlRemoteTreeModel';
import { resolveShortcutDisplayPlatform } from '../data/keyboardShortcuts';
import { sqlDbBridge } from '../runtime/sqlRemote';
import { forgetSqlQueryRun } from './useSqlRunner';
import { appPlatform } from '../utils/appPlatform';
import { useProjectStore } from '../stores/projectStore';
import { findConnection, keepsAskedSecret, useSqlConnectionsStore } from '../stores/sqlConnectionsStore';
import { useSqlRemoteCatalogStore, type SqlObjectRef } from '../stores/sqlRemoteCatalogStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import { setQuickOpenScope } from '../utils/quickOpenScope';
import { useSqlRemoteCompletion } from './useSqlRemoteCompletion';
import type { useSqlTablePreview } from './useSqlTablePreview';

export interface SqlObjectView {
  connectionId: string;
  object: SqlObjectRef;
  tab: SqlObjectTab;
}

interface Options {
  activeQuery: SqlQueryV1 | undefined;
  objectView: SqlObjectView | null;
  setObjectView: Dispatch<SetStateAction<SqlObjectView | null>>;
  tables: ReturnType<typeof useSqlTablePreview>;
  localTables: SqlSchemaTable[];
  queries: ReadonlyArray<SqlQueryV1>;
  explorerFilter: string;
  createQuery: (sql?: string, name?: string, connectionId?: string) => void;
  selectQuery: (id: string) => void;
  insertAtCursor: (text: string) => void;
  /** Takes SQL into the editor, as Edit in editor does. */
  insertSql: (sql: string) => void;
  /** False keeps the table on screen, with its staged edits. */
  canLeave: () => boolean;
}

export function useSqlConnectionObjects({
  activeQuery,
  objectView,
  setObjectView,
  tables,
  localTables,
  queries,
  explorerFilter,
  createQuery,
  selectQuery,
  insertAtCursor,
  insertSql,
  canLeave,
}: Options) {
  const { t } = useTranslation();
  const catalog = useSqlConnectionsStore((state) => state.catalog);
  const [catalogSettled, setCatalogSettled] = useState(() => catalog !== null);
  const [connectionSheet, setConnectionSheet] = useState<SqlConnectionSheetMode | null>(null);
  // The manager stays open under the sheet it opened, and shows again when the sheet closes.
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerQuery, setManagerQuery] = useState('');
  const project = useProjectStore((state) => state.currentProject);
  useEffect(() => {
    let cancelled = false;
    void useSqlConnectionsStore
      .getState()
      .refresh()
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setCatalogSettled(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const listed = (id: string | undefined): SqlDbConnectionView | undefined =>
    id ? [...(catalog?.connections ?? []), ...(catalog?.adhoc ?? [])].find((entry) => entry.id === id) : undefined;
  const activeConnection = listed(activeQuery?.connectionId);
  const selectConnection = useCallback(
    (connectionId: string | undefined) => {
      if (!canLeave()) return;
      let id = useWorkspaceSqlStore.getState().activeQueryId;
      if (!id) {
        createQuery();
        id = useWorkspaceSqlStore.getState().activeQueryId;
      }
      if (!id) return;
      const store = useWorkspaceSqlStore.getState();
      const previous = store.getQuery(id)?.connectionId;
      store.updateQuery(id, { connectionId });
      if (previous !== connectionId) {
        store.clearHistory(id);
        forgetSqlQueryRun(id);
      }
    },
    [canLeave, createQuery]
  );
  const [catalogPassword, setCatalogPassword] = useState<{ connectionId: string; kind: SqlDbSecretKind; refused: boolean } | null>(null);
  const setCatalogPasswordFor = (connectionId: string, kind: SqlDbSecretKind) => setCatalogPassword({ connectionId, kind, refused: false });
  const completion = useSqlRemoteCompletion(activeConnection?.id);
  const loading = useSqlRemoteCatalogStore(
    (state) => activeConnection !== undefined && state.catalogs[activeConnection.id]?.schemas?.status === 'loading'
  );
  const { show: showTablePreview } = tables;

  // Another connection's object or rows never stay on screen.
  const activeConnectionId = activeConnection?.id;
  useEffect(() => {
    setObjectView((view) => (view && view.connectionId !== activeConnectionId ? null : view));
    const preview = tables.preview;
    if (preview?.connectionId && preview.connectionId !== activeConnectionId) showTablePreview(null);
    // Only a connection switch clears the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeConnectionId]);

  const showObject = useCallback(
    (connectionId: string, object: SqlObjectRef, tab: SqlObjectTab) => {
      if (!canLeave()) return;
      setObjectView({ connectionId, object, tab });
      const connection = findConnection(connectionId);
      if (tab === 'data' && connection && QUERYABLE_KINDS.has(object.kind)) {
        const table = { name: `${object.schema}.${object.name}`, sqlName: object.name, schemaName: object.schema, kind: object.kind === 'table' ? ('table' as const) : ('view' as const) };
        void tables.read(table, undefined, undefined, { connectionId, engine: connection.engine });
      } else {
        showTablePreview(null);
      }
    },
    [canLeave, tables, showTablePreview, setObjectView]
  );

  /** A password typed for a run also unblocks a catalog that was waiting for it. */
  const retryCatalogAfterPassword = useCallback((connectionId: string) => {
    const level = useSqlRemoteCatalogStore.getState().catalogs[connectionId]?.schemas;
    if (level?.status === 'error' && level.passwordNeeded) useSqlRemoteCatalogStore.getState().refresh(connectionId);
  }, []);

  // Quick Open on this tab lists the catalog's objects and the saved queries first.
  const quickOpenRef = useRef<Omit<SqlQuickOpenSources, 't' | 'catalogs'> | null>(null);
  useEffect(() => {
    quickOpenRef.current = {
      localTables,
      queries,
      connection: findConnection,
      showRemote: (connectionId, object, tab) => {
        const store = useWorkspaceSqlStore.getState();
        if (store.queries.find((q) => q.id === store.activeQueryId)?.connectionId !== connectionId) {
          // Another connection's object opens in a new query on that connection.
          const before = store.activeQueryId;
          createQuery('', '', connectionId);
          // The Free tab budget can refuse the new query.
          if (useWorkspaceSqlStore.getState().activeQueryId === before) return;
        }
        showObject(connectionId, object, tab);
      },
      openLocal: (table) => {
        if (!canLeave()) return;
        setObjectView(null);
        void tables.read(table);
      },
      openQuery: selectQuery,
      insert: insertAtCursor,
    };
  });
  useEffect(() => {
    const mac = resolveShortcutDisplayPlatform(window.lingua?.platform ?? 'web', navigator.platform) === 'darwin';
    return setQuickOpenScope({
      title: t('sqlWorkspace.remote.quickOpen.title'),
      legend: [
        [mac ? '↵' : 'Enter', t('sqlWorkspace.remote.quickOpen.openData')],
        [mac ? '⌘↵' : 'Ctrl+Enter', t('sqlWorkspace.remote.quickOpen.structure')],
        [mac ? '⌥↵' : 'Alt+Enter', t('sqlWorkspace.remote.quickOpen.insertName')],
      ],
      note: t('sqlWorkspace.remote.quickOpen.note'),
      countLabel: (count) => t('sqlWorkspace.remote.quickOpen.count', { count }),
      items: () =>
        quickOpenRef.current
          ? buildSqlQuickOpenItems({ t, catalogs: useSqlRemoteCatalogStore.getState().catalogs, ...quickOpenRef.current })
          : [],
    });
  }, [t]);

  const renderRemoteTree = activeConnection
    ? (collapseSignal: number) => (
        <SqlRemoteTree
          key={activeConnection.id}
          connection={activeConnection}
          filter={explorerFilter}
          selected={objectView?.connectionId === activeConnection.id ? objectView.object : null}
          onOpenObject={(object) => showObject(activeConnection.id, object, QUERYABLE_KINDS.has(object.kind) ? 'columns' : 'ddl')}
          onEnterPassword={(kind) => setCatalogPasswordFor(activeConnection.id, kind)}
          collapseSignal={collapseSignal}
        />
      )
    : undefined;

  const connectionLabel = (id: string | undefined) => {
    if (!id) return t('sqlWorkspace.connection.localName');
    const connection = findConnection(id);
    if (!connection) return t('sqlWorkspace.remote.missingConnection');
    return connection.readOnly ? t('sqlWorkspace.remote.readOnlyName', { name: connection.name }) : connection.name;
  };

  // Stays open and says so when the server refuses the password.
  const catalogPasswordPrompt = catalogPassword ? (
    <SqlPasswordPrompt
      name={findConnection(catalogPassword.connectionId)?.name ?? ''}
      refused={catalogPassword.refused}
      kind={catalogPassword.kind}
      keepsInKeychain={keepsAskedSecret(catalogPassword.connectionId, catalogPassword.kind)}
      onSubmit={(password) => {
        const { connectionId, kind } = catalogPassword;
        void (async () => {
          await sqlDbBridge()?.sessionPassword(connectionId, password, kind);
          const store = useSqlRemoteCatalogStore.getState();
          store.refresh(connectionId);
          await store.loadSchemas(connectionId);
          const level = useSqlRemoteCatalogStore.getState().catalogs[connectionId]?.schemas;
          setCatalogPassword(level?.status === 'error' && level.passwordNeeded ? { connectionId, kind: level.passwordNeeded, refused: true } : null);
        })();
      }}
      onCancel={() => setCatalogPassword(null)}
    />
  ) : null;

  // Desktop runs every engine; the web opens Turso and Neon for the tab and says why the rest need Desktop.
  const barRemote = {
    desktop: appPlatform() === 'desktop',
    catalog,
    activeId: activeQuery?.connectionId,
    onSelect: selectConnection,
    onNew: () => setConnectionSheet({ kind: 'new' }),
    onOpenUrl: () => setConnectionSheet({ kind: 'url' }),
    onEdit: (id: string) => {
      const connection = listed(id);
      if (connection) setConnectionSheet({ kind: 'edit', connection });
    },
    onManage: () => setManagerOpen(true),
  };

  const connectionSheetElement = connectionSheet ? (
    <SqlConnectionSheet
      mode={connectionSheet}
      onClose={() => setConnectionSheet(null)}
      onDone={(connection) => {
        setConnectionSheet(null);
        if (!managerOpen) selectConnection(connection.id);
      }}
    />
  ) : managerOpen ? (
    <SqlConnectionManager
      project={project ? { rootId: project.rootId, name: project.name } : null}
      query={managerQuery}
      onQuery={setManagerQuery}
      onClose={() => setManagerOpen(false)}
      onNew={() => setConnectionSheet({ kind: 'new' })}
      onEdit={(connection) => setConnectionSheet({ kind: 'edit', connection })}
    />
  ) : null;

  /** The active connection's object, with `data` as its Data tab once its rows are in; `data` alone otherwise. */
  const preview = tables.preview;
  const renderObjectDetail = (data: ReactNode) =>
    objectView && activeConnection ? (
      <SqlObjectDetail
        connectionId={objectView.connectionId}
        object={objectView.object}
        tab={objectView.tab}
        onTab={(tab) => showObject(objectView.connectionId, objectView.object, tab)}
        onInsertSelect={() => insertSql(buildSelectStarter(objectView.object.name, objectView.object.schema, activeConnection.engine))}
        selectTop={activeConnection.engine === 'sqlserver'}
        onEnterPassword={(kind) => setCatalogPasswordFor(objectView.connectionId, kind)}
        data={
          preview?.connectionId === objectView.connectionId && preview.table.name === `${objectView.object.schema}.${objectView.object.name}` ? (
            data
          ) : (
            <p data-testid="sql-object-data-loading" className="px-4 py-3 text-caption text-fg-subtle">
              {t('sqlWorkspace.remote.loading')}
            </p>
          )
        }
      />
    ) : (
      data
    );

  return {
    activeConnection,
    barRemote,
    connectionSheetElement,
    renderObjectDetail,
    refreshCatalog: () => {
      if (activeConnection) useSqlRemoteCatalogStore.getState().refresh(activeConnection.id);
    },
    editorTables: activeConnection ? completion.tables : localTables,
    functions: completion.functions,
    loading,
    retryCatalogAfterPassword,
    renderRemoteTree,
    catalogSettled: catalogSettled || catalog !== null,
    connectionLabel,
    catalogPasswordPrompt,
  };
}
