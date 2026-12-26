/**
 * Virtualized result grid: fixed 26 px rows and, on wide results, fixed-width
 * columns, only the visible ones mounted, a sticky typed header with each
 * column's distribution, bars in numeric cells, a sticky Σ row, cell selection
 * with the arrow keys, a cell menu, and foreign-key cells that link to the
 * referenced row.
 */

import { ArrowDown, ArrowUp } from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { columnKey, readRowCell, type SqlColumnMetadata } from '../../../shared/sqlWorkspace';
import { formatNumber } from '../../i18n/formatNumber';
import { arrowTypeToDuckDb, isNumericSqlType } from '../../../shared/sqlTypeNames';
import { cn } from '../../utils/cn';
import { currentShortcutDisplayPlatform, formatShortcutCombo } from '../../data/keyboardShortcuts';
import { fixedRowWindow } from './sqlResultFilters';
import { renderCell, renderNumberCell } from './sqlResultFormatters';
import { cellMagic, type SqlCellMagic } from './sqlCellMagic';
import {
  columnSlots,
  fixedColumnWindow,
  MAX_AUTO_LAYOUT_COLUMNS,
  planColumns,
  SCALE_BAR_GAP_PX,
  SCALE_BAR_TRACK_PX,
  SPARK_HEIGHT_PX,
  SPARK_TICK_PX,
  type ColumnSlot,
  type TypedColumn,
} from './sqlGridColumns';
import type { SqlSortState } from './sqlResultGrid';
import { cellText, cellTone, DELETED, type CellTone, type ShownRow } from './sqlRowEditModel';
import { barShare, formatSummary, groupsDigits, type SqlResultInstruments } from './sqlColumnInstruments';
import type { SqlColumnStats } from './sqlColumnStats';
import '../../i18n/sqlConnectionsCatalog';

const ROW_HEIGHT = 26;
const SUMMARY_HEIGHT = 30;
const OVERSCAN = 12;
const COLUMN_OVERSCAN = 4;

export interface SqlGridCell {
  row: number;
  column: string;
}

export type SqlCellAction = 'filter' | 'exclude' | 'copy-value' | 'copy-row' | 'copy-insert' | 'open-value' | 'set-null' | 'delete-row' | 'duplicate-row';

/** Staged editing of an Explorer table's rows. */
export interface SqlGridEditing {
  canEdit: (row: Record<string, unknown>, column: string) => boolean;
  canSetNull: (row: Record<string, unknown>, column: string) => boolean;
  /** The row as it was when the editor opened, so a reorder underneath cannot move the value. */
  onEditCell: (row: Record<string, unknown>, column: string, value: string) => void;
}

const EDIT_ACTIONS: ReadonlyArray<{ id: SqlCellAction | 'edit-cell'; labelKey: string }> = [
  { id: 'edit-cell', labelKey: 'sqlWorkspace.edits.menu.edit' },
  { id: 'set-null', labelKey: 'sqlWorkspace.edits.menu.setNull' },
  { id: 'duplicate-row', labelKey: 'sqlWorkspace.edits.menu.duplicate' },
  { id: 'delete-row', labelKey: 'sqlWorkspace.edits.menu.delete' },
];

const TONE_CLASS: Readonly<Record<CellTone, string>> = {
  edited: 'bg-warning-bg text-warning-fg',
  deleted: 'text-error-fg line-through',
  inserted: 'bg-accent-tint',
};

const CELL_ACTIONS: ReadonlyArray<{ id: SqlCellAction; labelKey: string }> = [
  { id: 'filter', labelKey: 'sqlWorkspace.grid.menu.filter' },
  { id: 'exclude', labelKey: 'sqlWorkspace.grid.menu.exclude' },
  { id: 'copy-value', labelKey: 'sqlWorkspace.grid.menu.copyValue' },
  { id: 'copy-row', labelKey: 'sqlWorkspace.grid.menu.copyRow' },
  { id: 'copy-insert', labelKey: 'sqlWorkspace.grid.menu.copyInsert' },
  { id: 'open-value', labelKey: 'sqlWorkspace.grid.menu.openValue' },
];

/** The grid copies the selected row as JSON on this combo; the menu item shows it. */
const COPY_ROW_COMBO = { tokens: ['Mod', 'c'] } as const;

/** A new row's column left unset, which the table fills with its default. */
const UNSET_CELL = 'default';

/** Numbers right-aligned in the number color, null italic and subtle, the rest in the base text color. */
function cellClass(value: unknown, numeric: boolean): string {
  const base = 'max-w-[32rem] truncate px-2.5 align-middle';
  if (value === null || value === undefined) return `${base} italic text-fg-subtle ${numeric ? 'text-right' : ''}`;
  if (numeric) return `${base} text-right tabular-nums`;
  if (typeof value === 'boolean') return base;
  return `${base} text-fg-base`;
}

/** The syntax hue for a number or a boolean, as a theme variable so the boot stylesheet gains no class. */
function cellColor(value: unknown, numeric: boolean): CSSProperties | undefined {
  if (value === null || value === undefined) return undefined;
  if (numeric) return { color: 'var(--color-syntax-number)' };
  return typeof value === 'boolean' ? { color: 'var(--color-syntax-keyword)' } : undefined;
}

const magicCache = new WeakMap<Record<string, unknown>, Map<string, SqlCellMagic | null>>();

/** A cell's magic, worked out once per row object, column and bar choice. */
function cachedMagic(row: Record<string, unknown>, column: string, value: unknown, duckType: string, fraction: boolean): SqlCellMagic | null {
  let cells = magicCache.get(row);
  if (!cells) magicCache.set(row, (cells = new Map()));
  const key = `${fraction ? 'bar' : 'plain'}:${column}`;
  if (!cells.has(key)) cells.set(key, cellMagic(value, duckType, fraction));
  return cells.get(key) ?? null;
}

/** A link, a 0–1 bar, a check or a thumbnail with or instead of a cell's text; the value itself is unchanged. */
function MagicCell({ magic, text }: { magic: SqlCellMagic; text: string }) {
  const { t } = useTranslation();
  switch (magic.kind) {
    case 'link':
      return (
        <a
          href={magic.href}
          tabIndex={-1}
          title={t('sqlWorkspace.grid.magic.openLink', { host: magic.host })}
          rel="noopener noreferrer"
          data-testid="sql-cell-link"
          onClick={(event) => {
            event.preventDefault();
            if (!event.metaKey && !event.ctrlKey) return;
            event.stopPropagation();
            void window.lingua.openExternal(magic.href);
          }}
          // A middle click would open the URL itself; only Cmd/Ctrl+click opens it.
          onAuxClick={(event) => event.preventDefault()}
          className="text-accent-fg underline underline-offset-2"
        >
          {text}
        </a>
      );
    case 'bar':
      return (
        <span className="inline-flex items-center gap-2" data-testid="sql-cell-bar">
          <span aria-hidden="true" className="relative h-1.5 w-12 overflow-hidden rounded bg-border-subtle">
            <span className="absolute inset-y-0 left-0 rounded bg-accent" style={{ width: `${Math.round(magic.value * 100)}%` }} />
          </span>
          {text}
        </span>
      );
    case 'check':
      return (
        <span data-testid="sql-cell-check" aria-label={text} title={text}>
          {magic.on ? '✓' : '✗'}
        </span>
      );
    case 'image':
      return <img src={magic.src} alt="" decoding="async" data-testid="sql-cell-thumb" className="inline-block h-5 max-w-[6rem] rounded-sm object-contain align-middle" />;
  }
}

/** A number with a bar against its column's largest value; the bar is decoration, the text is the value. */
function NumberBar({ share, text }: { share: number; text: string }) {
  return (
    <span className="inline-flex items-center" style={{ gap: SCALE_BAR_GAP_PX }} data-testid="sql-cell-scale">
      {text}
      <span aria-hidden="true" className="flex h-1.5 shrink-0 items-center" style={{ width: SCALE_BAR_TRACK_PX }}>
        {share > 0 ? (
          <span className="h-full rounded-sm" style={{ width: `max(0.375rem, ${(share * 100).toFixed(1)}%)`, background: 'var(--color-syntax-number)' }} />
        ) : null}
      </span>
    </span>
  );
}

const readViewport = (node: HTMLElement) => ({
  scrollTop: node.scrollTop,
  scrollLeft: node.scrollLeft,
  height: node.clientHeight,
  width: node.clientWidth,
  headerHeight: node.querySelector('thead')?.offsetHeight ?? 0,
});

interface RowActions {
  sort: (column: string) => void;
  select: (event: MouseEvent, index: number) => void;
  open: (index: number, column: string) => void;
  menu: (event: MouseEvent, cell: SqlGridCell) => void;
  follow: (column: string, value: unknown) => void;
  /** The inline editor: its text changes, Enter or leaving saves, Escape cancels. */
  draft: (value: string) => void;
  save: () => void;
  cancel: () => void;
}

/** One grid row; memoized so scrolling renders only the rows that enter the window. */
const GridRow = memo(function GridRow({
  row,
  index,
  slots,
  selectedColumn,
  linkedColumns,
  canFollow,
  actions,
  editor,
  fractions,
  scales,
  grouped,
  language,
}: {
  row: Record<string, unknown>;
  index: number;
  /** The cells to mount; the rest of the row's columns are gaps. */
  slots: ReadonlyArray<ColumnSlot>;
  /** The selected column when this row holds the selection, else null. */
  selectedColumn: string | null;
  linkedColumns: ReadonlySet<string> | undefined;
  canFollow: boolean;
  actions: RowActions;
  /** The cell being edited in this row, with its text. */
  editor: { column: string; value: string } | null;
  /** The numeric columns drawn as 0–1 bars. */
  fractions: ReadonlySet<string>;
  /** Each barred numeric column's largest value. */
  scales: ReadonlyMap<string, number>;
  /** Numeric columns shown with digit grouping. */
  grouped: ReadonlySet<string>;
  language: string;
}) {
  const rowSelected = selectedColumn !== null;
  return (
    <tr
      aria-rowindex={index + 2}
      data-testid="sql-result-preview-row"
      aria-selected={rowSelected}
      data-selected={rowSelected ? 'true' : undefined}
      onClick={(event) => actions.select(event, index)}
      className={`h-[26px] border-b border-border-subtle ${rowSelected ? 'bg-editor-line-hl' : 'hover:bg-bg-panel-alt/60'}`}
    >
      {slots.map((slot) => {
        if ('gap' in slot) return <td key={slot.key} role="presentation" aria-hidden="true" colSpan={slot.gap} />;
        const { col, duckType, numeric, index: columnIndex } = slot;
        const key = columnKey(col);
        const value = readRowCell(row, key);
        const isNull = value === null || value === undefined;
        const cellSelected = selectedColumn === key;
        const linked = !isNull && canFollow && linkedColumns?.has(key) === true;
        const tone = cellTone(row, key);
        // The fraction scan reads a sample, so a value past it can still fall outside 0–1.
        const fraction = fractions.has(key) && typeof value === 'number' && value >= 0 && value <= 1;
        const magic = !linked ? cachedMagic(row, key, value, duckType, fraction) : null;
        const share = !linked && !magic ? barShare(value, scales.get(key)) : null;
        if (editor?.column === key) {
          return (
            <td key={key} role="gridcell" aria-colindex={columnIndex + 1} data-column={key} className="p-0">
              <input
                autoFocus
                data-testid="sql-cell-editor"
                aria-label={col.name}
                value={editor.value}
                placeholder={isNull ? 'NULL' : undefined}
                onChange={(event) => actions.draft(event.target.value)}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === 'Enter') actions.save();
                  if (event.key === 'Escape') actions.cancel();
                }}
                onBlur={actions.save}
                className="h-[25px] w-full min-w-[8rem] bg-bg-inset px-2.5 font-mono text-caption text-fg-base outline outline-1 -outline-offset-1 outline-accent"
              />
            </td>
          );
        }
        return (
          <td
            key={key}
            role="gridcell"
            aria-colindex={columnIndex + 1}
            aria-selected={cellSelected}
            data-column={key}
            data-null={isNull ? 'true' : undefined}
            data-edit={tone}
            onDoubleClick={() => actions.open(index, key)}
            onContextMenu={(event) => actions.menu(event, { row: index, column: key })}
            className={cn(cellClass(value, numeric), tone && TONE_CLASS[tone], cellSelected && 'outline outline-1 -outline-offset-1 outline-accent')}
            style={cellColor(value, numeric)}
          >
            {linked ? (
              <button
                type="button"
                tabIndex={-1}
                data-testid="sql-result-fk-link"
                onClick={(event) => {
                  event.stopPropagation();
                  actions.follow(key, value);
                }}
                className="text-accent-fg underline underline-offset-2 hover:text-accent"
              >
                {renderCell(value)} →
              </button>
            ) : tone === 'inserted' && value === undefined ? (
              UNSET_CELL
            ) : magic ? (
              <MagicCell magic={magic} text={magic.kind === 'bar' && grouped.has(key) ? renderNumberCell(value, language) : renderCell(value)} />
            ) : share !== null ? (
              <NumberBar share={share} text={grouped.has(key) ? renderNumberCell(value, language) : renderCell(value)} />
            ) : grouped.has(key) ? (
              renderNumberCell(value, language)
            ) : (
              renderCell(value)
            )}
          </td>
        );
      })}
    </tr>
  );
});

/** A column's distribution in the header: one tick per histogram bin. */
function HeaderSpark({ stats }: { stats: SqlColumnStats }) {
  const peak = Math.max(1, ...stats.bins.map((bin) => bin.count));
  return (
    <span aria-hidden="true" data-testid="sql-result-head-spark" className="flex shrink-0 items-end gap-px" style={{ height: SPARK_HEIGHT_PX }}>
      {stats.bins.map((bin, index) => (
        <span
          key={index}
          className="block rounded-[1px] bg-fg-muted"
          style={{ width: SPARK_TICK_PX, height: Math.max(1, Math.round((bin.count / peak) * SPARK_HEIGHT_PX)) }}
        />
      ))}
    </span>
  );
}

/** The type line's second half: sorted wins, then a text column's distinct count, then the distribution. */
function HeaderMeta({ stats, sorted }: { stats: SqlColumnStats | undefined; sorted: SqlSortState['direction'] | null }) {
  const { t, i18n } = useTranslation();
  if (sorted) {
    const Arrow = sorted === 'asc' ? ArrowUp : ArrowDown;
    return (
      <span data-testid="sql-result-head-meta" className="inline-flex shrink-0 items-center gap-1">
        · {t('sqlWorkspace.grid.head.sorted')}
        <Arrow size={10} aria-hidden="true" className="shrink-0 text-accent-fg" />
      </span>
    );
  }
  if (!stats) return null;
  if (stats.kind === 'text') {
    return (
      <span data-testid="sql-result-head-meta" className="shrink-0">
        ·{' '}
        {t(stats.distinctCapped ? 'sqlWorkspace.rail.distinctAtLeast' : 'sqlWorkspace.rail.distinct', {
          count: stats.distinct,
          formatted: formatNumber(stats.distinct, i18n.language),
        })}
      </span>
    );
  }
  return stats.bins.length > 1 ? <HeaderSpark stats={stats} /> : null;
}

/** Every column's header stays mounted, so sort buttons keep their tab order and focus; memoized so scrolling skips it. */
const GridHeader = memo(function GridHeader({
  typed,
  sort,
  linkedColumns,
  stats,
  columnLabels,
  onSort,
}: {
  typed: ReadonlyArray<TypedColumn>;
  sort: SqlSortState;
  linkedColumns: ReadonlySet<string> | undefined;
  stats: ReadonlyMap<string, SqlColumnStats> | undefined;
  columnLabels?: ReadonlyMap<string, string>;
  onSort: (column: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <thead className="sticky top-0 z-10 bg-bg-panel">
      <tr aria-rowindex={1}>
        {typed.map(({ col, duckType, numeric, index }) => {
          const key = columnKey(col);
          const label = columnLabels?.get(key) ?? col.name;
          const isSorted = sort.column === key;
          const sortTitle = t('sqlWorkspace.grid.sortBy', { name: label });
          return (
            <th
              key={key}
              scope="col"
              aria-colindex={index + 1}
              aria-sort={isSorted ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
              className={`whitespace-nowrap border-b border-border-subtle p-0 align-bottom font-normal ${numeric ? 'min-w-[8.125rem]' : 'min-w-[12.5rem]'}`}
            >
              <button
                type="button"
                onClick={() => onSort(key)}
                data-testid="sql-result-preview-sort"
                data-column={key}
                data-sort={isSorted ? sort.direction : 'none'}
                title={sortTitle}
                {...(label !== col.name ? { 'aria-label': sortTitle } : {})}
                className={`flex w-full flex-col gap-0.5 overflow-hidden px-2.5 pb-1.5 pt-2 transition-colors hover:bg-bg-panel-alt/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 ${numeric ? 'items-end text-right' : 'items-start text-left'}`}
              >
                <span className="flex h-3 max-w-full items-center gap-1.5 text-micro uppercase tracking-[0.04em] text-fg-subtle">
                  <span data-testid="sql-result-preview-type" className="min-w-0 truncate" title={t('sqlWorkspace.grid.arrowType', { type: col.type })}>
                    {linkedColumns?.has(key) ? `${duckType} · FK` : duckType}
                  </span>
                  <HeaderMeta stats={stats?.get(key)} sorted={isSorted ? sort.direction : null} />
                </span>
                <span className="max-w-full truncate font-semibold text-fg-base">{col.name}</span>
              </button>
            </th>
          );
        })}
      </tr>
    </thead>
  );
});

/** The Σ row: Σ and the row count under the first column without a sum, a sum or an average under each numeric one. */
const SummaryRow = memo(function SummaryRow({
  slots,
  instruments,
  rowIndex,
}: {
  slots: ReadonlyArray<ColumnSlot>;
  instruments: SqlResultInstruments;
  rowIndex: number;
}) {
  const { t, i18n } = useTranslation();
  const { summaries, rowCount, skipped, labelColumn } = instruments;
  const num = (value: number) => formatNumber(value, i18n.language);
  return (
    <tr aria-rowindex={rowIndex} data-testid="sql-result-summary" style={{ height: SUMMARY_HEIGHT }} className="border-t border-border-default">
      {slots.map((slot) => {
        if ('gap' in slot) return <td key={slot.key} role="presentation" aria-hidden="true" colSpan={slot.gap} />;
        const { col, index } = slot;
        const key = columnKey(col);
        const summary = summaries.get(key);
        const label = key === labelColumn;
        return (
          <td
            key={key}
            role="gridcell"
            aria-colindex={index + 1}
            data-column={key}
            data-summary={summary?.kind}
            className={`max-w-[32rem] truncate px-2.5 align-middle ${summary ? 'text-right tabular-nums' : ''}`}
          >
            {label ? (
              <span data-testid="sql-result-summary-count" className={`text-fg-muted ${summary ? 'mr-3' : ''}`}>
                <span aria-hidden="true" className="mr-2 text-fg-subtle">
                  Σ
                </span>
                {skipped > 0
                  ? t('sqlWorkspace.grid.summary.rowsFirst', { count: rowCount, formatted: num(rowCount), total: num(rowCount + skipped) })
                  : t('sqlWorkspace.grid.summary.rows', { count: rowCount, formatted: num(rowCount) })}
              </span>
            ) : null}
            {summary ? (
              <>
                <span className={summary.kind === 'avg' ? 'mr-1.5 text-fg-muted' : 'sr-only'}>
                  {t(summary.kind === 'avg' ? 'sqlWorkspace.grid.summary.avg' : 'sqlWorkspace.grid.summary.sum')}
                </span>
                <span className="font-semibold text-fg-base">{formatSummary(summary, i18n.language)}</span>
              </>
            ) : null}
          </td>
        );
      })}
    </tr>
  );
});

/** The edit items a cell's menu starts with: edit and NULL for an editable cell, then duplicate and delete or restore. */
function editActionsFor(editing: SqlGridEditing, row: Record<string, unknown>, column: string) {
  const deleted = (row as ShownRow)[DELETED] === true;
  return EDIT_ACTIONS.filter(({ id }) => (id === 'edit-cell' ? editing.canEdit(row, column) : id === 'set-null' ? editing.canSetNull(row, column) : !(deleted && id === 'duplicate-row'))).map((action) =>
    action.id === 'delete-row' && deleted ? { ...action, labelKey: 'sqlWorkspace.edits.menu.restore' } : action
  );
}

export function SqlVirtualGrid({
  columns,
  columnLabels,
  rows,
  sort,
  onSort,
  selected,
  onSelect,
  onCellAction,
  onCopyRow,
  linkedColumns,
  onFollowLink,
  editing,
  stats,
  instruments,
}: {
  columns: ReadonlyArray<SqlColumnMetadata>;
  columnLabels?: ReadonlyMap<string, string>;
  rows: ReadonlyArray<Record<string, unknown>>;
  sort: SqlSortState;
  onSort: (column: string) => void;
  selected: SqlGridCell | null;
  onSelect: (cell: SqlGridCell | null) => void;
  onCellAction: (action: SqlCellAction, cell: SqlGridCell) => void;
  onCopyRow: (row: number) => void;
  /** Foreign-key columns; their non-null cells link to the referenced row. */
  linkedColumns?: ReadonlySet<string>;
  onFollowLink?: (column: string, value: unknown) => void;
  editing?: SqlGridEditing;
  /** Column stats for the header's type line; absent while the column rail shows them. */
  stats?: ReadonlyArray<SqlColumnStats>;
  /** Bar scales and the Σ row, worked out over the loaded rows. */
  instruments?: SqlResultInstruments;
}) {
  const { t, i18n } = useTranslation();
  const [editor, setEditor] = useState<{ row: number; column: string; value: string; target: Record<string, unknown>; wasEmpty: boolean } | null>(null);
  const editorRef = useRef(editor);
  useLayoutEffect(() => {
    editorRef.current = editor;
  }, [editor]);
  /** Double-click and Enter edit a cell that can be edited, and open the value otherwise. */
  const openCell = (cell: SqlGridCell) => {
    const row = rows[cell.row];
    if (editing && row && editing.canEdit(row, cell.column)) {
      const text = cellText(readRowCell(row, cell.column));
      setEditor({ ...cell, value: text ?? '', target: row, wasEmpty: text === null });
    } else onCellAction('open-value', cell);
  };
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ scrollTop: 0, scrollLeft: 0, height: 0, width: 0, headerHeight: 0 });
  const [menu, setMenu] = useState<{ cell: SqlGridCell; x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const typed = useMemo(
    () =>
      columns.map((col, index): TypedColumn => {
        const duckType = arrowTypeToDuckDb(col.type);
        return { col, duckType, numeric: isNumericSqlType(duckType), index };
      }),
    [columns]
  );

  const grouped = useMemo(
    () =>
      new Set(
        typed
          .filter(({ col, numeric }) => numeric && !linkedColumns?.has(columnKey(col)) && groupsDigits(col.name))
          .map(({ col }) => columnKey(col))
      ),
    [typed, linkedColumns]
  );

  // Kept while their entries match, so a new rows array (filter, Load more, a staged edit) with the same bars leaves unchanged rows memoized.
  const fractionKey = useMemo(() => JSON.stringify([...(instruments?.fractions ?? [])]), [instruments]);
  const fractions = useMemo(() => new Set<string>(JSON.parse(fractionKey)), [fractionKey]);
  const scaleKey = useMemo(() => JSON.stringify([...(instruments?.scales ?? [])]), [instruments]);
  const scales = useMemo(() => new Map<string, number>(JSON.parse(scaleKey)), [scaleKey]);
  // The sticky Σ row steps aside on a grid too short to show a whole row beside it and the header.
  const summaryFits = viewport.height === 0 || viewport.height - viewport.headerHeight >= SUMMARY_HEIGHT + ROW_HEIGHT;
  const summary = summaryFits && instruments && instruments.summaries.size > 0 && instruments.rowCount > 1 ? instruments : null;
  const statsByKey = useMemo(() => (stats ? new Map(stats.map((column) => [column.key, column])) : undefined), [stats]);

  // Only the column set: a sort, filter or Load more must not move columns.
  const plan = useMemo(
    () => (typed.length > MAX_AUTO_LAYOUT_COLUMNS ? planColumns(typed, rows, fractions, linkedColumns) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [typed]
  );
  const colgroup = useMemo(
    () => (plan ? <colgroup>{plan.widths.map((width, column) => <col key={column} style={{ width }} />)}</colgroup> : null),
    [plan]
  );
  const columnWindow = plan
    ? fixedColumnWindow({ offsets: plan.offsets, scrollLeft: viewport.scrollLeft, viewportWidth: viewport.width, overscan: COLUMN_OVERSCAN })
    : null;
  const firstColumn = columnWindow?.start ?? 0;
  const lastColumn = columnWindow?.end ?? typed.length - 1;
  const slots = useMemo<ReadonlyArray<ColumnSlot>>(
    () => (plan ? columnSlots(typed, firstColumn, lastColumn) : typed),
    [plan, typed, firstColumn, lastColumn]
  );
  // The open editor's cell stays mounted when scrolled away sideways, so it keeps focus and its keys.
  const editorColumn = plan && editor ? typed.findIndex(({ col }) => columnKey(col) === editor.column) : -1;
  const editorSlots = useMemo(
    () => (editorColumn < 0 ? slots : columnSlots(typed, firstColumn, lastColumn, editorColumn)),
    [editorColumn, slots, typed, firstColumn, lastColumn]
  );

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const measure = () => setViewport(readViewport(node));
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = (event: Event) => {
      if (event instanceof globalThis.KeyboardEvent && event.key !== 'Escape') return;
      if (event.type === 'pointerdown' && menuRef.current?.contains(event.target as Node)) return;
      setMenu(null);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [menu]);

  const slice = fixedRowWindow({
    count: rows.length,
    rowHeight: ROW_HEIGHT,
    scrollTop: viewport.scrollTop,
    viewportHeight: viewport.height,
    overscan: OVERSCAN,
  });

  // Keep the selected cell in view as the arrow keys move it.
  const revealRow = (row: number) => {
    const node = scrollRef.current;
    if (!node) return;
    const top = row * ROW_HEIGHT;
    const table = node.querySelector('table');
    const headerHeight = table?.tHead?.offsetHeight ?? 0;
    const footerHeight = table?.tFoot?.offsetHeight ?? 0;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (top + ROW_HEIGHT > node.scrollTop + node.clientHeight - headerHeight - footerHeight) {
      node.scrollTop = top + ROW_HEIGHT - node.clientHeight + headerHeight + footerHeight;
    }
  };

  // Reads the header cell, mounted for every column in either layout.
  const revealColumn = (column: number) => {
    const node = scrollRef.current;
    const cell = node?.querySelector('table')?.tHead?.rows[0]?.cells[column];
    if (!node || !cell) return;
    const left = cell.offsetLeft;
    const right = left + cell.offsetWidth;
    if (left < node.scrollLeft) node.scrollLeft = left;
    else if (right > node.scrollLeft + node.clientWidth) node.scrollLeft = Math.min(left, right - node.clientWidth);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0 || typed.length === 0) return;
    const current = selected ?? { row: -1, column: columnKey(typed[0]!.col) };
    const colIndex = Math.max(0, typed.findIndex(({ col }) => columnKey(col) === current.column));
    const move = (row: number, col: number) => {
      const nextColumn = Math.min(typed.length - 1, Math.max(0, col));
      const next = { row: Math.min(rows.length - 1, Math.max(0, row)), column: columnKey(typed[nextColumn]!.col) };
      onSelect(next);
      revealRow(next.row);
      revealColumn(nextColumn);
      if (scrollRef.current) setViewport(readViewport(scrollRef.current));
    };
    if (event.key === 'ArrowDown') move(current.row + 1, colIndex);
    else if (event.key === 'ArrowUp') move(current.row < 0 ? 0 : current.row - 1, colIndex);
    else if (event.key === 'ArrowRight' && selected) move(current.row, colIndex + 1);
    else if (event.key === 'ArrowLeft' && selected) move(current.row, colIndex - 1);
    else if (event.key === 'Enter' && selected) {
      if (event.shiftKey) onCellAction('open-value', selected);
      else openCell(selected);
    }
    else if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && selected) {
      const rect = scrollRef.current?.getBoundingClientRect();
      setMenu({ cell: selected, x: (rect?.left ?? 0) + 40, y: (rect?.top ?? 0) + 40 });
    } else {
      const isCopy = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c';
      // A text selection in the grid copies as text, the platform default.
      if (isCopy && selected && (globalThis.getSelection?.()?.toString() ?? '') === '') onCopyRow(selected.row);
      else return;
    }
    event.preventDefault();
  };

  const openMenu = (event: MouseEvent, cell: SqlGridCell) => {
    event.preventDefault();
    onSelect(cell);
    setMenu({ cell, x: event.clientX, y: event.clientY });
  };

  // Rows get one stable set of handlers that read the latest props, so a re-render skips them.
  const latest = useRef({ onSort, onSelect, onCellAction, onFollowLink, openMenu, selected, typed, openCell, editing });
  useLayoutEffect(() => {
    latest.current = { onSort, onSelect, onCellAction, onFollowLink, openMenu, selected, typed, openCell, editing };
  });
  const rowActions = useMemo<RowActions>(
    () => ({
      sort: (column) => latest.current.onSort(column),
      select: (event, index) => {
        const { selected: current, typed: shown } = latest.current;
        const td = (event.target as HTMLElement).closest('td');
        const attr = td ? td.getAttribute('data-column') : null;
        const column = attr !== null ? attr : (current?.column ?? (shown[0] ? columnKey(shown[0].col) : undefined));
        if (column !== undefined) latest.current.onSelect({ row: index, column });
      },
      open: (index, column) => latest.current.openCell({ row: index, column }),
      menu: (event, cell) => latest.current.openMenu(event, cell),
      follow: (column, value) => latest.current.onFollowLink?.(column, value),
      draft: (value) => setEditor((current) => (current ? { ...current, value } : current)),
      save: () => {
        const current = editorRef.current;
        if (!current) return;
        editorRef.current = null;
        setEditor(null);
        // A NULL or default cell left empty stays as it was, not an empty string.
        if (!(current.wasEmpty && current.value === '')) latest.current.editing?.onEditCell(current.target, current.column, current.value);
        scrollRef.current?.focus();
      },
      cancel: () => {
        editorRef.current = null;
        setEditor(null);
        scrollRef.current?.focus();
      },
    }),
    []
  );

  return (
    <div
      ref={scrollRef}
      data-testid="sql-result-preview-table-container"
      tabIndex={rows.length > 0 ? 0 : undefined}
      aria-label={t('sqlWorkspace.grid.ariaLabel')}
      onKeyDown={handleKeyDown}
      onScroll={(event) => setViewport(readViewport(event.currentTarget))}
      className="min-h-[4.5rem] flex-1 overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
    >
      <table
        data-testid="sql-result-preview-table"
        role="grid"
        aria-rowcount={rows.length + (summary ? 2 : 1)}
        aria-colcount={typed.length}
        // Columns share whatever width the pane has left, so the grid and its Σ row span it.
        style={plan ? { width: plan.offsets[plan.offsets.length - 1], minWidth: '100%' } : undefined}
        className={cn('border-collapse font-mono text-caption', plan ? 'table-fixed' : 'w-max min-w-full')}
      >
        {colgroup}
        <GridHeader typed={typed} sort={sort} linkedColumns={linkedColumns} stats={statsByKey} {...(columnLabels ? { columnLabels } : {})} onSort={rowActions.sort} />
        <tbody>
          {slice.top > 0 ? <tr aria-hidden="true" style={{ height: slice.top }} /> : null}
          {rows.slice(slice.start, slice.end + 1).map((row, offset) => {
            const index = slice.start + offset;
            return (
              <GridRow
                key={index}
                row={row}
                index={index}
                slots={editor?.row === index ? editorSlots : slots}
                selectedColumn={selected?.row === index ? selected.column : null}
                linkedColumns={linkedColumns}
                canFollow={onFollowLink !== undefined}
                actions={rowActions}
                editor={editor?.row === index ? { column: editor.column, value: editor.value } : null}
                fractions={fractions}
                scales={scales}
                grouped={grouped}
                language={i18n.language}
              />
            );
          })}
          {slice.bottom > 0 ? <tr aria-hidden="true" style={{ height: slice.bottom }} /> : null}
        </tbody>
        {summary ? (
          <tfoot className="sticky bottom-0 z-10 bg-bg-panel">
            <SummaryRow
              slots={slots}
              instruments={summary}
              rowIndex={rows.length + 2}
            />
          </tfoot>
        ) : null}
      </table>
      {menu
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              data-testid="sql-cell-menu"
              style={{ position: 'fixed', left: Math.min(menu.x, globalThis.innerWidth - 220), top: Math.min(menu.y, globalThis.innerHeight - (editing ? 300 : 190)) }}
              className="z-50 w-[210px] rounded-lg border border-border-default bg-bg-panel p-1 text-body-sm shadow-lg"
            >
              {[...(editing && rows[menu.cell.row] ? editActionsFor(editing, rows[menu.cell.row]!, menu.cell.column) : []), ...CELL_ACTIONS].map(({ id, labelKey }) => (
                <button
                  key={id}
                  type="button"
                  role="menuitem"
                  data-testid={`sql-cell-menu-${id}`}
                  onClick={() => {
                    setMenu(null);
                    if (id === 'edit-cell') openCell(menu.cell);
                    else onCellAction(id, menu.cell);
                  }}
                  className="flex h-[26px] w-full items-center justify-between gap-2 rounded px-2 text-left text-fg-base hover:bg-bg-panel-alt focus-visible:bg-bg-panel-alt focus-visible:outline-none"
                >
                  {t(labelKey)}
                  {id === 'copy-row' ? (
                    <kbd data-testid="sql-cell-menu-copy-row-keys" className="font-mono text-micro text-fg-muted">
                      {formatShortcutCombo(COPY_ROW_COMBO, currentShortcutDisplayPlatform())}
                    </kbd>
                  ) : null}
                </button>
              ))}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}
