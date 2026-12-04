import { registerNotebookDocumentDraft } from '../../stores/notebookDocumentDrafts';
/**
 * Single code-cell row.
 *
 * Layout:
 *   - Header: language badge + cell index + status pill + action row
 *     (Run cell / Move up / Move down / Delete cell).
 *   - Body: active Monaco editor, or a cheap static colorized preview.
 *   - Outputs: stdout (foreground) + stderr (error tone) inline below
 *     the source.
 *
 * Code cells use a mount-virtualized Monaco editor — the
 * surface contract (source string, language, run handler) stays unchanged.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, BarChart3, ChevronDown, ChevronRight, Play, Trash2 } from 'lucide-react';
import '../../i18n/notebookCatalog';
import {
  isValidNotebookOutputVar,
  type NotebookCellLanguage,
  type NotebookCodeCellV1,
} from '../../../shared/notebook';
import { sqlChartInputFromRichTable } from '../../../shared/sqlChartSpec';
import type { NotebookCellRunStatus } from '../../stores/notebookStore';
import { detectAutoTable, type RichOutputTable } from '../../../shared/richOutput';
import { RichTableGrid } from '../Console/RichTableGrid';
import { SqlChartView } from '../SqlWorkspace/SqlChartView';
import { cn } from '../../utils/cn';
import { languageLabel } from '../../utils/languageMeta';
import { ResultHeader, type ResultHeaderNumeral } from '../ui/ResultHeader';
import { formatRunDuration, splitRunDuration } from '../../utils/timeLabels';
import '../ui/identity.css';
import { getNotebookCellAutoSaveDebounceMs } from './notebookCellEditorTiming';
import { NotebookCellEditor } from './NotebookCellEditor';
import { NotebookLanguagePicker } from './NotebookLanguagePicker';
import { ExplainErrorButton } from '../AI/ExplainErrorButton';
import { useEntitlement } from '../../hooks/useEntitlement';
import { useSettingsStore } from '../../stores/settingsStore';
import { NotebookCellAnswers } from './NotebookCellAnswers';
import { Tooltip } from '../ui/chrome';
import { ICON_BUTTON_BOX, ICON_GLYPH } from '../ui/iconScale';
import type { NotebookCellLeader } from './NotebookCellEditor';
import { answersByLine, lineLength, notebookLineHeight } from './notebookAnswerView';
import { NOTEBOOK_CELL_EDITOR_MAX_HEIGHT } from './notebookViewModel';
import { hasNotebookExecutionEvidence } from '../../stores/notebookReactivity';

/** The last line with code on it (1-based), or 0 for an empty cell. */
function lastCodeLine(lines: ReadonlyArray<string>): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) if (lines[index]!.trim()) return index + 1;
  return 0;
}

export interface NotebookCodeCellRowProps {
  readonly notebookTabId?: string;
  readonly cell: NotebookCodeCellV1;
  readonly cellIndex: number;
  readonly status: NotebookCellRunStatus;
  /**
   * Last-run latency in ms: the output header's numeral when that header shows,
   * otherwise appended to the cell's status badge. Omitted until the cell has run.
   */
  readonly durationMs?: number;
  /**
   * inter-cell variable flow surfaced as header chips:
   * `uses` (identifiers consumed from earlier cells) and `produces`
   * (top-level declarations this run added to the sandbox).
   */
  readonly varFlow?: {
    readonly uses: ReadonlyArray<string>;
    readonly produces: ReadonlyArray<string>;
  };
  /**
   * Signal-Slate — the Jupyter `[N]` execution-order stamp for this
   * cell (null until it has run). Rendered in the header next to the
   * status chip, mirroring Jupyter's `In [N]:` gutter.
   */
  readonly executionOrder?: number | null;
  /** A stale cell its own edit invalidated: Run runs it in place instead of Refresh cell. */
  readonly runsInPlace?: boolean;
  /**
   * Signal-Slate — true when this is the active cell (keyboard target).
   * Drives the active outline + the Command/Edit mode label.
   */
  readonly isActive: boolean;
  /**
   * command-mode "enter edit" signal. The
   * view bumps a `{ cellId, nonce }` request (Jupyter Enter / run-and-
   * advance / insert-below); when this cell's nonce changes the row mounts
   * its Monaco editor. `null` when no request targets this cell. The nonce
   * (not a boolean) lets a repeat-Enter on the already-active cell re-arm.
   */
  readonly editRequestNonce?: number | null;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly disabled: boolean;
  /** Mark this cell active (mouse / focus). */
  onActivate: (cellId: string) => void;
  onSourceChange: (cellId: string, source: string) => void;
  onRunCell: (cellId: string) => void;
  /**
   * Jupyter-parity keybind — `Shift+Enter` runs the cell then moves
   * focus to the next cell (creating one when this is the last). Falls
   * back to a plain in-place run when not provided.
   */
  onRunAndAdvance?: (cellId: string) => void;
  /**
   * Jupyter-parity keybind — `Alt+Enter` runs the cell then inserts a
   * fresh code cell directly below + focuses it. Falls back to a plain
   * in-place run when not provided.
   */
  onRunAndInsertBelow?: (cellId: string) => void;
  onMoveUp: (cellId: string) => void;
  onMoveDown: (cellId: string) => void;
  onDelete: (cellId: string) => void;
  /** Change this cell's language via the header selector. */
  onLanguageChange: (cellId: string, language: NotebookCellLanguage) => void;
  /** Upstream cross-cell variables available to this JS/TS/Python cell. */
  readonly availableVars?: ReadonlyArray<string>;
  /** Bind or clear the optional cross-cell output variable name on a SQL cell. */
  onOutputVarChange?: (cellId: string, outputVar: string | null) => void;
}


/** The output header's numeral: the run time, red when the cell failed. */
function latencyNumeral(durationMs: number, status: NotebookCellRunStatus): ResultHeaderNumeral {
  const { value, unit } = splitRunDuration(durationMs);
  return {
    value,
    unit: unit ?? undefined,
    tone: status === 'error' ? 'error' : 'neutral',
    attributes: { 'data-testid': 'notebook-code-cell-output-latency' },
  };
}

/**
 * Try to upgrade a plain-text output to a rich table. Only a
 * string that trims to a JSON array of homogeneous plain objects
 * qualifies (a terminal-expression array, `console.log([{…}])`, or a
 * Python `print` of a JSON list). Returns `null` for everything else —
 * a fast `[`-prefix guard keeps the common non-array case off the
 * `JSON.parse` path.
 */
function tableFromOutputText(text: string): RichOutputTable | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed[0] !== '[') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  return detectAutoTable(parsed);
}

function NotebookCodeCellRowImpl({
  notebookTabId,
  cell,
  cellIndex,
  status,
  durationMs,
  varFlow,
  executionOrder = null,
  runsInPlace = false,
  isActive,
  editRequestNonce = null,
  canMoveUp,
  canMoveDown,
  disabled,
  onActivate,
  onSourceChange,
  onRunCell,
  onRunAndAdvance,
  onRunAndInsertBelow,
  onMoveUp,
  onMoveDown,
  onDelete,
  onLanguageChange,
  availableVars,
  onOutputVarChange,
}: NotebookCodeCellRowProps) {
  const { t } = useTranslation();
  const shellRef = useRef<HTMLElement | null>(null);
  const label = languageLabel(cell.language);
  const cellName = t('notebook.cell.indexLabel', { index: cellIndex + 1 });
  // "Explain this error": on an errored cell, LOCAL_AI users get the
  // consent-gated AI trigger (shared ExplainErrorButton owns the dialog +
  // open state). `canExplainError` gates the wrapper so Free users don't get
  // an empty padded slot.
  const canExplainError = useEntitlement('LOCAL_AI');
  // Signal-Slate — derived mode for the active cell. EDIT when the live
  // Monaco editor is mounted (the caret is in the cell); COMMAND when only
  // the static view shows and focus sits on the shell. The header label and
  // the edit tint read off this.
  const [editing, setEditing] = useState(false);
  const mode: 'command' | 'edit' = editing ? 'edit' : 'command';

  // Keep the source in local React state and
  // debounce the persisted-store write, exactly like
  // `SqlQueryEditor` / `HttpRequestEditor`. Previously every keystroke
  // called `onSourceChange` → `updateCellSource`, which writes the
  // localStorage-persisted `notebookStore` AND re-renders every sibling
  // cell (the `notebook.cells` array reference changes on each char).
  // Now the store only sees a write after `getNotebookCellAutoSaveDebounceMs()`
  // of quiet, so typing in one cell neither persists per-char nor
  // churns its siblings.
  const [source, setSource] = useState<string>(cell.source);
  const [outputVarDraft, setOutputVarDraft] = useState<string>(cell.outputVar ?? '');
  const lastSavedRef = useRef<string>(cell.source);
  const latestSourceRef = useRef<string>(cell.source);
  const latestOutputVarRef = useRef<string>(cell.outputVar ?? '');
  const lastSavedOutputVarRef = useRef<string>(cell.outputVar ?? '');
  const latestOnSourceChangeRef = useRef(onSourceChange);
  const latestOnOutputVarChangeRef = useRef(onOutputVarChange);
  // The id of the cell the pending draft was typed into, captured at
  // schedule time. The flush reads THIS id (not the live `cell.id`
  // prop) so a flush that fires after the row rebinds to a different
  // cell still lands on the cell the edit was typed into. The store
  // no-ops writes to unknown / mismatched ids, so a flush after the
  // cell is deleted is harmless.
  const pendingTargetIdRef = useRef<string>(cell.id);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    latestOnSourceChangeRef.current = onSourceChange;
  }, [onSourceChange]);

  useEffect(() => {
    latestOnOutputVarChangeRef.current = onOutputVarChange;
  }, [onOutputVarChange]);

  useEffect(() => {
    latestSourceRef.current = source;
  }, [source]);

  const flushPendingOutputVar = useCallback(() => {
    const handler = latestOnOutputVarChangeRef.current;
    if (!handler) return;
    const trimmed = latestOutputVarRef.current.trim();
    if (trimmed === lastSavedOutputVarRef.current) return;
    if (trimmed.length > 0 && !isValidNotebookOutputVar(trimmed)) {
      if (lastSavedOutputVarRef.current.length > 0) {
        handler(pendingTargetIdRef.current, null);
        lastSavedOutputVarRef.current = '';
      }
      return;
    }
    handler(pendingTargetIdRef.current, trimmed.length > 0 ? trimmed : null);
    lastSavedOutputVarRef.current = trimmed;
  }, []);

  // Flush the pending draft to the cell it was typed into. Stable
  // identity (no deps) so the cell-switch + unmount effects can call it
  // without re-arming on every render.
  const flushPendingSource = useCallback(() => {
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    const latest = latestSourceRef.current;
    if (latest !== lastSavedRef.current) {
      latestOnSourceChangeRef.current(pendingTargetIdRef.current, latest);
      lastSavedRef.current = latest;
    }
    flushPendingOutputVar();
  }, [flushPendingOutputVar]);

  // Sync the local draft when the row rebinds to a different cell or
  // when an external edit (run output never touches source; reorder /
  // rehydrate can) changes `cell.source` out from under us. Flush the
  // previous cell's pending draft FIRST so it lands on the cell it was
  // typed into before we adopt the new value.
  useEffect(
    () =>
      notebookTabId ? registerNotebookDocumentDraft(notebookTabId, flushPendingSource) : undefined,
    [notebookTabId, flushPendingSource]
  );

  const lastCellIdRef = useRef<string>(cell.id);
  useEffect(() => {
    if (lastCellIdRef.current !== cell.id) {
      flushPendingSource();
      lastCellIdRef.current = cell.id;
    }
    if (cell.source !== lastSavedRef.current) {
      setSource(cell.source);
      latestSourceRef.current = cell.source;
      lastSavedRef.current = cell.source;
      pendingTargetIdRef.current = cell.id;
    }
    const externalVar = cell.outputVar ?? '';
    if (externalVar !== lastSavedOutputVarRef.current) {
      setOutputVarDraft(externalVar);
      latestOutputVarRef.current = externalVar;
      lastSavedOutputVarRef.current = externalVar;
      pendingTargetIdRef.current = cell.id;
    }
  }, [cell.id, cell.outputVar, cell.source, flushPendingSource]);

  // Flush on unmount (tab close, panel teardown, cell delete) so an
  // edit typed <debounce before the row unmounts still persists.
  useEffect(() => {
    return () => {
      flushPendingSource();
    };
  }, [flushPendingSource]);

  const refreshes = status === 'stale' && !runsInPlace;
  const handleSourceChange = useCallback(
    (next: string) => {
      setSource(next);
      latestSourceRef.current = next;
      // Capture the cell being edited NOW so a later flush targets it.
      pendingTargetIdRef.current = cell.id;
      if (debounceRef.current !== null) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null;
        flushPendingSource();
      }, getNotebookCellAutoSaveDebounceMs());
    },
    // Listed for oxlint's preserve-manual-memoization rule; the setter is stable.
    [cell.id, flushPendingSource, setSource]
  );

  // Run reads the cell source from the persisted store
  // (`useNotebookRun` → `getNotebookForTab`), so any pending debounced
  // draft MUST be flushed synchronously before a run fires — otherwise
  // a Cmd+Enter <debounce after the last keystroke would run stale
  // source. Mirrors `SqlQueryEditor.handleRun`'s flush-before-run.
  const runWithFlush = useCallback(
    (run: (cellId: string) => void) => {
      flushPendingSource();
      run(cell.id);
    },
    [cell.id, flushPendingSource]
  );
  // The output is a view toggle; while the lines answer, it starts folded.
  const trimmedOutputVar = outputVarDraft.trim();
  const outputVarInvalid =
    trimmedOutputVar.length > 0 && !isValidNotebookOutputVar(trimmedOutputVar);

  const insertAvailableVar = (varName: string) => {
    const current = latestSourceRef.current;
    const next =
      current.trim().length === 0
        ? cell.language === 'python'
          ? `len(${varName}), ${varName}[:5]`
          : `${varName}.slice(0, 5);`
        : `${current.replace(/\n+$/u, '')}\n${varName}`;
    setSource(next);
    latestSourceRef.current = next;
    pendingTargetIdRef.current = cell.id;
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    onSourceChange(cell.id, next);
    lastSavedRef.current = next;
  };
  const answers = cell.answers;
  const hasAnswers = answers !== undefined;
  const [collapseOverride, setCollapseOverride] = useState<boolean | null>(null);
  const [showSqlChart, setShowSqlChart] = useState(false);
  const outputsCollapsed = collapseOverride ?? hasAnswers;
  const toggleOutputs = () => setCollapseOverride(!outputsCollapsed);
  const hasOutputs = cell.outputs.length > 0;
  const explainsError = status === 'error' && canExplainError;
  const fontSize = useSettingsStore(s => s.fontSize);
  const lineHeight = notebookLineHeight(fontSize);
  const outputTables = useMemo(
    () => cell.outputs.map(output => (output.stream === 'stdout' ? tableFromOutputText(output.text) : null)),
    [cell.outputs]
  );
  const answerRows = useMemo(() => (answers ? answersByLine(answers) : []), [answers]);
  const neverRan = !hasNotebookExecutionEvidence(cell, status, executionOrder ?? undefined);
  // A cell that never ran has no answers to pin, so its hint follows the draft.
  const answerSource = neverRan ? source : cell.source;
  const { leaders, lineCount, hintLine, lines } = useMemo(() => {
    const lines = answerSource.split('\n');
    const hint = neverRan ? lastCodeLine(lines) : 0;
    const answered: ReadonlyArray<{ line: number; kind?: string }> = hint ? [{ line: hint }] : answerRows;
    const placed: NotebookCellLeader[] = answered.map(answer => ({
      line: answer.line,
      chars: lineLength(lines[answer.line - 1] ?? ''),
      ...(answer.kind === 'error' ? { tone: 'error' as const } : {}),
    }));
    return { leaders: placed, lineCount: lines.length, hintLine: hint, lines };
  }, [answerRows, answerSource, neverRan]);
  // Answers belong to the source they ran; a draft not yet saved moves the lines.
  // An editor taller than its cap scrolls inside, where the column cannot follow.
  const answerColumn =
    ((hasAnswers && source === cell.source) || hintLine > 0) &&
    !(editing && lineCount * lineHeight + 16 > NOTEBOOK_CELL_EDITOR_MAX_HEIGHT);
  const showAnswers = hasAnswers && answerColumn;
  const answerTable = answerRows.some(answer => answer.kind === 'result')
    ? (outputTables.find(table => table !== null) ?? null)
    : null;
  const sqlChartTable = useMemo(
    () =>
      cell.language === 'sql'
        ? (outputTables.find(table => table !== null && table.rows.length > 0) ?? null)
        : null,
    [cell.language, outputTables]
  );
  const sqlChartInput = useMemo(
    () => (sqlChartTable ? sqlChartInputFromRichTable(sqlChartTable) : null),
    [sqlChartTable]
  );
  // While the cell is running we keep the bare output list (no header):
  // the top cell-header chip already owns the spinner, and a "Success"
  // badge would be premature. The header reappears once a terminal
  // status (ok / error / stopped) lands.
  const showOutputHeader = hasOutputs && status !== 'running';
  const outputsRegionId = `${cell.id}-outputs`;
  // Derived latency + variable-flow display values. Latency
  // only shows once a run has produced a finite, terminal timing; we
  // hide it while `running` so the badge doesn't flash a stale number.
  const hasLatency =
    typeof durationMs === 'number' &&
    Number.isFinite(durationMs) &&
    status !== 'running' &&
    status !== 'idle';
  const outputHeaderShown = hasOutputs && showOutputHeader && !showAnswers;
  // The output header carries the time as its numeral; the cell badge drops it then.
  const latencyLabel = hasLatency && !outputHeaderShown ? formatRunDuration(durationMs) : null;
  const outputNumeral = hasLatency && outputHeaderShown ? latencyNumeral(durationMs, status) : null;
  const usesKeys = varFlow?.uses ?? [];
  const producesKeys = varFlow?.produces ?? [];

  // command-mode "enter edit" requests
  // (Jupyter Enter / run-and-advance / insert-below) flow in as a bumped
  // nonce; mount the Monaco editor in response (it focuses itself on mount).
  // Match NotebookMarkdownCellRow: depend ONLY on the nonce.
  //   - Do NOT gate on `disabled` / `status`: `disabled` is the GLOBAL
  //     `isAnyCellRunning`, so gating it makes Shift+Enter advance fail to
  //     open the next cell whenever ANY cell is running (the next cell is
  //     not the one running). Advancing into a cell mid-run must still open
  //     it — Monaco mounts read-only via the `disabled` prop.
  //   - Do NOT put `disabled` / `status` in the deps: a later run-status
  //     change would otherwise re-fire this effect on a stale nonce and
  //     re-open a cell the user had escaped out of.
  // The flip is deferred a frame so React's set-state-in-effect rule stays
  // quiet without changing the visible command-mode flow.
  useEffect(() => {
    if (editRequestNonce === null) return undefined;
    const frame = requestAnimationFrame(() => setEditing(true));
    return () => cancelAnimationFrame(frame);
  }, [editRequestNonce]);

  return (
    <div className="flex items-start">
    <NotebookRunMargin executionOrder={executionOrder} />
    <article
      ref={shellRef}
      data-testid="notebook-code-cell-row"
      data-notebook-cell-shell="true"
      data-cell-id={cell.id}
      data-cell-kind="code"
      data-status={status}
      data-cell-mode={isActive ? mode : undefined}
      data-active={isActive ? 'true' : undefined}
      // Command mode lives on the shell: a `tabIndex=-1` element that
      // takes focus when the user Escapes out of the editor or navigates
      // with j/k. The notebook's container `onKeyDown` reads command-mode
      // keys here (editable descendants swallow their own keys).
      tabIndex={-1}
      aria-label={cellName}
      onMouseDown={() => onActivate(cell.id)}
      onFocus={() => onActivate(cell.id)}
      className={cn(
        'notebook-cell-shell relative grid min-w-0 flex-1 gap-2 rounded-md border bg-background-elevated/60 p-3 pl-4 transition-colors outline-none',
        isActive ? 'border-primary/60 ring-1 ring-primary/25' : 'border-border/60',
        isActive && mode === 'edit' && 'bg-primary-soft/25',
        'focus-within:border-primary/60 focus-within:ring-1 focus-within:ring-primary/25'
      )}
    >
      <header className="notebook-cell-header">
        <div className="notebook-cell-header-lang min-w-0 flex-wrap">
          <NotebookLanguagePicker
            value={cell.language}
            cellName={cellName}
            disabled={disabled}
            onChange={nextLang => onLanguageChange(cell.id, nextLang)}
          />
          {cell.language === 'sql' ? (
            <>
              <span
                data-testid="notebook-sql-engine-badge"
                title={t('notebookCells.sqlEngineHint')}
                className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border-subtle bg-bg-inset px-2 font-mono text-micro text-fg-muted"
              >
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent" />
                {t('notebookCells.sqlEngineBadge')}
              </span>
              {onOutputVarChange ? (
                <label
                  title={
                    outputVarInvalid
                      ? t('notebookCells.sqlOutputVarInvalid')
                      : t('notebookCells.sqlOutputVarLabel')
                  }
                  className={cn(
                    'inline-flex h-6 items-center gap-1 rounded-md border bg-bg-inset px-1.5 font-mono text-micro transition-colors',
                    outputVarInvalid
                      ? 'border-error-fg/70 text-error-fg'
                      : 'border-border-subtle text-fg-subtle focus-within:border-border-strong'
                  )}
                >
                  <span>{t('notebookCells.sqlOutputVarPrefix')}</span>
                  <input
                    type="text"
                    spellCheck={false}
                    disabled={disabled}
                    value={outputVarDraft}
                    aria-label={t('notebookCells.sqlOutputVarLabel')}
                    aria-invalid={outputVarInvalid || undefined}
                    aria-describedby={
                      outputVarInvalid ? `${cell.id}-output-var-error` : undefined
                    }
                    placeholder={t('notebookCells.sqlOutputVarPlaceholder')}
                    data-testid="notebook-sql-output-var"
                    onChange={event => {
                      const next = event.target.value;
                      pendingTargetIdRef.current = cell.id;
                      setOutputVarDraft(next);
                      latestOutputVarRef.current = next;
                    }}
                    onBlur={flushPendingOutputVar}
                    onKeyDown={event => {
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        flushPendingOutputVar();
                        event.currentTarget.blur();
                        shellRef.current?.focus();
                        return;
                      }
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        flushPendingOutputVar();
                        if (event.metaKey || event.ctrlKey) {
                          runWithFlush(onRunCell);
                        }
                      }
                    }}
                    className="w-20 bg-transparent font-mono text-caption text-fg-base outline-none placeholder:text-fg-subtle/60"
                  />
                  {outputVarInvalid ? (
                    <span id={`${cell.id}-output-var-error`} role="alert" className="sr-only">
                      {t('notebookCells.sqlOutputVarInvalid')}
                    </span>
                  ) : null}
                </label>
              ) : null}
            </>
          ) : null}
        </div>
        {/* What this cell takes from earlier cells and what it leaves for later ones. */}
        {producesKeys.length > 0 || usesKeys.length > 0 ? (
          <div className="notebook-cell-header-chips">
            {producesKeys.length > 0 ? (
              <span data-testid="notebook-code-cell-produces" className="notebook-cell-chip">
                {t('notebook.cell.producesChip', { names: producesKeys.join(', ') })}
              </span>
            ) : null}
            {usesKeys.length > 0 ? (
              <span data-testid="notebook-code-cell-uses" className="notebook-cell-chip">
                {t('notebook.cell.usesChip', { names: usesKeys.join(', ') })}
              </span>
            ) : null}
          </div>
        ) : null}
        <div className="notebook-cell-header-state">
          {isActive ? (
            <span
              data-testid="notebook-cell-mode"
              data-mode={mode}
              className={cn(
                'notebook-cell-mode rounded px-1.5 text-micro font-semibold uppercase tracking-wider',
                mode === 'edit' ? 'bg-primary/15 text-primary' : 'bg-bg-panel-alt text-fg-subtle'
              )}
            >
              {t(mode === 'edit' ? 'notebook.command.modeEdit' : 'notebook.command.modeCommand')}
            </span>
          ) : null}
          {/* Before the first run the margin says so; the badge would repeat it. */}
          {neverRan ? null : (
            <span
              data-testid="notebook-code-cell-status"
              data-status={status}
              className="notebook-cell-status"
              title={status === 'stale' ? t('notebook.reactivity.cellStaleHint') : undefined}
            >
              <span aria-hidden="true" className="run-dot" data-run-dot={status} />
              {t(`notebook.status.${status}`)}
              {latencyLabel ? t('notebook.cell.latencySuffix', { duration: latencyLabel }) : ''}
            </span>
          )}
        </div>
        <div className="notebook-cell-header-actions">
          {/* One element in both states: a click that blurs the editor flips the label without moving the glyph. */}
          <Tooltip
            content={t(refreshes ? 'notebook.reactivity.refreshHint' : 'notebook.cell.runCell')}
            disabled={disabled || status === 'running'}
          >
            <button
              type="button"
              onClick={() => runWithFlush(onRunCell)}
              disabled={disabled || status === 'running'}
              aria-label={refreshes ? undefined : t('notebook.cell.runCell')}
              data-testid="notebook-code-cell-run"
              data-action={refreshes ? 'refresh' : 'run'}
              className={cn(
                'notebook-cell-run icon-button focus-ring disabled:cursor-not-allowed disabled:opacity-40',
                refreshes
                  ? 'h-5 gap-1.5 rounded border-border-default text-caption font-medium text-fg-base'
                  : ICON_BUTTON_BOX.sm
              )}
            >
              {/* Narrow cells keep only the glyph; the name stays for screen readers. */}
              {refreshes ? <span className="notebook-cell-refresh-label">{t('notebook.reactivity.refreshCell')}</span> : null}
              <Play size={ICON_GLYPH.sm} aria-hidden="true" />
            </button>
          </Tooltip>
          <button
            type="button"
            onClick={() => onMoveUp(cell.id)}
            disabled={!canMoveUp || disabled}
            aria-label={t('notebook.cell.moveUp')}
            data-testid="notebook-code-cell-move-up"
            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-strong/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowUp size={11} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onMoveDown(cell.id)}
            disabled={!canMoveDown || disabled}
            aria-label={t('notebook.cell.moveDown')}
            data-testid="notebook-code-cell-move-down"
            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-strong/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowDown size={11} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onDelete(cell.id)}
            disabled={disabled}
            aria-label={t('notebook.cell.delete')}
            data-testid="notebook-code-cell-delete"
            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-error-bg hover:text-error-fg disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Trash2 size={11} aria-hidden="true" />
          </button>
        </div>
      </header>
      {cell.language !== 'sql' && availableVars && availableVars.length > 0 ? (
        <div
          data-testid="notebook-cell-available-vars"
          className="flex flex-wrap items-center gap-1.5 text-micro text-fg-subtle"
        >
          <span>{t('notebookCells.availableVarsLabel')}</span>
          {availableVars.map(varName => (
            <button
              key={varName}
              type="button"
              disabled={disabled || status === 'running'}
              title={t('notebookCells.insertVarHint', { name: varName })}
              data-testid={`notebook-insert-var-${varName}`}
              onClick={() => insertAvailableVar(varName)}
              className="focus-ring inline-flex h-5 items-center rounded border border-border-default bg-bg-panel px-1.5 font-mono text-micro text-fg-base transition-colors hover:border-accent hover:text-accent-fg disabled:cursor-not-allowed disabled:opacity-40"
            >
              {varName}
            </button>
          ))}
        </div>
      ) : null}
      {/* The body is a Monaco editor while
          editing and a cheap colorized static view otherwise, so a large
          notebook never mounts more than ~1 editor. The run / Esc keybinds
          and the draft-flush-before-run contract are preserved through the
          callbacks below. A plain Enter inside Monaco inserts a newline. */}
      <div
        className="notebook-cell-body"
        data-answers={answerColumn ? 'true' : undefined}
        data-table={answerColumn && answerTable ? 'true' : undefined}
      >
      <NotebookCellEditor
        lineHeight={lineHeight}
        leaders={answerColumn && !editing ? leaders : undefined}
        cellId={cell.id}
        language={cell.language}
        value={source}
        editing={editing}
        disabled={disabled || status === 'running'}
        ariaLabel={t('notebook.cell.codeEditorLabel')}
        placeholder={t('notebook.cell.codeSourcePlaceholder', {
          language: label,
        })}
        onChange={handleSourceChange}
        onRequestEdit={() => {
          if (disabled || status === 'running') return;
          onActivate(cell.id);
          setEditing(true);
        }}
        onBlur={() => {
          setEditing(false);
          flushPendingSource();
        }}
        onRunInPlace={() => {
          if (disabled || status === 'running') return;
          runWithFlush(onRunCell);
        }}
        onRunAdvance={() => {
          if (disabled || status === 'running') return;
          runWithFlush(onRunAndAdvance ?? onRunCell);
        }}
        onRunInsertBelow={() => {
          if (disabled || status === 'running') return;
          runWithFlush(onRunAndInsertBelow ?? onRunCell);
        }}
        onEscape={() => {
          flushPendingSource();
          setEditing(false);
          shellRef.current?.focus();
        }}
      />
      {answerColumn ? (
        <NotebookCellAnswers
          rows={answerRows}
          hintLine={hintLine}
          lineCount={lineCount}
          lineHeight={lineHeight}
          language={cell.language}
          cellIndex={cellIndex}
          stale={status === 'stale'}
          runNumber={executionOrder}
          table={answerTable}
          sourceLines={lines}
        />
      ) : null}
      </div>
      {hasOutputs && showAnswers ? (
        <div className="flex items-center gap-2">
          <OutputToggle
            collapsed={outputsCollapsed}
            controls={outputsRegionId}
            onToggle={toggleOutputs}
            label={t('notebookAnswers.outputToggle', { count: cell.outputs.length })}
          />
          {sqlChartInput ? (
            <button
              type="button"
              aria-pressed={showSqlChart}
              onClick={() => setShowSqlChart(current => !current)}
              data-testid="notebook-sql-chart-toggle"
              className={cn(
                'focus-ring inline-flex h-6 items-center gap-1 rounded border px-2 text-micro font-medium transition-colors',
                showSqlChart
                  ? 'border-accent bg-accent-tint text-accent-fg'
                  : 'border-border-subtle bg-bg-panel text-fg-muted hover:border-border-default hover:text-fg-base'
              )}
            >
              <BarChart3 size={11} aria-hidden="true" />
              {t('notebookAnswers.chartToggle')}
            </button>
          ) : null}
        </div>
      ) : null}
      {showSqlChart && sqlChartInput ? (
        <div
          data-testid="notebook-sql-chart-panel"
          className="overflow-hidden rounded border border-border/40 bg-background-elevated/50"
        >
          <SqlChartView columns={sqlChartInput.columns} rows={sqlChartInput.rows} compact />
        </div>
      ) : null}
      {hasOutputs && !(showAnswers && outputsCollapsed && !explainsError) ? (
        <div className="overflow-hidden rounded border border-border/40 bg-background-elevated/50">
          {outputHeaderShown ? (
            <ResultHeader
              density="compact"
              workspace={cell.language === 'sql' ? 'sql' : 'code'}
              numeral={outputNumeral ?? undefined}
              meta={t('notebook.cell.outputMeta', { count: cell.outputs.length })}
              trailing={
                <div className="flex items-center gap-1.5">
                  {sqlChartInput ? (
                    <button
                      type="button"
                      aria-pressed={showSqlChart}
                      onClick={() => setShowSqlChart(current => !current)}
                      data-testid="notebook-sql-chart-toggle"
                      className={cn(
                        'focus-ring inline-flex h-5 items-center gap-1 rounded border px-1.5 text-micro font-medium transition-colors',
                        showSqlChart
                          ? 'border-accent bg-accent-tint text-accent-fg'
                          : 'border-border-subtle bg-bg-panel text-fg-muted hover:border-border-default hover:text-fg-base'
                      )}
                    >
                      <BarChart3 size={11} aria-hidden="true" />
                      {t('notebookAnswers.chartToggle')}
                    </button>
                  ) : null}
                  <OutputToggle
                    collapsed={outputsCollapsed}
                    controls={outputsRegionId}
                    onToggle={toggleOutputs}
                    ariaLabel={t(outputsCollapsed ? 'notebook.cell.expandOutput' : 'notebook.cell.collapseOutput')}
                  />
                </div>
              }
            />
          ) : null}
          {outputsCollapsed && (showOutputHeader || showAnswers) ? null : (
            <ul
              role="list"
              id={outputsRegionId}
              data-testid="notebook-code-cell-outputs"
              className="grid gap-0.5 p-2"
            >
              {cell.outputs.map((output, idx) => {
                // A stdout output that is a homogeneous JSON array of
                // objects renders as a table (mirroring the console's
                // auto-table), instead of raw JSON text. stderr always
                // stays plain error-toned text.
                const table = outputTables[idx] ?? null;
                if (table) {
                  return (
                    <li
                      key={`${cell.id}-output-${idx}`}
                      data-stream={output.stream}
                      data-rich="table"
                    >
                      <RichTableGrid payload={table} />
                    </li>
                  );
                }
                return (
                  <li
                    key={`${cell.id}-output-${idx}`}
                    data-stream={output.stream}
                    className={cn(
                      'whitespace-pre-wrap break-all font-mono text-caption',
                      output.stream === 'stderr' ? 'text-error-fg' : 'text-foreground'
                    )}
                  >
                    {output.text}
                  </li>
                );
              })}
            </ul>
          )}
          {explainsError ? (
            <div className="px-2 pb-2">
              <ExplainErrorButton
                errorMessage={cell.outputs
                  .filter(output => output.stream === 'stderr')
                  .map(output => output.text)
                  .join('\n')}
                code={cell.source}
                language={cell.language}
                onApplyFix={newCode => {
                  // Apply & re-run: write the suggestion through the SAME
                  // local-draft plumbing as typing (local state + refs), then
                  // persist immediately — bypassing the autosave debounce so
                  // the run below sees the new source in the store — and run.
                  setSource(newCode);
                  latestSourceRef.current = newCode;
                  pendingTargetIdRef.current = cell.id;
                  if (debounceRef.current !== null) {
                    clearTimeout(debounceRef.current);
                    debounceRef.current = null;
                  }
                  onSourceChange(cell.id, newCode);
                  lastSavedRef.current = newCode;
                  onRunCell(cell.id);
                }}
                testId="notebook-cell-explain-error"
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
    </div>
  );
}

/** Folds the output list; a text label in answer mode, an icon in the output header. */
function OutputToggle({
  collapsed,
  controls,
  onToggle,
  label,
  ariaLabel,
}: {
  readonly collapsed: boolean;
  readonly controls: string;
  readonly onToggle: () => void;
  readonly label?: string;
  readonly ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      aria-controls={controls}
      aria-label={ariaLabel}
      data-testid="notebook-code-cell-output-toggle"
      className={cn(
        'focus-ring inline-flex items-center rounded hover:bg-bg-panel-alt hover:text-fg-base',
        label
          ? 'h-6 gap-1 justify-self-start px-1.5 text-micro text-fg-muted'
          : 'h-5 w-5 justify-center text-fg-subtle'
      )}
    >
      {collapsed ? <ChevronRight size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
      {label}
    </button>
  );
}

/** The run number in the cell's margin, or a dash before its first run. */
function NotebookRunMargin({ executionOrder }: { readonly executionOrder: number | null }) {
  const { t } = useTranslation();
  const label = executionOrder === null ? t('notebookAnswers.notRun') : t('notebookAnswers.run', { n: executionOrder });
  return (
    <div className="notebook-run-margin pr-3" data-testid="notebook-code-cell-execution-order" aria-label={label} role="note">
      <span className="notebook-run-margin-numeral" aria-hidden="true">
        {executionOrder ?? '–'}
      </span>
      <span className="notebook-run-margin-label" aria-hidden="true">
        {executionOrder === null ? t('notebookAnswers.notRun') : t('notebookAnswers.runLabel')}
      </span>
    </div>
  );
}

/**
 * Memoized so the windowed cell list only re-renders
 * the rows whose props actually change. Every handler the view passes is a
 * stable `useCallback`, and the per-cell data props (cell, status, latency,
 * var-flow, execution order, active/move flags) are referentially stable
 * across an unrelated sibling's edit, so the default shallow-prop comparison
 * is sufficient — a keystroke in one cell no longer re-renders every other
 * mounted row.
 */
export const NotebookCodeCellRow = memo(NotebookCodeCellRowImpl);
