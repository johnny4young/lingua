import { ChevronsDownUp, Download, PanelLeftClose, Pencil, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { formatNumber } from '../../i18n/formatNumber';
import { useShortcutLabel } from '../../hooks/useShortcutLabel';
import { useFileDropZone } from '../../hooks/useFileDropZone';
import type { SqlImportSource } from '../../hooks/sqlWorkspaceTelemetry';
import { detectImportFormat, type SqlStorageMode } from '../../../shared/sqlWorkspace';
import {
  DEFAULT_EXPANDED_NODES,
  buildExplorerSchemas,
  filterSystemViews,
  isMainSchemaName,
  type SqlCatalog,
  type SqlSchemaTable,
} from './sqlExplorerModel';
import { TreeRow } from './SqlTreeRow';
import { SqlExplorerFolderMount, type SqlExplorerFolderMountProps } from './SqlExplorerFolderMount';
import '../../i18n/sqlConnectionsCatalog';

/** Accept predicate for drag-drop; mirrors the picker's detection. */
function acceptImportItem(item: File | DataTransferItem): boolean {
  if (item instanceof File) return detectImportFormat(item.name, item.type) !== null;
  // A DataTransferItem during dragover exposes only the MIME type.
  if (item.type.trim().length === 0) return true;
  return detectImportFormat('', item.type) !== null;
}

/** DuckDB's own catalog schema: an identifier, not copy. */
const SYSTEM_SCHEMA = 'information_schema';

const ICON_BUTTON =
  'focus-ring inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-bg-panel-alt hover:text-fg-base disabled:cursor-not-allowed disabled:opacity-40';

const ROW_ACTION =
  'inline-flex h-4 w-4 items-center justify-center rounded text-fg-subtle transition-colors hover:text-fg-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-40';

export type SqlExplorerSection = 'split' | 'schema' | 'queries';

export interface SqlExplorerProps {
  catalog: SqlCatalog;
  isLoading: boolean;
  /** False until the first catalog read settles, so the empty state does not flash. */
  hasLoaded?: boolean;
  /** The saved database could not be opened yet, so its tables are unknown, not missing. */
  databaseBusy?: boolean;
  onRefresh: () => void;
  onOpenTable: (table: SqlSchemaTable) => void;
  /** The table whose rows the results area shows, if any. */
  openedTableName?: string | null;
  onFold: () => void;
  onImportFile: (file: File, source: SqlImportSource) => void;
  onImportFiles?: (files: ReadonlyArray<File>, source: SqlImportSource) => void;
  isImportBusy: boolean;
  onDropTable?: (table: SqlSchemaTable) => void;
  onRenameTable?: (table: SqlSchemaTable, nextName: string) => void | Promise<unknown>;
  canRefreshTable?: (table: SqlSchemaTable) => boolean;
  onRefreshTable?: (table: SqlSchemaTable) => void;
  onCancelRefreshTable?: (table: SqlSchemaTable) => void;
  refreshingTables?: ReadonlySet<string>;
  busyTables?: ReadonlySet<string>;
  onTrySample: () => void;
  isCreatingSample?: boolean;
  storageMode: SqlStorageMode;
  persistRequested: boolean;
  storageUsageLabel: string | null;
  filter: string;
  onFilterChange: (value: string) => void;
  section?: SqlExplorerSection;
  onSectionChange?: (section: SqlExplorerSection) => void;
  /** The Queries section, rendered under or instead of the tree depending on `section`. */
  children?: ReactNode;
  /** Pinned under the scrolling tree (Import data). */
  footer?: ReactNode;
  /** Desktop native Local DuckDB read-only folder mount controls, if available. */
  folderMount?: SqlExplorerFolderMountProps;
  /** A database connection's tree, shown instead of Local; the signal changes on Collapse all. */
  renderRemoteTree?: (collapseSignal: number) => ReactNode;
}

export function SqlExplorer({
  catalog,
  isLoading,
  hasLoaded = true,
  databaseBusy = false,
  onRefresh,
  onOpenTable,
  openedTableName = null,
  onFold,
  onImportFile,
  onImportFiles,
  isImportBusy,
  onDropTable,
  onRenameTable,
  canRefreshTable,
  onRefreshTable,
  onCancelRefreshTable,
  refreshingTables,
  busyTables,
  onTrySample,
  isCreatingSample = false,
  storageMode,
  persistRequested,
  storageUsageLabel,
  filter,
  onFilterChange,
  section: controlledSection,
  onSectionChange,
  children,
  footer,
  folderMount,
  renderRemoteTree,
}: SqlExplorerProps) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(DEFAULT_EXPANDED_NODES);
  const [internalSection, setInternalSection] = useState<SqlExplorerSection>('split');
  const activeSection: SqlExplorerSection =
    children === undefined ? 'schema' : (controlledSection ?? internalSection);
  const selectSection = (next: SqlExplorerSection) => {
    if (controlledSection === undefined) setInternalSection(next);
    onSectionChange?.(next);
  };
  const showSchema = activeSection !== 'queries';
  const showQueries = children !== undefined && activeSection !== 'schema';
  const [collapseSignal, setCollapseSignal] = useState(0);
  const [renamingTableKey, setRenamingTableKey] = useState<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameCommittedRef = useRef(false);
  useEffect(() => {
    if (renamingTableKey !== null) {
      renameCommittedRef.current = false;
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingTableKey]);
  const remote = renderRemoteTree !== undefined;
  const combo = useShortcutLabel('view-toggle-sidebar');
  const foldLabel = combo
    ? t('sqlWorkspace.explorer.hideWithShortcut', { combo })
    : t('sqlWorkspace.explorer.hide');
  const { state: dropState, handlers: dropHandlers } = useFileDropZone({
    onFile: file => {
      if (!isImportBusy && !remote) onImportFile(file, 'drop');
    },
    ...(onImportFiles
      ? {
          onFiles: (files: ReadonlyArray<File>) => {
            if (!isImportBusy && !remote) onImportFiles(files, 'drop');
          },
        }
      : {}),
    // Files become Local tables, so the tree of another connection takes none.
    accept: item => !isImportBusy && !remote && acceptImportItem(item),
  });

  const filtering = filter.trim().length > 0;
  const schemas = useMemo(() => buildExplorerSchemas(catalog, filter), [catalog, filter]);
  const systemViews = useMemo(
    () => filterSystemViews(catalog.systemViews, filter),
    [catalog.systemViews, filter]
  );
  const hasUserObjects = schemas.some(
    schema => schema.tables.length + schema.views.length + schema.macros.length > 0
  );
  // While filtering every matching branch is open, so nothing that matches hides.
  const isOpen = (key: string) => filtering || expanded.has(key);
  const toggle = (key: string) =>
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const storageLabelKey = databaseBusy
    ? 'sqlWorkspace.databaseBusy.storage'
    : storageMode === 'opfs'
      ? 'sqlWorkspace.storage.persistent'
      : persistRequested
        ? 'sqlWorkspace.storage.unavailable'
        : 'sqlWorkspace.storage.memory';

  const renderTable = (table: SqlSchemaTable, depth: number) => {
    const key = `table:${table.name}`;
    const open = expanded.has(key);
    const selected = openedTableName === table.name;
    const hasColumns = (table.columns?.length ?? 0) > 0;
    const isRenaming = renamingTableKey === key;
    const rawName = table.sqlName ?? table.name;
    const isRefreshing = refreshingTables?.has(table.name) === true;
    const isBusy = isRefreshing || busyTables?.has(table.name.toLowerCase()) === true;
    const inMainSchema = isMainSchemaName(table.schemaName);
    const refreshable = canRefreshTable?.(table) === true && onRefreshTable !== undefined;
    const renameable = inMainSchema && onRenameTable !== undefined;
    const droppable = inMainSchema && onDropTable !== undefined;
    const hasActions = refreshable || renameable || droppable;
    const isView = table.kind === 'view';
    return (
      <li key={table.name}>
        <div
          style={{ paddingLeft: 8 + depth * 12 }}
          className={cn(
            'group flex h-5 items-center gap-[5px] pr-2 font-mono text-caption',
            selected
              ? 'bg-accent-tint font-semibold'
              : 'hover:bg-bg-panel-alt'
          )}
        >
          <button
            type="button"
            onClick={() => toggle(key)}
            disabled={!hasColumns}
            aria-expanded={hasColumns ? open : undefined}
            aria-label={t(
              open ? 'sqlWorkspace.schema.collapseColumns' : 'sqlWorkspace.schema.expandColumns',
              { name: table.name }
            )}
            data-testid="sql-explorer-expand"
            data-table-name={table.name}
            className="focus-ring w-2 shrink-0 text-left text-fg-subtle disabled:opacity-0"
          >
            <span aria-hidden="true">{open ? '▾' : '▸'}</span>
          </button>
          {isRenaming ? (
            <input
              ref={renameInputRef}
              type="text"
              defaultValue={rawName}
              aria-label={t('sqlWorkspace.explorer.renameAria', { name: table.name })}
              data-testid="sql-explorer-table-rename-input"
              data-table-name={table.name}
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 rounded bg-bg-inset px-1 font-mono text-caption text-fg-base outline-none ring-1 ring-border-strong"
              onBlur={(event) => {
                if (renameCommittedRef.current) return;
                renameCommittedRef.current = true;
                const next = event.target.value.trim();
                setRenamingTableKey(null);
                if (next.length > 0 && next !== rawName) {
                  void onRenameTable?.(table, next);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.blur();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  renameCommittedRef.current = true;
                  setRenamingTableKey(null);
                }
              }}
            />
          ) : (
            <button
              type="button"
              onClick={() => onOpenTable(table)}
              data-testid="sql-explorer-table"
              data-table-name={table.name}
              aria-current={selected ? 'true' : undefined}
              title={t('sqlWorkspace.explorer.openTable', { name: table.name })}
              className={cn(
                'focus-ring min-w-0 flex-1 truncate text-left',
                selected ? 'text-accent-fg' : 'text-fg-muted group-hover:text-fg-base'
              )}
            >
              {rawName}
            </button>
          )}
          {isRenaming ? null : (
            <span className="grid shrink-0 items-center justify-items-end">
              <span
                className={cn(
                  'flex items-center gap-[5px] transition-opacity [grid-area:1/1]',
                  hasActions && 'group-focus-within:opacity-0 group-hover:opacity-0',
                  isRefreshing && 'opacity-0'
                )}
              >
                {table.rowCount !== undefined ? (
                  <span
                    data-testid="sql-explorer-row-count"
                    title={t('sqlWorkspace.explorer.rowCount', { count: table.rowCount })}
                    className="shrink-0 tabular-nums text-fg-subtle"
                  >
                    {formatNumber(table.rowCount, i18n.language)}
                  </span>
                ) : null}
                {table.copiedFrom ? (
                  <span
                    data-testid="sql-explorer-copied-from"
                    title={t('sqlWorkspace.explorer.copiedFromTitle', {
                      connection: table.copiedFrom.connection,
                      date: new Date(table.copiedFrom.at).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }),
                    })}
                    className="max-w-[7rem] shrink-0 truncate text-micro text-fg-subtle"
                  >
                    {table.copiedFrom.connection}
                  </span>
                ) : null}
                {table.source ? (
                  <span
                    data-testid="sql-explorer-source"
                    title={t('sqlWorkspace.explorer.sourceTitle', { format: table.source })}
                    className="shrink-0 text-micro text-fg-subtle"
                  >
                    {table.source}
                  </span>
                ) : null}
              </span>
              {hasActions ? (
                <span
                  className={cn(
                    'flex items-center gap-0.5 transition-opacity [grid-area:1/1]',
                    isRefreshing
                      ? 'opacity-100'
                      : 'pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100'
                  )}
                >
                  {refreshable ? (
                    <button
                      type="button"
                      disabled={isRefreshing ? !onCancelRefreshTable : isBusy}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (isRefreshing && onCancelRefreshTable) {
                          onCancelRefreshTable(table);
                        } else {
                          onRefreshTable?.(table);
                        }
                      }}
                      aria-label={t(
                        isRefreshing && onCancelRefreshTable
                          ? 'sqlWorkspace.explorer.cancelRefreshAria'
                          : 'sqlWorkspace.explorer.refreshCopiedAria',
                        { name: table.name }
                      )}
                      title={t(
                        isRefreshing && onCancelRefreshTable
                          ? 'sqlWorkspace.explorer.cancelRefresh'
                          : 'sqlWorkspace.explorer.refreshCopied'
                      )}
                      data-testid="sql-explorer-table-refresh"
                      data-refreshing={isRefreshing || undefined}
                      data-table-name={table.name}
                      className={ROW_ACTION}
                    >
                      <RefreshCw size={11} aria-hidden="true" className={isRefreshing ? 'animate-spin' : undefined} />
                    </button>
                  ) : null}
                  {renameable ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRenamingTableKey(key);
                      }}
                      aria-label={t('sqlWorkspace.explorer.renameAria', { name: table.name })}
                      title={t('sqlWorkspace.explorer.rename')}
                      data-testid="sql-explorer-table-rename"
                      data-table-name={table.name}
                      className={ROW_ACTION}
                    >
                      <Pencil size={11} aria-hidden="true" />
                    </button>
                  ) : null}
                  {droppable ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(event) => {
                        event.stopPropagation();
                        onDropTable?.(table);
                      }}
                      aria-label={t(
                        isView ? 'sqlWorkspace.explorer.dropViewAria' : 'sqlWorkspace.explorer.dropTableAria',
                        { name: table.name }
                      )}
                      title={t(isView ? 'sqlWorkspace.explorer.dropView' : 'sqlWorkspace.explorer.dropTable')}
                      data-testid="sql-explorer-table-drop"
                      data-table-name={table.name}
                      className={cn(ROW_ACTION, 'hover:text-error-fg')}
                    >
                      <Trash2 size={11} aria-hidden="true" />
                    </button>
                  ) : null}
                </span>
              ) : null}
            </span>
          )}
        </div>
        {open && hasColumns ? (
          <ul role="list" data-testid="sql-explorer-columns">
            {table.columns!.map(column => (
              <li
                key={column.name}
                data-testid="sql-explorer-column"
                data-column-name={column.name}
                style={{ paddingLeft: 8 + (depth + 1) * 12 + 10 }}
                className="flex h-5 items-center gap-2 pr-2.5 font-mono text-caption"
              >
                <span className="min-w-0 flex-1 truncate text-fg-muted">{column.name}</span>
                <span className="shrink-0 text-micro uppercase tracking-[0.04em] text-fg-subtle">
                  {column.type}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <section
      data-testid="sql-explorer"
      aria-label={t('sqlWorkspace.explorer.label')}
      className="flex h-full min-h-0 flex-col overflow-y-auto bg-bg-panel"
      {...dropHandlers}
    >
      <header className="flex h-[30px] shrink-0 items-center gap-0.5 border-b border-border-subtle pl-2.5 pr-1">
        <span className="font-mono text-micro font-semibold uppercase tracking-[0.1em] text-fg-subtle">
          {t('sqlWorkspace.explorer.label')}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => {
            setExpanded(new Set(['local']));
            setCollapseSignal(signal => signal + 1);
          }}
          aria-label={t('sqlWorkspace.explorer.collapseAll')}
          title={t('sqlWorkspace.explorer.collapseAll')}
          data-testid="sql-explorer-collapse-all"
          className={ICON_BUTTON}
        >
          <ChevronsDownUp size={12} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          aria-label={t('sqlWorkspace.schema.refresh')}
          title={t('sqlWorkspace.schema.refresh')}
          data-testid="sql-explorer-refresh"
          className={ICON_BUTTON}
        >
          <RefreshCw
            size={12}
            aria-hidden="true"
            className={isLoading ? 'animate-spin' : undefined}
          />
        </button>
        <button
          type="button"
          onClick={onFold}
          aria-label={foldLabel}
          title={foldLabel}
          data-testid="sql-explorer-fold"
          className={ICON_BUTTON}
        >
          <PanelLeftClose size={12} aria-hidden="true" />
        </button>
      </header>
      <div className="flex h-8 shrink-0 items-center border-b border-border-subtle px-2">
        <input
          type="search"
          value={filter}
          onChange={event => onFilterChange(event.target.value)}
          placeholder={t('sqlWorkspace.explorer.filter')}
          aria-label={t('sqlWorkspace.explorer.filter')}
          data-testid="sql-explorer-filter"
          className="h-[22px] min-w-0 flex-1 rounded-md border border-border-default bg-bg-inset px-2 text-body-sm text-fg-base placeholder:text-fg-subtle focus:border-border-strong focus:outline-none"
        />
      </div>
      {children !== undefined ? (
        <div
          role="tablist"
          aria-label={t('sqlWorkspace.explorer.viewLabel')}
          data-testid="sql-explorer-view-tabs"
          className="grid shrink-0 grid-cols-3 gap-0.5 border-b border-border-subtle bg-bg-panel px-1.5 py-1"
        >
          {(
            [
              ['schema', 'sqlWorkspace.explorer.tabSchema', 'sql-explorer-tab-schema'],
              ['queries', 'sqlWorkspace.explorer.tabQueries', 'sql-explorer-tab-queries'],
              ['split', 'sqlWorkspace.explorer.tabAll', 'sql-explorer-tab-all'],
            ] as const
          ).map(([id, labelKey, testId], index, tabs) => {
            const selected = activeSection === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                data-testid={testId}
                onClick={() => selectSection(id)}
                onKeyDown={(event) => {
                  let nextIndex: number | null = null;
                  if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
                  else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
                  else if (event.key === 'Home') nextIndex = 0;
                  else if (event.key === 'End') nextIndex = tabs.length - 1;
                  if (nextIndex === null) return;
                  event.preventDefault();
                  const target = tabs[nextIndex]!;
                  selectSection(target[0]);
                  event.currentTarget.parentElement
                    ?.querySelector<HTMLButtonElement>(`[data-testid="${target[2]}"]`)
                    ?.focus();
                }}
                className={cn(
                  'focus-ring rounded border px-1.5 py-0.5 text-center font-mono text-micro font-medium transition-colors',
                  selected
                    ? 'border-border-default bg-bg-panel-alt text-fg-base shadow-2xs'
                    : 'border-transparent text-fg-subtle hover:text-fg-muted'
                )}
              >
                {t(labelKey)}
              </button>
            );
          })}
        </div>
      ) : null}
      {showSchema ? (
        <div
          // In Split view the schema keeps a few rows on screen; the queries pane gives up height first.
          className={cn('flex-1 overflow-y-auto', showQueries ? 'min-h-24' : 'min-h-0')}
          data-testid="sql-explorer-schema-pane"
        >
          <div className="py-[5px]">
          {remote ? (
            renderRemoteTree(collapseSignal)
          ) : (
            <>
              <TreeRow
                depth={0}
                expanded={isOpen('local')}
                onToggle={() => toggle('local')}
                testId="sql-explorer-local"
                label={
                  <>
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent-fg"
                    />
                    <span className="text-fg-base">{t('sqlWorkspace.connection.localName')}</span>
                    <span
                      data-testid="sql-explorer-storage"
                      data-storage-mode={storageMode}
                      className="truncate text-fg-subtle"
                    >
                      {t(storageLabelKey)}
                      {!databaseBusy && storageMode === 'opfs' && storageUsageLabel ? ` · ${storageUsageLabel}` : ''}
                    </span>
                  </>
                }
              />
              {isOpen('local') && folderMount ? <SqlExplorerFolderMount {...folderMount} /> : null}
              {dropState === 'over' || dropState === 'dropping' || dropState === 'error' ? (
                <div
                  data-testid="sql-explorer-drop-target"
                  data-drop-state={dropState}
                  className={cn(
                    'mx-2 my-1 rounded-[7px] border-[1.5px] border-dashed px-2.5 py-2',
                    dropState === 'error'
                      ? 'border-error-border bg-error-bg text-error-fg'
                      : 'border-accent-fg bg-accent-tint text-fg-base'
                  )}
                >
                  <p className="flex items-center gap-1.5 text-caption font-semibold">
                    <Download size={12} aria-hidden="true" />
                    {t(
                      dropState === 'error'
                        ? 'sqlWorkspace.explorer.dropRejected'
                        : 'sqlWorkspace.explorer.dropTitle'
                    )}
                  </p>
                  <p className="mt-0.5 font-mono text-micro text-fg-muted">
                    {t('sqlWorkspace.explorer.dropHint')}
                  </p>
                </div>
              ) : null}
              {isOpen('local') && !databaseBusy ? (
                <ul role="list">
                  {schemas.map(schema => {
                    const schemaKey = `schema:${schema.name}`;
                    const groups: Array<{ id: 'tables' | 'views' | 'macros'; count: number }> = [
                      { id: 'tables', count: schema.tables.length },
                      { id: 'views', count: schema.views.length },
                      { id: 'macros', count: schema.macros.length },
                    ];
                    return (
                      <li key={schema.name}>
                        <TreeRow
                          depth={1}
                          expanded={isOpen(schemaKey)}
                          onToggle={() => toggle(schemaKey)}
                          testId="sql-explorer-schema"
                          nodeName={schema.name}
                          label={<span className="truncate">{schema.name}</span>}
                        />
                        {isOpen(schemaKey) ? (
                          <ul role="list">
                            {groups
                              .filter(group => group.id === 'tables' || group.count > 0)
                              .filter(group => !filtering || group.count > 0)
                              .map(group => {
                                const groupKey = `group:${schema.name}:${group.id}`;
                                return (
                                  <li key={group.id}>
                                    <TreeRow
                                      depth={2}
                                      expanded={isOpen(groupKey)}
                                      onToggle={() => toggle(groupKey)}
                                      testId={`sql-explorer-group-${group.id}`}
                                      nodeName={schema.name}
                                      label={t(`sqlWorkspace.explorer.group.${group.id}`)}
                                      trailing={
                                        <span className="shrink-0 tabular-nums text-fg-subtle">
                                          {group.count}
                                        </span>
                                      }
                                    />
                                    {isOpen(groupKey) ? (
                                      <ul role="list">
                                        {group.id === 'tables'
                                          ? schema.tables.map(table => renderTable(table, 3))
                                          : group.id === 'views'
                                            ? schema.views.map(view => renderTable(view, 3))
                                            : schema.macros.map(macro => (
                                                <li
                                                  key={macro.name}
                                                  data-testid="sql-explorer-macro"
                                                  style={{ paddingLeft: 8 + 3 * 12 + 10 }}
                                                  className="flex h-5 items-center truncate pr-2.5 font-mono text-caption text-fg-muted"
                                                >
                                                  {macro.name}
                                                </li>
                                              ))}
                                      </ul>
                                    ) : null}
                                  </li>
                                );
                              })}
                          </ul>
                        ) : null}
                      </li>
                    );
                  })}
                  {systemViews.length > 0 ? (
                    <li>
                      <TreeRow
                        depth={1}
                        expanded={expanded.has('schema:information_schema')}
                        onToggle={() => toggle('schema:information_schema')}
                        testId="sql-explorer-schema"
                        nodeName={SYSTEM_SCHEMA}
                        label={<span className="truncate">{SYSTEM_SCHEMA}</span>}
                      />
                      {expanded.has('schema:information_schema') ? (
                        <ul role="list">
                          {systemViews.map(view => (
                            <li
                              key={view}
                              style={{ paddingLeft: 8 + 2 * 12 + 10 }}
                              className="flex h-5 items-center truncate pr-2.5 font-mono text-caption text-fg-subtle"
                            >
                              {view}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  ) : null}
                </ul>
              ) : null}
              {databaseBusy ? (
                <p
                  data-testid="sql-explorer-busy"
                  className="px-2.5 py-2 text-caption leading-relaxed text-fg-subtle"
                >
                  {t('sqlWorkspace.databaseBusy.explorer')}
                </p>
              ) : null}
              {!hasUserObjects && !filtering && !isLoading && hasLoaded && !databaseBusy ? (
                <div
                  data-testid="sql-explorer-empty"
                  className="px-2.5 py-2 text-caption leading-relaxed text-fg-subtle"
                >
                  <p>{t('sqlWorkspace.explorer.empty')}</p>
                  <button
                    type="button"
                    onClick={onTrySample}
                    disabled={isCreatingSample}
                    data-testid="sql-explorer-try-sample"
                    className="focus-ring mt-1.5 inline-flex h-[22px] items-center gap-1.5 rounded-md border border-border-default bg-bg-panel-alt px-2 text-caption font-medium text-fg-base transition-colors hover:border-border-strong disabled:opacity-40"
                  >
                    <Sparkles size={11} aria-hidden="true" />
                    {t('sqlWorkspace.sample.cta')}
                  </button>
                </div>
              ) : null}
              {filtering && !hasUserObjects && systemViews.length === 0 && !databaseBusy ? (
                <p
                  data-testid="sql-explorer-no-match"
                  className="px-2.5 py-2 text-caption text-fg-subtle"
                >
                  {t('sqlWorkspace.explorer.noMatch')}
                </p>
              ) : null}
            </>
          )}
          </div>
        </div>
      ) : null}
      {showQueries ? (
        <div
          data-testid="sql-explorer-queries-pane"
          className={cn(
            'overflow-y-auto',
            activeSection === 'queries' ? 'min-h-0 flex-1' : 'min-h-14 max-h-[38%] shrink'
          )}
        >
          {children}
        </div>
      ) : null}
      {footer ? <div className="shrink-0 border-t border-border-subtle">{footer}</div> : null}
    </section>
  );
}
