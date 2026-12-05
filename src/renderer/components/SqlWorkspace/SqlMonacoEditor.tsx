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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SqlStatement } from '../../../shared/sqlStatements';
import { formatNumber } from '../../i18n/formatNumber';
import { useSettingsStore } from '../../stores/settingsStore';
import { useSqlConnectionsStore } from '../../stores/sqlConnectionsStore';
import { configureMonaco } from '../../monaco';
import { defineCustomThemes } from '../Editor/editorThemes';
import { getSatelliteEditorOptions } from '../Editor/editorOptions';
import { useCompactGutter } from '../Editor/useCompactGutter';
import { useMonacoDocumentSync } from '../../hooks/useMonacoDocumentSync';
import type { SqlEngineKind } from '../../../shared/sqlConnections';
import type { SqlFunctionEntry } from '../../../shared/sqlCompletionContext';
import {
  createSqlCompletionProvider,
  createSqlHoverProvider,
  type SqlLanguageProviderCopy,
} from './sqlMonacoProviders';

// Ensure the worker environment + the `sql` contribution are registered
// before any editor mounts (idempotent; shared with `<CodeEditor>`).
configureMonaco();

type EditorInstance = Parameters<OnMount>[0];

const DOCUMENT_SCHEME = 'lingua-sql';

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
  /** Context-menu label for the Format action. */
  formatLabel?: string;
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
    rowCount?: number;
    columns?: ReadonlyArray<{ name: string; type: string }>;
  }>;
  /** Accessible name for the editor textarea. */
  ariaLabel: string;
  /** The engine the query runs on: quoting and extra keywords follow it. Local when unset. */
  engine?: SqlEngineKind;
  /** Function names or metadata from the active catalog. */
  functions?: ReadonlyArray<SqlFunctionEntry>;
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
  formatLabel = 'Format SQL',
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
  const { t, i18n } = useTranslation();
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

  const providerCopy = useMemo<SqlLanguageProviderCopy>(
    () => ({
      table: t('sqlWorkspace.editor.provider.table'),
      cte: t('sqlWorkspace.editor.provider.cte'),
      remoteDetail: t('sqlWorkspace.editor.provider.remoteDetail'),
      remoteSnippetConnectionPlaceholder: t('sqlWorkspace.editor.provider.remoteSnippetConnection'),
      remoteSnippetQueryPlaceholder: t('sqlWorkspace.editor.provider.remoteSnippetQuery'),
      remoteDoc: t('sqlWorkspace.editor.provider.remoteDoc'),
      remoteHover: t('sqlWorkspace.editor.provider.remoteHover'),
      formatRows: (count) =>
        t('sqlWorkspace.editor.provider.rows', {
          count,
          rows: formatNumber(count, i18n.language),
        }),
      formatMoreColumns: (count) => t('sqlWorkspace.editor.provider.moreColumns', { count }),
      functionKinds: {
        function: t('sqlWorkspace.editor.provider.kindFunction'),
        scalar: t('sqlWorkspace.editor.provider.kindScalar'),
        aggregate: t('sqlWorkspace.editor.provider.kindAggregate'),
        table: t('sqlWorkspace.editor.provider.kindTableFunction'),
        macro: t('sqlWorkspace.editor.provider.kindMacro'),
        table_macro: t('sqlWorkspace.editor.provider.kindTableMacro'),
      },
      formatOverloads: (count) => t('sqlWorkspace.editor.provider.overloads', { count }),
    }),
    [t, i18n.language]
  );

  // Latest-tables ref so the completion provider (registered once in
  // onMount) always reads the current `tables` prop. Updating the ref is
  // cheap and never re-registers the provider.
  const tablesRef = useRef(tables);
  const dialectRef = useRef({ engine, functions });
  const copyRef = useRef(providerCopy);
  useEffect(() => {
    dialectRef.current = { engine, functions };
  }, [engine, functions]);
  useEffect(() => {
    tablesRef.current = tables;
  }, [tables]);
  useEffect(() => {
    copyRef.current = providerCopy;
  }, [providerCopy]);

  // Latest-value refs so the commands registered once in onMount call the current handlers.
  const handlersRef = useRef({ onRunCommand, onCancelShortcut, onSaveShortcut, onCursorChange, onFormatShortcut });
  useEffect(() => {
    handlersRef.current = { onRunCommand, onCancelShortcut, onSaveShortcut, onCursorChange, onFormatShortcut };
  }, [onRunCommand, onCancelShortcut, onSaveShortcut, onCursorChange, onFormatShortcut]);

  // Keep the context-menu Format action in sync with live locale changes.
  useEffect(() => {
    const editor = mountedEditor;
    const monaco = monacoRef.current;
    if (!editor || !monaco || typeof editor.addAction !== 'function') return;
    const { KeyMod, KeyCode } = monaco;
    const disposable = editor.addAction({
      id: 'lingua.sql.format',
      label: formatLabel,
      keybindings: [KeyMod.Shift | KeyMod.Alt | KeyCode.KeyF],
      contextMenuGroupId: '1_modification',
      contextMenuOrder: 1.5,
      run: () => {
        handlersRef.current.onFormatShortcut();
      },
    });
    return () => {
      disposable.dispose();
    };
  }, [mountedEditor, formatLabel]);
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

  const handleDocumentSwitched = useCallback(() => {
    paintRunGlyphs();
    paintHighlight();
  }, [paintRunGlyphs, paintHighlight]);

  const { syncOnMount, handleEditorChange } = useMonacoDocumentSync({
    value,
    onChange,
    editorRef,
    monacoRef,
    editSource: 'sql-external',
    language: 'sql',
    documentScheme: DOCUMENT_SCHEME,
    documentExtension: '.sql',
    documentKey,
    documentKeys,
    onDocumentSwitched: handleDocumentSwitched,
  });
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
    syncOnMount(editor, monaco);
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
    if (typeof editor.addAction !== 'function') {
      editor.addCommand(KeyMod.Shift | KeyMod.Alt | KeyCode.KeyF, () =>
        handlersRef.current.onFormatShortcut()
      );
    }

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
          // Esc first collapses extra cursors, as Monaco does.
          if ((editor.getSelections?.()?.length ?? 1) > 1) return;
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

    const providerRefs = {
      getTables: () => tablesRef.current,
      getDialect: () => dialectRef.current,
      getCopy: () => copyRef.current,
      getConnections: () => {
        const catalog = useSqlConnectionsStore.getState().catalog;
        return [...(catalog?.connections ?? []), ...(catalog?.adhoc ?? [])];
      },
      isOwnedModel: (candidate: unknown) => {
        const owned = editor.getModel();
        if (!owned || typeof candidate !== 'object' || candidate === null || !('uri' in candidate)) {
          return true;
        }
        return candidate === owned;
      },
    };
    disposables.push(
      monaco.languages.registerCompletionItemProvider(
        'sql',
        createSqlCompletionProvider(monaco, providerRefs)
      )
    );
    if (typeof monaco.languages.registerHoverProvider === 'function') {
      disposables.push(
        monaco.languages.registerHoverProvider(
          'sql',
          createSqlHoverProvider(monaco, providerRefs)
        )
      );
    }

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
  }, [paintRunGlyphs, paintHighlight, syncOnMount]);

  return (
    <div
      ref={hostRef}
      tabIndex={-1}
      className="min-h-0 flex-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-fg"
      data-testid="sql-query-editor-monaco"
      data-compact-gutter={compactGutter ? 'true' : undefined}
    >
      <MonacoEditor
        height="100%"
        language="sql"
        defaultValue={value}
        theme={editorTheme}
        beforeMount={handleBeforeMount}
        onChange={handleEditorChange}
        onMount={handleMount}
        keepCurrentModel={documentKey !== undefined}
        options={{
          ...getSatelliteEditorOptions({
            fontSize,
            fontFamily,
            ariaLabel,
            compactGutter,
            proactiveSuggestions: true,
          }),
          glyphMargin: true,
          fixedOverflowWidgets: true,
        }}
      />
    </div>
  );
}
