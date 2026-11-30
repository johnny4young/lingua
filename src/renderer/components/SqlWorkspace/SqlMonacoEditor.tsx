/**
 * Monaco-backed SQL query editor host.
 *
 * Replaces the SQL workspace's plain `<textarea>` with an
 * `@monaco-editor/react` editor on the built-in `sql` language. This is
 * a Free-tier, renderer-only surface — no IPC, no entitlement.
 *
 * INVARIANTS:
 *
 *   - **editorAccess isolation.** Unlike `<CodeEditor>`, this host must
 *     NEVER call `setActiveEditor(...)` from `runtime/editorAccess`. The
 *     SQL editor is a satellite surface; binding it to the global active-
 *     editor registry would make the persistent status bar, cursor
 *     readouts, and the keyboard-shortcut bus point at the SQL buffer
 *     instead of the main code editor.
 *
 *   - **Value contract.** The parent owns `value`, but the model is not
 *     handed to the wrapper as a controlled prop: its passive-effect sync
 *     would replay a render that lags the latest keystroke over newer
 *     text. This host applies only external changes (Format, Edit in
 *     editor, a query switch) and ignores renders of text it emitted
 *     itself, without echoing `onChange` for its own replacement.
 *
 *   - **Provider disposal.** The `sql` completion provider and
 *     the two keybinding commands are registered in
 *     `onMount` and disposed on unmount via the editor's
 *     `onDidDispose` hook — no leak across SQL-workspace mounts.
 *
 * Features here:
 *   - **A**: `sql` completion provider over the live table names, their
 *     column names (with the SQL type shown as the completion detail),
 *     shared keywords plus the engine's, and a connection's functions.
 *     Columns come from Local's catalog probe or a connection's cached
 *     catalog; latest-value refs keep them fresh without re-registering.
 *   - **B**: tuned editor options (line numbers on, no minimap, no word
 *     wrap, 2-space tabs, line highlight, no overview ruler).
 *   - **C**: Shift+Alt+F → `onFormatShortcut()`.
 *   - **E**: run commands — Mod+Enter (statement at the cursor),
 *     Mod+Alt+Enter (selection), Mod+Shift+Enter (all), Mod+. (cancel),
 *     Mod+S / Mod+Shift+S (save), and a gutter Run on each statement.
 */

import MonacoEditor, {
  type Monaco,
  type OnMount,
} from '@monaco-editor/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SqlStatement } from '../../../shared/sqlStatements';
import { useSettingsStore } from '../../stores/settingsStore';
import { configureMonaco } from '../../monaco';
import { defineCustomThemes } from '../Editor/editorThemes';
import { getSatelliteEditorOptions } from '../Editor/editorOptions';
import { useCompactGutter } from '../Editor/useCompactGutter';
import { quoteSqlIdentifier, quoteSqlTableReference } from './sqlResultFormatters';
import type { SqlEngineKind } from '../../../shared/sqlConnections';
import { sqlDialect } from '../../../shared/sqlDialect';

// Ensure the worker environment + the `sql` contribution are registered
// before any editor mounts (idempotent; shared with `<CodeEditor>`).
configureMonaco();

type EditorInstance = Parameters<OnMount>[0];
type ViewState = ReturnType<EditorInstance['saveViewState']>;

const DOCUMENT_SCHEME = 'lingua-sql';

const MAX_PENDING_ECHOES = 64;

// Mirror `goCompletions.ts`: derive the completion-provider param types from
// the Monaco namespace so the inline provider object below type-checks without
// `any` on `model` / `position`.
type SqlCompletionProvider = Parameters<
  Monaco['languages']['registerCompletionItemProvider']
>[1];
type ProvideCompletionItems = NonNullable<
  SqlCompletionProvider['provideCompletionItems']
>;
type SqlCompletionModel = Parameters<ProvideCompletionItems>[0];
type SqlCompletionPosition = Parameters<ProvideCompletionItems>[1];

/**
 * Common SQL keywords surfaced as completion items alongside the live
 * session table names. Intentionally a small, dialect-agnostic set —
 * Monaco's word-based suggestions already cover identifiers the user
 * has typed; this just primes the obvious statement scaffolding.
 */
const SQL_KEYWORD_SUGGESTIONS: readonly string[] = [
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'LEFT JOIN',
  'INNER JOIN',
  'GROUP BY',
  'ORDER BY',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'DISTINCT',
  'AS',
  'ON',
  'AND',
  'OR',
  'INSERT INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE TABLE',
  'DROP TABLE',
  'WITH',
  'UNION',
  'UNION ALL',
];

/**
 * A column name that is a plain lower/upper identifier can be inserted
 * verbatim (`table.col`); anything else (spaces, quotes, leading digit,
 * punctuation) gets a quoted identifier so the completion stays valid.
 */
const SAFE_BARE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type SqlEditorRunMode = 'statement' | 'selection' | 'all';

/** `value` is the model text at the gesture, which can be ahead of the last render. */
export interface SqlRunContext {
  offset: number;
  selectedText: string | null;
  value?: string;
}

export interface SqlEditorCursor {
  offset: number;
  selectionStart: number;
  selectionEnd: number;
}

export interface SqlMonacoEditorProps {
  /** Buffer text owned by the parent; external changes replace the model. */
  value: string;
  /** Identifies the document `value` belongs to; each key keeps its own model, undo history and view. */
  documentKey?: string;
  /** Every live document key; the models of other keys are disposed. */
  documentKeys?: ReadonlyArray<string>;
  /** Fired on every user edit with the full buffer text. */
  onChange: (value: string) => void;
  /** A run gesture; `offset` is the cursor (or the gutter statement's start). */
  onRunCommand: (mode: SqlEditorRunMode, context: SqlRunContext) => void;
  onCancelShortcut: () => void;
  onSaveShortcut: (as: boolean) => void;
  /** Cursor and selection offsets, on every cursor move. */
  onCursorChange: (cursor: SqlEditorCursor) => void;
  /** Statements of `value`; each gets a gutter Run button on its first line. */
  statements: ReadonlyArray<SqlStatement>;
  runGlyphLabel: string;
  /** Text to insert at the cursor; a new nonce inserts again. */
  insertAtCursor?: { text: string; nonce: number };
  /** Shift+Alt+F — pretty-print the SQL. */
  onFormatShortcut: () => void;
  /**
   * Live session tables. Read through a ref inside the
   * completion provider so newly-introspected tables appear without
   * re-registering the provider. Each table's optional `columns` (name +
   * SQL type) feed column-name completion items alongside the table names.
   */
  tables: ReadonlyArray<{
    name: string;
    sqlName?: string;
    schemaName?: string;
    columns?: ReadonlyArray<{ name: string; type: string }>;
  }>;
  /** Accessible name for the editor textarea. */
  ariaLabel: string;
  /** The engine the query runs on: quoting and extra keywords follow it. Local when unset. */
  engine?: SqlEngineKind;
  /** Function names from a connection's catalog. */
  functions?: ReadonlyArray<string>;
  /** Offsets whose lines get the Instant SQL highlight. */
  highlightRange?: { start: number; end: number };
  /** Moves the cursor to `offset`; a new nonce moves it again. */
  moveCursorTo?: { offset: number; nonce: number };
}

export function SqlMonacoEditor({
  value,
  documentKey,
  documentKeys,
  onChange,
  onRunCommand,
  onCancelShortcut,
  onSaveShortcut,
  onCursorChange,
  onFormatShortcut,
  statements,
  runGlyphLabel,
  insertAtCursor,
  tables,
  ariaLabel,
  engine,
  functions,
  highlightRange,
  moveCursorTo,
}: SqlMonacoEditorProps) {
  const editorTheme = useSettingsStore((state) => state.editorTheme);
  // A narrow editor drops folding and pads fewer line-number digits; the run glyphs stay.
  const [mountedEditor, setMountedEditor] = useState<EditorInstance | null>(null);
  const compactGutter = useCompactGutter(mountedEditor);
  const fontSize = useSettingsStore((state) => state.fontSize);
  const fontFamily = useSettingsStore((state) => state.fontFamily);

  const editorRef = useRef<EditorInstance | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);

  // Register the custom Lingua/preset themes on the Monaco singleton
  // before mount. `<CodeEditor>` does the same in its own beforeMount;
  // doing it here too means the SQL workspace renders the selected theme
  // even when it is the FIRST editor surface mounted in the session
  // (otherwise Monaco falls back to a built-in when `editorTheme` names
  // an as-yet-undefined custom theme like `lingua-dark`).
  const handleBeforeMount = useCallback((monaco: Monaco) => {
    defineCustomThemes(monaco);
  }, []);

  // Latest-tables ref so the completion provider (registered once in
  // onMount) always reads the current `tables` prop. Updating the ref is
  // cheap and never re-registers the provider.
  const tablesRef = useRef(tables);
  const dialectRef = useRef({ engine, functions });
  useEffect(() => {
    dialectRef.current = { engine, functions };
  }, [engine, functions]);
  useEffect(() => {
    tablesRef.current = tables;
  }, [tables]);

  // Latest-value refs so the commands registered once in onMount call the current handlers.
  const handlersRef = useRef({ onRunCommand, onCancelShortcut, onSaveShortcut, onCursorChange, onFormatShortcut });
  useEffect(() => {
    handlersRef.current = { onRunCommand, onCancelShortcut, onSaveShortcut, onCursorChange, onFormatShortcut };
  }, [onRunCommand, onCancelShortcut, onSaveShortcut, onCursorChange, onFormatShortcut]);
  const statementsRef = useRef(statements);
  const runGlyphLabelRef = useRef(runGlyphLabel);
  const glyphsRef = useRef<ReturnType<EditorInstance['createDecorationsCollection']> | null>(null);
  const monacoRef = useRef<Monaco | null>(null);

  const paintRunGlyphs = useCallback(() => {
    const monaco = monacoRef.current;
    if (!monaco || !glyphsRef.current) return;
    glyphsRef.current.set(
      statementsRef.current.map((statement) => ({
        range: new monaco.Range(statement.startLine, 1, statement.startLine, 1),
        options: {
          glyphMarginClassName: 'lingua-sql-run-glyph',
          glyphMarginHoverMessage: { value: runGlyphLabelRef.current },
        },
      }))
    );
  }, []);
  useEffect(() => {
    statementsRef.current = statements;
    runGlyphLabelRef.current = runGlyphLabel;
    paintRunGlyphs();
  }, [statements, runGlyphLabel, paintRunGlyphs]);

  const highlightStart = highlightRange?.start;
  const highlightEnd = highlightRange?.end;
  const highlightRef = useRef<{ start: number; end: number } | null>(null);
  const highlightsRef = useRef<ReturnType<EditorInstance['createDecorationsCollection']> | null>(null);
  const paintHighlight = useCallback(() => {
    const model = editorRef.current?.getModel();
    const collection = highlightsRef.current;
    if (!model || !collection) return;
    const range = highlightRef.current;
    if (!range) {
      collection.set([]);
      return;
    }
    const start = model.getPositionAt(range.start);
    const end = model.getPositionAt(range.end);
    collection.set([
      {
        range: { startLineNumber: start.lineNumber, startColumn: 1, endLineNumber: end.lineNumber, endColumn: 1 },
        options: { isWholeLine: true, className: 'lingua-sql-instant-range' },
      },
    ]);
  }, []);
  useEffect(() => {
    highlightRef.current = highlightStart === undefined || highlightEnd === undefined ? null : { start: highlightStart, end: highlightEnd };
    paintHighlight();
  }, [highlightStart, highlightEnd, paintHighlight]);

  const movedNonceRef = useRef(moveCursorTo?.nonce ?? 0);
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || !moveCursorTo || moveCursorTo.nonce === movedNonceRef.current) return;
    movedNonceRef.current = moveCursorTo.nonce;
    const position = model.getPositionAt(moveCursorTo.offset);
    editor.setPosition(position);
    editor.revealPositionInCenterIfOutsideViewport(position);
    editor.focus();
  }, [moveCursorTo]);

  const typedValueRef = useRef(value);
  // Texts emitted since the parent last caught up, oldest first. The parent renders them in
  // order, so a render of one is stale rather than external; the cap bounds a long lag.
  const pendingEchoesRef = useRef<string[]>([]);
  const applyingExternalRef = useRef(false);
  const documentKeyRef = useRef(documentKey);
  const viewStatesRef = useRef(new Map<string, ViewState>());
  useEffect(() => {
    const echoes = pendingEchoesRef.current;
    const editor = editorRef.current;
    if (documentKey !== documentKeyRef.current) {
      const previousKey = documentKeyRef.current;
      documentKeyRef.current = documentKey;
      echoes.length = 0;
      typedValueRef.current = value;
      if (!editor) return;
      const monaco = monacoRef.current;
      if (monaco && documentKey !== undefined) {
        showDocument(editor, monaco, documentKey, value, previousKey, viewStatesRef.current, applyingExternalRef);
      } else replaceModelText(editor, value, applyingExternalRef, false);
      // Resetting the model clears its decorations.
      paintRunGlyphs();
      paintHighlight();
      return;
    }
    const echo = echoes.indexOf(value);
    if (echo >= 0) {
      echoes.splice(0, echo + 1);
      return;
    }
    if (value === typedValueRef.current) return;
    echoes.length = 0;
    typedValueRef.current = value;
    if (editor) replaceModelText(editor, value, applyingExternalRef, true);
  }, [value, documentKey, paintRunGlyphs, paintHighlight]);
  const documentKeysKey = documentKeys?.join('\n');
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco || documentKeysKey === undefined) return;
    const live = new Set(documentKeysKey.split('\n').map((key) => documentUri(monaco, key).toString()));
    for (const model of monaco.editor.getModels()) {
      if (model.uri.scheme !== DOCUMENT_SCHEME || live.has(model.uri.toString())) continue;
      if (editorRef.current?.getModel() !== model) model.dispose();
    }
  }, [documentKeysKey]);
  const insertedNonceRef = useRef(insertAtCursor?.nonce ?? 0);
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !insertAtCursor || insertAtCursor.nonce === insertedNonceRef.current) return;
    insertedNonceRef.current = insertAtCursor.nonce;
    const selection = editor.getSelection();
    if (!selection) return;
    editor.executeEdits('sql-rail', [{ range: selection, text: insertAtCursor.text, forceMoveMarkers: true }]);
    editor.focus();
  }, [insertAtCursor]);

  const handleMount = useCallback<OnMount>((editor, monaco) => {
    editorRef.current = editor;
    setMountedEditor(editor);
    monacoRef.current = monaco;
    const key = documentKeyRef.current;
    if (key !== undefined) {
      showDocument(editor, monaco, key, typedValueRef.current, undefined, viewStatesRef.current, applyingExternalRef);
    } else if (editor.getModel()?.getValue() !== typedValueRef.current) {
      // `value` may have changed while Monaco was loading.
      replaceModelText(editor, typedValueRef.current, applyingExternalRef, false);
    }
    // INVARIANT: do NOT call setActiveEditor here — this surface stays
    // out of the global editor-access registry on purpose.

    const disposables: { dispose: () => void }[] = [];

    glyphsRef.current = editor.createDecorationsCollection();
    paintRunGlyphs();
    highlightsRef.current = editor.createDecorationsCollection();
    paintHighlight();
    const cursorOffset = () => {
      const model = editor.getModel();
      const position = editor.getPosition();
      return model && position ? model.getOffsetAt(position) : 0;
    };
    const selectedText = () => {
      const selection = editor.getSelection();
      const model = editor.getModel();
      const raw = selection && model ? model.getValueInRange(selection) : '';
      return raw.trim().length > 0 ? raw : null;
    };
    const run = (mode: SqlEditorRunMode) =>
      handlersRef.current.onRunCommand(mode, {
        offset: cursorOffset(),
        selectedText: selectedText(),
        value: editor.getModel()?.getValue(),
      });

    // addCommand returns a binding id, not a disposable; the commands go with the editor.
    const { KeyMod, KeyCode } = monaco;
    editor.addCommand(KeyMod.CtrlCmd | KeyCode.Enter, () => run('statement'));
    editor.addCommand(KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.Enter, () => run('selection'));
    editor.addCommand(KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Enter, () => run('all'));
    editor.addCommand(KeyMod.CtrlCmd | KeyCode.Period, () => handlersRef.current.onCancelShortcut());
    editor.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, () => handlersRef.current.onSaveShortcut(false));
    editor.addCommand(KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyS, () =>
      handlersRef.current.onSaveShortcut(true)
    );
    editor.addCommand(KeyMod.Shift | KeyMod.Alt | KeyCode.KeyF, () =>
      handlersRef.current.onFormatShortcut()
    );

    // Instance-scoped Escape focus escape (avoids Monaco's global addCommand keybinding
    // leak and yields to vim mode, selections, and open editor widgets).
    if (typeof editor.onKeyDown === 'function') {
      disposables.push(
        editor.onKeyDown((event) => {
          if (
            event.keyCode !== KeyCode.Escape ||
            event.shiftKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey
          ) {
            return;
          }
          if (!editor.hasTextFocus?.() || useSettingsStore.getState().vimMode) return;
          const selection = editor.getSelection();
          if (selection && typeof selection.isEmpty === 'function' && !selection.isEmpty()) return;
          if (
            hostRef.current?.querySelector(
              '.suggest-widget.visible, .find-widget.visible, .parameter-hints-widget.visible'
            )
          ) {
            return;
          }
          hostRef.current?.focus();
        })
      );
    }
    disposables.push(
      editor.onDidChangeCursorSelection((event) => {
        const model = editor.getModel();
        if (!model) return;
        handlersRef.current.onCursorChange({
          offset: model.getOffsetAt(event.selection.getPosition()),
          selectionStart: model.getOffsetAt(event.selection.getStartPosition()),
          selectionEnd: model.getOffsetAt(event.selection.getEndPosition()),
        });
      }),
      editor.onMouseDown((event) => {
        if (event.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) return;
        const line = event.target.position?.lineNumber;
        const statement = statementsRef.current.find((candidate) => candidate.startLine === line);
        if (statement) handlersRef.current.onRunCommand('statement', { offset: statement.start, selectedText: null });
      })
    );

    // `sql` completion provider: tables, columns, functions and keywords.
    // Disposed on unmount via onDidDispose below.
    const completionProvider: SqlCompletionProvider = {
      provideCompletionItems: (
        completionModel: SqlCompletionModel,
        position: SqlCompletionPosition
      ) => {
        const word = completionModel.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        const tableSuggestions = tablesRef.current.map((table) => ({
          label: table.name,
          kind: monaco.languages.CompletionItemKind.Struct,
          insertText: quoteSqlTableReference(table.sqlName ?? table.name, table.schemaName, dialectRef.current.engine),
          detail: 'table',
          range,
        }));
        // Column suggestions, deduped by name (case-insensitive). A column
        // can live in more than one table; the first occurrence's type wins
        // for the detail label and we note the extra owners. Simple bare
        // identifiers insert unquoted for a clean `table.col`; anything with
        // spaces/quotes/reserved shapes falls back to a quoted identifier.
        const columnDetails = new Map<
          string,
          { label: string; type: string; tables: string[] }
        >();
        for (const table of tablesRef.current) {
          for (const column of table.columns ?? []) {
            const key = column.name.toLowerCase();
            const existing = columnDetails.get(key);
            if (existing) {
              if (!existing.tables.includes(table.name)) {
                existing.tables.push(table.name);
              }
            } else {
              columnDetails.set(key, {
                label: column.name,
                type: column.type,
                tables: [table.name],
              });
            }
          }
        }
        const columnSuggestions = Array.from(columnDetails.values()).map(
          (column) => ({
            label: column.label,
            kind: monaco.languages.CompletionItemKind.Field,
            insertText: SAFE_BARE_IDENTIFIER.test(column.label)
              ? column.label
              : quoteSqlIdentifier(column.label, dialectRef.current.engine),
            detail:
              column.tables.length > 1
                ? `${column.type} · ${column.tables.join(', ')}`
                : `${column.type} · ${column.tables[0]}`,
            range,
          })
        );
        const functionSuggestions = (dialectRef.current.functions ?? []).map((name) => ({
          label: name,
          kind: monaco.languages.CompletionItemKind.Function,
          insertText: name,
          detail: 'function',
          range,
        }));
        const keywords = [...new Set([...SQL_KEYWORD_SUGGESTIONS, ...sqlDialect(dialectRef.current.engine).keywords])];
        const keywordSuggestions = keywords.map((keyword) => ({
          label: keyword,
          kind: monaco.languages.CompletionItemKind.Keyword,
          insertText: keyword,
          range,
        }));
        return {
          suggestions: [
            ...tableSuggestions,
            ...columnSuggestions,
            ...functionSuggestions,
            ...keywordSuggestions,
          ],
        };
      },
    };
    disposables.push(
      monaco.languages.registerCompletionItemProvider('sql', completionProvider)
    );

    // Tear down the registered providers when the editor disposes. Keyed
    // models outlive it, so a query keeps its history across mounts.
    editor.onDidDispose(() => {
      for (const disposable of disposables) {
        disposable.dispose();
      }
      editorRef.current = null;
      glyphsRef.current = null;
      setMountedEditor(null);
    });
  }, [paintRunGlyphs, paintHighlight]);

  return (
    <div
      ref={hostRef}
      tabIndex={-1}
      className="min-h-0 flex-1 outline-none"
      data-testid="sql-query-editor-monaco"
      data-compact-gutter={compactGutter ? 'true' : undefined}
    >
      <MonacoEditor
        height="100%"
        language="sql"
        defaultValue={value}
        theme={editorTheme}
        beforeMount={handleBeforeMount}
        onChange={(next) => {
          if (next === undefined || applyingExternalRef.current) return;
          typedValueRef.current = next;
          const echoes = pendingEchoesRef.current;
          echoes.push(next);
          if (echoes.length > MAX_PENDING_ECHOES) echoes.shift();
          onChange(next);
        }}
        onMount={handleMount}
        keepCurrentModel={documentKey !== undefined}
        options={{ ...getSatelliteEditorOptions({ fontSize, fontFamily, ariaLabel, compactGutter }), glyphMargin: true }}
      />
    </div>
  );
}

/**
 * Replaces the whole model, scrolled to the left edge so short lines stay visible. Format and
 * inserts stay undoable; a new document starts its own undo history, even with the same text.
 */
function replaceModelText(
  editor: EditorInstance,
  text: string,
  applying: { current: boolean },
  undoable: boolean
): void {
  const model = editor.getModel();
  if (!model) return;
  const sameText = model.getValue() === text;
  if (sameText && undoable) return;
  // Same text keeps the cursor and scroll (Save As, Duplicate); only the undo stack resets.
  const viewState = sameText ? editor.saveViewState() : null;
  applying.current = true;
  try {
    if (undoable) {
      editor.executeEdits('sql-external', [{ range: model.getFullModelRange(), text, forceMoveMarkers: true }]);
      editor.pushUndoStop();
    } else {
      model.setValue(text);
    }
  } finally {
    applying.current = false;
  }
  if (viewState) editor.restoreViewState(viewState);
  else editor.setScrollLeft(0);
}

function documentUri(monaco: Monaco, key: string) {
  return monaco.Uri.from({ scheme: DOCUMENT_SCHEME, path: `/${encodeURIComponent(key)}.sql` });
}

/**
 * Shows `key`'s own model, so a query keeps its undo history, cursor and scroll while others are
 * open. A new copy of the previous text (Save As, Duplicate) starts where the previous one was.
 */
function showDocument(
  editor: EditorInstance,
  monaco: Monaco,
  key: string,
  text: string,
  previousKey: string | undefined,
  viewStates: Map<string, ViewState>,
  applying: { current: boolean }
): void {
  const previous = editor.getModel();
  const previousView = editor.saveViewState();
  if (previousKey !== undefined) viewStates.set(previousKey, previousView);
  const uri = documentUri(monaco, key);
  const existing = monaco.editor.getModel(uri);
  const model = existing ?? monaco.editor.createModel(text, 'sql', uri);
  if (model !== previous) editor.setModel(model);
  if (existing && existing.getValue() !== text) replaceModelText(editor, text, applying, true);
  const saved = viewStates.get(key);
  if (saved) editor.restoreViewState(saved);
  else if (!existing && previous?.getValue() === text) editor.restoreViewState(previousView);
  else editor.setScrollLeft(0);
  // The wrapper's own first model has no key; this host owns keyed models from here on.
  if (previous && previous !== model && previous.uri.scheme !== DOCUMENT_SCHEME) previous.dispose();
}
