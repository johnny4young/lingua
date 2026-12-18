/**
 * The code-cell editor surface.
 *
 * Mount-virtualization is the whole point: a notebook can hold up to 200
 * cells, and mounting a Monaco editor per cell would be ruinous. So only
 * the cell the user is actively editing hosts a live `<MonacoEditor>`
 * (`NotebookCellMonaco`); every other cell renders a cheap, static,
 * syntax-highlighted view (`NotebookCellStaticView`) produced by
 * `monaco.editor.colorizeElement` — no editor instance, no language
 * worker. Because only one cell can hold the caret at a time, at most ~1
 * Monaco editor is alive across the notebook.
 *
 * The parent `NotebookCodeCellRow` still owns the draft / debounce /
 * flush / run-keybind orchestration; this component only renders the
 * surface and forwards interactions:
 *   - static view click  → `onRequestEdit` (parent flips `editing` on)
 *   - Monaco blur        → `onBlur` (parent flips `editing` off + flushes)
 *   - Cmd/Ctrl+Enter     → `onRunInPlace`
 *   - Shift+Enter        → `onRunAdvance`
 *   - Alt+Enter          → `onRunInsertBelow`
 *   - Esc (no widget open) → `onEscape` (parent drops to command mode)
 *
 * Features here:
 *   - B: inline lint + quick-fixes inside the active JS/TS cell.
 *   - C: status bar — the focused cell registers as the active
 *        editor so the bar's cursor / lint segments come alive.
 *   - D: Vim mode parity on the active cell.
 *   - E: `notebook.cell_editor_mounted` telemetry on mount.
 */

import MonacoEditor, { type Monaco, type OnMount, useMonaco } from '@monaco-editor/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { NotebookCellLanguage } from '../../../shared/notebook';
import { configureMonaco, applyTypeScriptDefaults, registerLanguageOnce } from '../../monaco';
import { getActiveEditor, setActiveEditor } from '../../runtime/editorAccess';
import { loadMonacoVim, type VimAdapter } from '../../runtime/monacoVim';
import { useInlineLint } from '../../hooks/useInlineLint';
import { useMonacoDocumentSync } from '../../hooks/useMonacoDocumentSync';
import { trackNotebookCellEditorMounted } from '../../hooks/notebookTelemetry';
import { useSettingsStore } from '../../stores/settingsStore';
import { monacoLanguageFor } from '../../utils/languageMeta';
import { defineCustomThemes } from '../Editor/editorThemes';
import { getSatelliteEditorOptions } from '../Editor/editorOptions';
import { editorFontVariations } from '../../utils/editorFontVariations';
import { VimStatusBar } from '../Editor/VimStatusBar';
import { NOTEBOOK_CELL_EDITOR_MAX_HEIGHT } from './notebookViewModel';
import { createLocalizedStatusBarClass } from '../Editor/vimStatusBarFactory';
import '../ui/identity.css';

// Ensure the worker environment + JS/TS contribution are registered before
// any editor mounts or `useMonaco()` colorizes (idempotent; shared with
// `<CodeEditor>` / `<SqlMonacoEditor>`).
configureMonaco();

type EditorInstance = Parameters<OnMount>[0];

/** Floor so a one-line / empty cell editor still has a comfortable target. */
const MIN_CELL_EDITOR_HEIGHT = 56;

/**
 * The Esc-to-command-mode keybind must yield to Monaco's own widgets: when
 * the suggest / find / rename / parameter-hint / inline-suggestion popups
 * are open, Esc should close THEM first. Only when none are visible does Esc
 * drop the cell to command mode. Expressed as a Monaco `when` context clause.
 */
const ESCAPE_TO_COMMAND_WHEN =
  'editorTextFocus && !suggestWidgetVisible && !renameInputVisible && ' +
  '!findWidgetVisible && !parameterHintsVisible && !inlineSuggestionVisible';

export interface NotebookCellEditorProps {
  readonly cellId: string;
  readonly language: NotebookCellLanguage;
  /** Controlled draft source — the parent row owns it. */
  readonly value: string;
  /** When true the live Monaco editor mounts; otherwise the static view. */
  readonly editing: boolean;
  /** Run in flight / cell disabled — the editor mounts read-only. */
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly placeholder: string;
  readonly onChange: (next: string) => void;
  /** Static view activated (click or keyboard) — parent enters edit mode. */
  readonly onRequestEdit: () => void;
  /** Monaco widget lost focus — parent exits edit mode + flushes. */
  readonly onBlur: () => void;
  readonly onRunInPlace: () => void;
  readonly onRunAdvance: () => void;
  readonly onRunInsertBelow: () => void;
  /** Esc with no Monaco widget open — parent drops to command mode. */
  readonly onEscape: () => void;
  /** Pixel line height, shared with the answer column beside the code. */
  readonly lineHeight: number;
  /** Lines that answered: the static view runs a dotted leader from each line's end. */
  readonly leaders?: ReadonlyArray<NotebookCellLeader>;
}

export interface NotebookCellLeader {
  readonly line: number;
  /** Where the line's text ends, in characters. */
  readonly chars: number;
  readonly tone?: 'error';
}

export function NotebookCellEditor(props: NotebookCellEditorProps) {
  if (props.editing) {
    return <NotebookCellMonaco {...props} />;
  }
  return (
    <NotebookCellStaticView
      cellId={props.cellId}
      language={props.language}
      value={props.value}
      ariaLabel={props.ariaLabel}
      placeholder={props.placeholder}
      onRequestEdit={props.onRequestEdit}
      lineHeight={props.lineHeight}
      leaders={props.leaders}
    />
  );
}

// ---------------------------------------------------------------------------
// Static (inactive) view — colorized, no editor instance
// ---------------------------------------------------------------------------

interface NotebookCellStaticViewProps {
  readonly cellId: string;
  readonly language: NotebookCellLanguage;
  readonly value: string;
  readonly ariaLabel: string;
  readonly placeholder: string;
  readonly onRequestEdit: () => void;
  readonly lineHeight: number;
  readonly leaders?: ReadonlyArray<NotebookCellLeader>;
}

/** The static view's border plus padding, so leaders sit on their line. */
const STATIC_VIEW_PADDING = 8;
/** Space between a line's last character and its leader. */
const LEADER_GAP = 14;

function NotebookCellStaticView({
  language,
  value,
  ariaLabel,
  placeholder,
  onRequestEdit,
  lineHeight,
  leaders = [],
}: NotebookCellStaticViewProps) {
  const monaco = useMonaco();
  const editorTheme = useSettingsStore(s => s.editorTheme);
  const fontFamily = useSettingsStore(s => s.fontFamily);
  const fontSize = useSettingsStore(s => s.fontSize);
  const hostRef = useRef<HTMLPreElement | null>(null);
  const monacoLangId = monacoLanguageFor(language);
  const isEmpty = value.length === 0;

  // Set the source as plain text first (safe; React never owns these
  // children), then let Monaco colorize the node in place. colorizeElement
  // does the innerHTML write internally, so no dangerouslySetInnerHTML and
  // no innerHTML in our code. The `<pre>` className is a constant literal so
  // React writes it once and never reverts the theme class Monaco appends.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.textContent = value;
    if (!monaco || isEmpty || typeof monaco.editor.colorizeElement !== 'function') {
      return;
    }
    let cancelled = false;
    defineCustomThemes(monaco);
    void registerLanguageOnce(monaco, monacoLangId)
      .then(() => {
        if (cancelled || !hostRef.current) return undefined;
        return monaco.editor.colorizeElement(hostRef.current, {
          mimeType: monacoLangId,
          theme: editorTheme,
          tabSize: 2,
        });
      })
      .catch(() => {
        // Colorize is best-effort decoration; on any failure the node keeps
        // the plain-text content set above.
      });
    return () => {
      cancelled = true;
    };
  }, [value, monaco, monacoLangId, editorTheme, isEmpty]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      onRequestEdit();
    },
    [onRequestEdit]
  );

  return (
    <div
      data-testid="notebook-code-cell-static"
      role="textbox"
      aria-multiline="true"
      aria-placeholder={isEmpty ? placeholder : undefined}
      tabIndex={0}
      aria-label={ariaLabel}
      onMouseDown={event => {
        // A press on the horizontal scrollbar scrolls; it does not open the editor.
        const box = event.currentTarget;
        if (event.target === box && box.clientHeight > 0 && event.nativeEvent.offsetY >= box.clientHeight) return;
        onRequestEdit();
      }}
      onKeyDown={handleKeyDown}
      className="relative min-h-[44px] cursor-text overflow-x-auto rounded border border-transparent p-2 outline-none hover:border-border/60 focus-visible:border-primary/70 focus-visible:ring-1 focus-visible:ring-primary/40"
      style={{ fontFamily, fontSize, fontVariationSettings: editorFontVariations(fontFamily) || undefined }}
    >
      {isEmpty ? <span aria-hidden="true" className="font-mono text-body-sm text-muted">{placeholder}</span> : null}
      {/* No wrapping: each source line keeps one row, so answers stay beside it. */}
      <pre
        ref={hostRef}
        aria-hidden={isEmpty ? 'true' : undefined}
        className="m-0 w-max min-w-full whitespace-pre font-mono text-body-sm text-foreground"
        style={{ lineHeight: `${lineHeight}px` }}
      />
      {leaders.map(leader => (
        <span
          key={leader.line}
          aria-hidden="true"
          data-testid="notebook-cell-answer-leader"
          data-tone={leader.tone}
          className="dot-leader notebook-answer-leader font-mono text-body-sm"
          style={{
            top: STATIC_VIEW_PADDING + (leader.line - 1) * lineHeight + lineHeight / 2 - 1,
            left: `calc(${STATIC_VIEW_PADDING + LEADER_GAP}px + ${leader.chars}ch)`,
          }}
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Active view — live Monaco editor (features B / C / D / E)
// ---------------------------------------------------------------------------

function NotebookCellMonaco({
  cellId,
  language,
  value,
  disabled,
  ariaLabel,
  onChange,
  onBlur,
  onRunInPlace,
  onRunAdvance,
  onRunInsertBelow,
  onEscape,
  lineHeight,
}: NotebookCellEditorProps) {
  const { t } = useTranslation();
  const editorTheme = useSettingsStore(s => s.editorTheme);
  const fontSize = useSettingsStore(s => s.fontSize);
  const fontFamily = useSettingsStore(s => s.fontFamily);
  const vimMode = useSettingsStore(s => s.vimMode);
  const monacoLangId = monacoLanguageFor(language);

  const editorRef = useRef<EditorInstance | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const vimStatusBarRef = useRef<HTMLDivElement | null>(null);
  const vimAdapterRef = useRef<VimAdapter | null>(null);
  const [editorInstance, setEditorInstance] = useState<EditorInstance | null>(null);
  const [monacoInstance, setMonacoInstance] = useState<Monaco | null>(null);
  const [height, setHeight] = useState<number>(MIN_CELL_EDITOR_HEIGHT);

  const { syncOnMount, handleEditorChange } = useMonacoDocumentSync({
    value,
    onChange,
    editorRef,
    monacoRef,
    editSource: 'notebook-external',
    language: monacoLangId,
  });

  // Latest-callback refs so the once-registered Monaco commands always call
  // the current handlers without re-mounting the editor (the SqlMonacoEditor
  // pattern). `t` is stashed too so the localized Vim status bar reflects a
  // locale switch without tearing down the Vim adapter.
  const onBlurRef = useRef(onBlur);
  const onRunInPlaceRef = useRef(onRunInPlace);
  const onRunAdvanceRef = useRef(onRunAdvance);
  const onRunInsertBelowRef = useRef(onRunInsertBelow);
  const onEscapeRef = useRef(onEscape);
  const translateRef = useRef(t);
  useEffect(() => {
    onBlurRef.current = onBlur;
    onRunInPlaceRef.current = onRunInPlace;
    onRunAdvanceRef.current = onRunAdvance;
    onRunInsertBelowRef.current = onRunInsertBelow;
    onEscapeRef.current = onEscape;
    translateRef.current = t;
  }, [onBlur, onRunInPlace, onRunAdvance, onRunInsertBelow, onEscape, t]);

  // Inline lint + quick-fixes on the active JS/TS cell. The
  // tab object mirrors `<CodeEditor>`'s `useActiveTab` shape; a Python cell
  // falls through useInlineLint's LINTABLE guard untouched. Memoized so a
  // non-content re-render (e.g. an auto-height change) doesn't churn the
  // hook's effects with a fresh object identity.
  const lintTab = useMemo(
    () => ({ id: cellId, language: monacoLangId, content: value }),
    [cellId, monacoLangId, value]
  );
  useInlineLint(editorInstance, monacoInstance, lintTab);

  const handleBeforeMount = useCallback(
    (monaco: Monaco) => {
      defineCustomThemes(monaco);
      applyTypeScriptDefaults(monaco);
      void registerLanguageOnce(monaco, monacoLangId);
    },
    [monacoLangId]
  );

  const handleMount = useCallback<OnMount>(
    (editor, monaco) => {
      editorRef.current = editor;
      monacoRef.current = monaco;
      syncOnMount(editor, monaco);
      setEditorInstance(editor);
      setMonacoInstance(monaco);
      // A notebook tab has no main code editor, so registering the
      // focused cell as the active editor is unambiguous: the persistent
      // status bar's cursor + lint segments now track this cell. Cleared on
      // dispose so the bar never holds a torn-down editor.
      setActiveEditor(editor, monaco);
      // Adoption + perf signal. NO source on the wire.
      trackNotebookCellEditorMounted(language);
      // Entering edit mode focuses the editor (click + command-mode Enter
      // + run-and-advance all route here).
      editor.focus();

      // Jupyter-parity run keybinds. addCommand returns a binding id (not a
      // disposable); the commands tear down with the editor itself.
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
        onRunInPlaceRef.current();
      });
      editor.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.Enter, () => {
        onRunAdvanceRef.current();
      });
      editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Enter, () => {
        onRunInsertBelowRef.current();
      });
      // Esc drops to command mode, but only when no Monaco widget
      // is open (so Esc still closes suggest / find first).
      editor.addCommand(
        monaco.KeyCode.Escape,
        () => {
          onEscapeRef.current();
        },
        ESCAPE_TO_COMMAND_WHEN
      );

      // Auto-height: grow the host to the content height, capped, so the
      // cell list scrolls the page (not a nested editor) until the cap.
      const applyHeight = () => {
        const next = Math.min(
          Math.max(editor.getContentHeight(), MIN_CELL_EDITOR_HEIGHT),
          NOTEBOOK_CELL_EDITOR_MAX_HEIGHT
        );
        setHeight(next);
      };
      editor.onDidContentSizeChange(applyHeight);
      applyHeight();

      // Exit edit mode when the whole editor widget (incl. its popups) loses
      // focus — the parent flushes the draft + flips back to the static view.
      editor.onDidBlurEditorWidget(() => {
        onBlurRef.current();
      });

      editor.onDidDispose(() => {
        if (getActiveEditor() === editor) setActiveEditor(null);
        editorRef.current = null;
        monacoRef.current = null;
      });
    },
    [language, syncOnMount]
  );

  // Vim parity on the active cell, mirroring `<CodeEditor>`'s
  // adapter lifecycle (lazy chunk, localized status bar, dispose on
  // unmount / toggle-off). Keyed on the editor instance so it wires once
  // the editor has mounted.
  useEffect(() => {
    if (!vimMode || !editorInstance) return undefined;
    const statusNode = vimStatusBarRef.current;
    if (!statusNode) return undefined;
    let cancelled = false;
    void loadMonacoVim().then(mod => {
      if (cancelled || !mod) return;
      const LocalizedStatusBar = createLocalizedStatusBarClass(mod.StatusBar, (key, options) =>
        options !== undefined ? translateRef.current(key, options) : translateRef.current(key)
      );
      vimAdapterRef.current = mod.initVimMode(editorInstance, statusNode, LocalizedStatusBar);
    });
    return () => {
      cancelled = true;
      vimAdapterRef.current?.dispose();
      vimAdapterRef.current = null;
      statusNode.replaceChildren();
    };
  }, [vimMode, editorInstance]);

  return (
    <div className="grid gap-1" data-testid="notebook-code-cell-editor">
      <div
        className="overflow-hidden rounded border border-border-strong bg-background"
        style={{ height }}
      >
        <MonacoEditor
          height={height}
          language={monacoLangId}
          defaultValue={value}
          theme={editorTheme}
          beforeMount={handleBeforeMount}
          onMount={handleMount}
          onChange={handleEditorChange}
          options={{
            ...getSatelliteEditorOptions({ fontSize, fontFamily, ariaLabel }),
            lineHeight,
            readOnly: disabled,
            // Disposing on blur can leave the word highlighter's Delayer
            // promise rejected, which trips safe boot.
            occurrencesHighlight: 'off',
            // Let wheel events bubble to the cell list when the editor is
            // not internally scrolled, so the notebook still scrolls past a
            // focused cell.
            scrollbar: { alwaysConsumeMouseWheel: false },
          }}
        />
      </div>
      <VimStatusBar ref={vimStatusBarRef} vimEnabled={vimMode} />
    </div>
  );
}
