import { createLspEditorOpener } from './lspEditorOpener';
import MonacoEditor, { type Monaco, type OnMount } from '@monaco-editor/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { getActiveTab, useEditorStore } from '../../stores/editorStore';
import { useActiveTab } from '../../hooks/useActiveTab';
import { useRegisterProjectTestFileRun } from './useRegisterProjectTestFileRun';
import { useResultStore } from '../../stores/resultStore';
import { useDebuggerStore } from '../../stores/debuggerStore';
import { pausedLineResults } from '../../utils/debuggerLocals';
import { PRESENTER_EDITOR_FONT_LIFT, usePresenterModeStore } from '../../stores/presenterModeStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { languageSupportsDebugger, monacoLanguageFor } from '../../utils/languageMeta';
import { lspModelPathForTab } from '../../utils/filePath';
import { fontStackSupportsLigatures } from '../Settings/settingsOptions';
import {
  configureMonaco,
  applyTypeScriptDefaults,
  registerLanguageOnce,
  prefetchLanguage,
} from '../../monaco';
import { getDiagnosticKey } from '../../utils/editorExecutionDecorations';
import { runWhenIdle } from '../../utils/runWhenIdle';
import { runtimeModeTranspilesTypeScript } from '../../../shared/runtimeModes';
import { isHiddenUndefinedLineResult } from '../../hooks/inlineResultVisibility';
import { useExecutionMarkers } from '../../hooks/useExecutionMarkers';
import { useBreakpointGutter } from '../../hooks/useBreakpointGutter';
import { useEditorHighlightSync } from '../../hooks/useEditorHighlightSync';
import { useLanguageIntelligenceDiagnostics } from '../../hooks/useLanguageIntelligenceDiagnostics';
import { useInlineLint } from '../../hooks/useInlineLint';
import { useSmartPaste } from '../../hooks/useSmartPaste';
import { useGoLspDocumentSync } from '../../hooks/useGoLspLifecycle';
import { useRustLspDocumentSync } from '../../hooks/useRustLspLifecycle';
import { rememberCodeCursor, setActiveEditor } from '../../runtime/editorAccess';
import { applyEditorInsert, useEditorInsertStore } from '../../runtime/editorInsert';
import { loadMonacoVim, type VimAdapter } from '../../runtime/monacoVim';
import { notifyDependencyDetectionPaste } from '../../hooks/dependencyDetectionPaste';
import { useEntitlement } from '../../hooks/useEntitlement';
import { openExplainCodeForEditor } from '../../stores/aiExplainCodeStore';
import { openEditSelectionForEditor } from '../../stores/aiEditSelectionStore';
import { pushLocalAiUpsell } from '../../utils/upsellNotice';
import { EditorEmptyState } from './EditorEmptyState';
import { getEditorOptions } from './editorOptions';
import { useCompactGutter } from './useCompactGutter';
import { useAutoLogActiveLanguage } from './dockNotices';
import { defineCustomThemes } from './editorThemes';
import { VimStatusBar } from './VimStatusBar';
import { createLocalizedStatusBarClass } from './vimStatusBarFactory';
import { emitCommand } from '../../stores/commandBus';
import { InlineResultWidgetsHost } from './InlineResultWidgetsHost';
import { DebuggerStepHudHost } from '../Debugger/DebuggerStepHudHost';
import { ErrorLineRowHost } from '../AI/ErrorLineRowHost';
import { TestLineAnswersHost } from '../ProjectTests/TestLineAnswersHost';
import { registerSelectionTransferActions } from '../../utils/selectionTransfer';
import { useRunStale, useRunStaleAgeProperty } from '../../hooks/useRunStale';
import { bindStopRunKey } from './stopRunKeybinding';
import { TimelineLineHost } from '../Timeline/TimelineLineHost';
import { PulseRailHost } from './PulseRailHost';
import { PULSE_RAIL_WIDTH } from '../../utils/pulseRail';
import { cn } from '../../utils/cn';
import { RunRegionsHost } from '../RunRegions/RunRegionsHost';

configureMonaco();

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const RAIL_STYLE = { '--rail-center': `${PULSE_RAIL_WIDTH / 2}px` } as CSSProperties;

export function CodeEditor() {
  const activeTabId = useEditorStore(state => state.activeTabId);
  const updateContent = useEditorStore(state => state.updateContent);
  const pendingReveal = useEditorStore(state => state.pendingReveal);
  const pendingInsert = useEditorInsertStore(state => state.request);
  const clearPendingReveal = useEditorStore(state => state.clearPendingReveal);
  // Shallow slice: the settings store holds ~50 fields, and subscribing to
  // the whole object re-rendered the editor (and rebuilt its Monaco options)
  // on every unrelated preference change.
  const { editorTheme, fontSize, fontFamily, wordWrap, minimap } = useSettingsStore(
    useShallow(state => ({
      editorTheme: state.editorTheme,
      fontSize: state.fontSize,
      fontFamily: state.fontFamily,
      wordWrap: state.wordWrap,
      minimap: state.minimap,
    }))
  );
  const vimMode = useSettingsStore(state => state.vimMode);
  const { t, i18n } = useTranslation();
  // Stash `t` in a ref so the Vim init effect doesn't re-run (and tear
  // down + rebuild the Vim layer, dropping the user's mode + buffer
  // cursor) every time react-i18next emits a fresh translator
  // identity. The localized status-bar subclass still resolves the
  // current locale because it reads through the ref every setMode call.
  const translateRef = useRef(t);
  useEffect(() => {
    translateRef.current = t;
  }, [t]);
  const lineResults = useResultStore(state => state.lineResults);
  const lineTimings = useResultStore(state => state.lineTimings);
  const presenterActive = usePresenterModeStore(state => state.active);
  const diagnostics = useResultStore(state => state.diagnostics);
  const executionSource = useResultStore(state => state.executionSource);
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const vimAdapterRef = useRef<VimAdapter | null>(null);
  const vimStatusBarRef = useRef<HTMLDivElement | null>(null);
  const lastRevealedDiagnosticKeyRef = useRef<string | null>(null);
  const cursorBroadcastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Track the mounted editor + monaco namespace in
  // state so effects can react to mount (refs alone don't re-render).
  // The refs remain the imperative bridge for diagnostics, reveal
  // commands, and editor-access cleanup.
  const [editorInstance, setEditorInstance] = useState<Parameters<OnMount>[0] | null>(null);
  const [monacoInstance, setMonacoInstance] = useState<Monaco | null>(null);
  const [answerHeaderSlot, setAnswerHeaderSlot] = useState<HTMLDivElement | null>(null);
  const { applyDiagnostics, clearMarkers } = useExecutionMarkers();
  // The snapshot of the pause on screen: the frame's values with its depth.
  const pause = useDebuggerStore(state => (state.pausedFrame ? state.lastPause : null));
  const previousPause = useDebuggerStore(state => state.previousPause);
  const pauseCallStack = useDebuggerStore(state => state.pausedFrame?.callStack);
  const pauseFrameLines = useDebuggerStore(state => state.pausedFrame?.frameLines);
  const showPauseChanges = useDebuggerStore(state => state.showPauseChanges);
  const visibleLineResults = useMemo(
    () => lineResults.filter(result => !isHiddenUndefinedLineResult(result)),
    [lineResults]
  );

  const effectiveFontLigatures = fontStackSupportsLigatures(fontFamily);
  const compactGutter = useCompactGutter(editorInstance);
  // Only the Worker runtime (and Python) answers, so other runtimes keep Monaco's swatches.
  const onWorkerRuntime = useEditorStore(state => (getActiveTab(state)?.runtimeMode ?? 'worker') === 'worker');
  const answersShowColors = useAutoLogActiveLanguage() !== null && onWorkerRuntime;
  // Stable options object: @monaco-editor/react diffs `options` by
  // identity and calls `editor.updateOptions` (a relayout) whenever it
  // changes, so it must only change when one of its inputs does.
  // Presenter mode lifts the editor font without touching the persisted
  // preference.
  const editorOptions = useMemo(
    () =>
      getEditorOptions({
        fontSize: presenterActive ? fontSize + PRESENTER_EDITOR_FONT_LIFT : fontSize,
        fontFamily,
        fontLigatures: effectiveFontLigatures,
        wordWrap,
        minimap,
        compactGutter,
        answersShowColors,
      }),
    [presenterActive, fontSize, fontFamily, effectiveFontLigatures, wordWrap, minimap, compactGutter, answersShowColors]
  );

  const activeTab = useActiveTab();
  useRegisterProjectTestFileRun(activeTab ?? null);
  // While paused here, the frame's values join what the run has logged so far.
  // Keyed on the pause's fields: a watch sync replaces the snapshot without moving any value.
  const pauseTabId = pause?.tabId;
  const pauseLine = pause?.line;
  const pauseLocals = pause?.locals;
  const pauseDepth = pause?.depth;
  const pauseFrame = pause?.frame;
  const inlineLineResults = useMemo(
    () =>
      activeTab && pauseTabId === activeTab.id && pauseLine !== undefined && pauseLocals && pauseDepth !== undefined
        ? [
            ...visibleLineResults,
            ...pausedLineResults(
              {
                tabId: pauseTabId,
                line: pauseLine,
                locals: pauseLocals,
                depth: pauseDepth,
                frame: pauseFrame,
                callStack: pauseCallStack,
                frameLines: pauseFrameLines,
              },
              previousPause,
              activeTab.content,
              activeTab.language,
              showPauseChanges
            ),
          ]
        : visibleLineResults,
    [
      activeTab,
      pauseTabId,
      pauseLine,
      pauseLocals,
      pauseDepth,
      pauseFrame,
      pauseCallStack,
      pauseFrameLines,
      previousPause,
      showPauseChanges,
      visibleLineResults,
    ]
  );

  // "Explain with AI" over a selection (or the whole buffer) is
  // the first main-editor AI affordance. Registered as a Monaco context-menu
  // action, gated by LOCAL_AI (invisible on Free); it opens a consent-first
  // dialog rendered by AiExplainCodeHost (also reachable from the command
  // palette). The action closure reads live tab context through a ref so it
  // never needs re-registering on every keystroke.
  const aiEntitled = useEntitlement('LOCAL_AI');
  // Set before Monaco swaps in a tab's text, and kept through the unmount, so a cursor move
  // right after leaving for another surface is still recorded for the tab it happened in.
  const shownTabIdRef = useRef<string | null>(null);
  const shownTabId = activeTab && !activeTab.kind ? activeTab.id : null;
  useLayoutEffect(() => {
    shownTabIdRef.current = shownTabId;
  }, [shownTabId]);
  const explainCtxRef = useRef<{ id: string; language: string; name: string } | null>(null);
  useEffect(() => {
    explainCtxRef.current = activeTab
      ? { id: activeTab.id, language: activeTab.language, name: activeTab.name }
      : null;
  }, [activeTab]);
  useLanguageIntelligenceDiagnostics(editorInstance, monacoInstance, activeTab);
  // Inline lint: per-language toggle over Monaco's native JS/TS
  // diagnostics + custom 'lingua-lint' markers + quick-fix provider.
  useInlineLint(editorInstance, monacoInstance, activeTab);
  // Smart paste detection: share-link / capsule / cURL / stack-trace /
  // large-JSON paste intents surfaced as a non-blocking import toast.
  useSmartPaste(editorInstance, monacoInstance);
  useRustLspDocumentSync(editorInstance, activeTab);
  useGoLspDocumentSync(editorInstance, activeTab);

  // Rust tabs are the only ones mounted with an explicit `path` (so the
  // LSP can address the document by URI), which switches
  // @monaco-editor/react into keep-models-per-path mode — and nothing
  // disposed those models when their tab closed, leaking text +
  // tokenization state per closed Rust tab for the session lifetime.
  // The selector folds the expected model URIs into one string so this
  // effect only re-runs when the Rust tab set (id / name / filePath)
  // actually changes, never per keystroke.
  const ownedLspModelPaths = useRef(new Set<string>());
  const expectedRustModelPaths = useEditorStore(state =>
    state.tabs
      .map(tab => lspModelPathForTab(tab))
      .filter(Boolean)
      .join('\n')
  );
  useEffect(() => {
    if (!monacoInstance) return;
    const expected = new Set(
      expectedRustModelPaths
        .split('\n')
        .filter(Boolean)
        .map(path => monacoInstance.Uri.parse(path).toString())
    );
    for (const uri of expected) ownedLspModelPaths.current.add(uri);
    const mounted = editorRef.current?.getModel() ?? null;
    for (const model of monacoInstance.editor.getModels()) {
      if (model === mounted) continue;
      if (model.getLanguageId() !== 'rust' && model.getLanguageId() !== 'go') continue;
      // Only sweep models we minted (per-tab `path`): exact-URI match
      // against the live Rust tab set. Anything else (diff panels,
      // detached buffers from other surfaces) is left alone.
      const uri = model.uri.toString();
      if (!ownedLspModelPaths.current.has(uri) || expected.has(uri)) continue;
      model.dispose();
      ownedLspModelPaths.current.delete(uri);
    }
  }, [monacoInstance, expectedRustModelPaths]);
  useEffect(() => {
    if (!monacoInstance) return;
    const disposable = monacoInstance.editor.registerEditorOpener(createLspEditorOpener());
    return () => disposable.dispose();
  }, [monacoInstance]);
  // Glyph-margin breakpoint markers + click-to-toggle. The hook self-gates on
  // debugger-capable JS/TS tabs and desktop Python so other languages stay
  // byte-identical in the DOM.
  useBreakpointGutter(editorInstance, monacoInstance, {
    activeTabId: activeTab?.id ?? null,
    language: activeTab?.language,
    toggleAriaLabel: (line, modes) => t(modes ? 'debugger.gutter.toggleModes' : 'debugger.gutter.togglePauseOnly', { line }),
    skippedSyncLabel: (line) => t('debugger.gutter.skippedSync', { line }),
  });
  // Listen for editor.highlightLine commands
  // emitted by `<OutputLineBadge>` on hover, apply the
  // `lingua-highlight-flash` decoration to the hinted line, and
  // reveal offscreen lines via `editor.revealLineInCenter`.
  useEditorHighlightSync(editorRef);

  // Lazy per-language Monaco registration. Pre-fetch the active
  // language once on first mount (idle) so first paint colors fast, then
  // register on every language change once the editor's monaco instance exists.
  const activeLanguage = activeTab?.language;
  const didPrefetchLanguageRef = useRef(false);
  useEffect(() => {
    if (didPrefetchLanguageRef.current || !activeLanguage) return;
    didPrefetchLanguageRef.current = true;
    prefetchLanguage(monacoLanguageFor(activeLanguage));
  }, [activeLanguage]);
  useEffect(() => {
    if (!monacoInstance || !activeLanguage) return;
    void registerLanguageOnce(monacoInstance, monacoLanguageFor(activeLanguage));
  }, [monacoInstance, activeLanguage]);
  // Warm the TypeScript toolchain on idle once a TS buffer is active. The
  // first TS run otherwise pays for a dynamic import of esbuild-wasm plus its
  // initialize handshake, which dominated the measured first-run median:
  // 292.6 ms before this, 191.6 ms after, on non-overlapping sample ranges.
  // On desktop it starts Node's type stripper in main instead.
  // `prepareRunner` dedupes through the manager's own init map and
  // `loadEsbuild` shares one in-flight promise, so firing early only moves the
  // cost, it cannot duplicate it.
  //
  // The manager is reached through a dynamic import on purpose. This component
  // is already behind a lazy boundary, so the hazard is not the boot path —
  // it is THIS chunk: a static edge would bundle the runner graph, and
  // esbuild-wasm with it, into the editor chunk that every session loads,
  // making people who never open a TypeScript buffer pay for it.
  // `tests/build/codeEditorChunkBoundary.test.ts` is the gate on that.
  //
  // Gated on the runtime mode too: Browser Preview, Deno and Bun reach runners
  // that never transpile, so warming there would download esbuild for a run
  // that will not use it — the opposite of the point. The mode is a dependency
  // so a tab switched back to Worker or Node still gets its warm. Node on the
  // web build resolves to a desktop-only stand-in that warms nothing, so that
  // attempt hands the warm back for the next mode.
  const activeRuntimeMode = activeTab?.runtimeMode;
  const didWarmTypeScriptRef = useRef(false);
  useEffect(() => {
    if (didWarmTypeScriptRef.current || activeLanguage !== 'typescript') return;
    if (!runtimeModeTranspilesTypeScript(activeRuntimeMode)) return;
    return runWhenIdle(() => {
      didWarmTypeScriptRef.current = true;
      // Warming is optional: a failed prefetch must not surface here, because
      // the real run still owns its own error reporting.
      void import('../../runners/manager')
        .then(({ runnerManager }) => runnerManager.prepareRunner('typescript', activeRuntimeMode))
        .then(({ unavailable }) => {
          if (unavailable) didWarmTypeScriptRef.current = false;
        })
        .catch(() => {});
    });
  }, [activeLanguage, activeRuntimeMode]);

  const handleBeforeMount = useCallback((monaco: Monaco) => {
    // Monaco's Cmd/Ctrl+Enter inserts a line and swallows the key, so the app's Run shortcut never fired inside the editor.
    monaco.editor.addKeybindingRules([{ keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, command: '-editor.action.insertLineAfter' }]);
    defineCustomThemes(monaco);
    applyTypeScriptDefaults(monaco);
    // pre-register the scratchpad happy-path languages so a blank
    // JS/TS tab colors within one frame; every other language is registered
    // lazily by the active-language effect above.
    void registerLanguageOnce(monaco, 'javascript');
    void registerLanguageOnce(monaco, 'typescript');
  }, []);

  const handleEditorMount: OnMount = useCallback((editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    setEditorInstance(editor);
    setMonacoInstance(monaco);
    // Register the editor with the
    // module-level ref the keyboard-shortcut bus consults to read
    // the cursor line. Cleared in the matching unmount effect below.
    // Also hand over the `monaco` namespace so the persistent
    // status bar can read marker severities + `getModelMarkers`.
    setActiveEditor(editor, monaco);
    const rememberCursor = (position: { lineNumber: number; column: number } | null) => {
      const tabId = shownTabIdRef.current;
      if (position && tabId) rememberCodeCursor({ tabId, line: position.lineNumber, column: position.column });
    };
    rememberCursor(editor.getPosition());

    // Let the dependency detection runner
    // see paste events so it can drop to the 60ms paste debounce
    // instead of the 300ms keystroke debounce on the very next
    // tick.
    editor.onDidPaste(() => {
      notifyDependencyDetectionPaste();
    });
    // Symmetric inverse direction:
    // cursor settled on line N → emit editor.sourceLineHovered so any
    // `<ConsolePanel>` row whose `origin.line === N` can pulse for
    // the next 1500ms. Debounced 200ms so a normal cursor-move
    // burst (arrow keys, click + drag) does not stream events.
    //
    // Keep one pending command so cursor bursts
    // collapse to the final settled line.
    editor.onDidChangeCursorPosition(event => {
      rememberCursor(event.position);
      const line = event.position.lineNumber;
      if (!Number.isFinite(line) || line <= 0) return;
      if (cursorBroadcastTimerRef.current) {
        clearTimeout(cursorBroadcastTimerRef.current);
      }
      cursorBroadcastTimerRef.current = setTimeout(() => {
        emitCommand('editor.sourceLineHovered', { line, durationMs: 1500 });
        cursorBroadcastTimerRef.current = null;
      }, 200);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (cursorBroadcastTimerRef.current) {
        clearTimeout(cursorBroadcastTimerRef.current);
        cursorBroadcastTimerRef.current = null;
      }
      setActiveEditor(null);
    };
  }, []);

  const runStale = useRunStale();
  // A run in flight keeps the previous run's marks, dimmed, until it answers.
  const runHeld = useResultStore(
    state =>
      (state.isAutoRunning || state.isManualRunning) &&
      state.keptAnswers?.tabId === activeTabId &&
      state.lineResults.length === 0 &&
      state.lineTimings.length === 0
  );
  const runStateRef = useRef<HTMLDivElement>(null);
  useRunStaleAgeProperty(runStateRef, runStale.ranAt);

  useEffect(() => {
    if (!editorInstance || !monacoInstance) return;
    const binding = bindStopRunKey(editorInstance, monacoInstance, t('shortcuts.item.stopRun.label'));
    return () => binding.dispose();
  }, [editorInstance, monacoInstance, t]);

  // Register AI context-menu actions (Explain, Edit). On Free they stay
  // discoverable with a PRO suffix and open the upgrade notice when clicked.
  useEffect(() => {
    const editor = editorInstance;
    if (!editor) return;
    const proSuffix = aiEntitled ? '' : ` (${t('actionPill.badgePro')})`;
    const showAiUpsell = () => pushLocalAiUpsell(t);
    const action = editor.addAction({
      id: 'lingua.ai.explainSelection',
      label: `${t('ai.explainCode.action')}${proSuffix}`,
      contextMenuGroupId: '9_ai',
      contextMenuOrder: 1,
      run: ed => {
        if (!aiEntitled) {
          showAiUpsell();
          return;
        }
        const ctx = explainCtxRef.current;
        if (!ctx) return;
        openExplainCodeForEditor(ed, ctx.language, ctx.name);
      },
    });
    const edit = editor.addAction({
      id: 'lingua.ai.editSelection',
      label: `${t('ai.editCode.action')}${proSuffix}`,
      contextMenuGroupId: '9_ai',
      contextMenuOrder: 2,
      run: ed => {
        if (!aiEntitled) {
          showAiUpsell();
          return;
        }
        const ctx = explainCtxRef.current;
        if (ctx) openEditSelectionForEditor(ed, ctx.language, ctx.name, ctx.id);
      },
    });
    return () => {
      action.dispose();
      edit.dispose();
    };
  }, [editorInstance, aiEntitled, t]);

  // Context-menu breakpoint toggle keeps breakpoints reachable with a mouse
  // even when narrow panes hide the glyph margin (`compactGutter`).
  useEffect(() => {
    const editor = editorInstance;
    if (!editor || !languageSupportsDebugger(activeLanguage)) return;
    const toggleAction = editor.addAction({
      id: 'lingua.debugger.toggleBreakpoint',
      label: t('editor.contextMenu.toggleBreakpoint'),
      contextMenuGroupId: '9_debugger',
      contextMenuOrder: 1,
      run: ed => {
        const tab = getActiveTab(useEditorStore.getState());
        const line = ed.getPosition()?.lineNumber;
        if (!tab || !line || !languageSupportsDebugger(tab.language)) return;
        useDebuggerStore.getState().toggleBreakpoint(tab.id, line);
      },
    });
    return () => toggleAction.dispose();
  }, [editorInstance, activeLanguage, t]);

  useEffect(() => {
    if (!editorInstance) return;
    return registerSelectionTransferActions(
      editorInstance,
      () => getActiveTab(useEditorStore.getState()),
      {
        reference: t('editor.selectionTransfer.reference.label'),
        context: t('editor.selectionTransfer.context.label'),
      }
    );
  }, [editorInstance, i18n.language, t]);

  useEffect(() => {
    applyDiagnostics(editorRef.current, diagnostics, monacoRef.current);
    const editor = editorRef.current;
    const nextDiagnosticKey = getDiagnosticKey(diagnostics);
    const primaryDiagnostic = diagnostics[0];

    if (!nextDiagnosticKey) {
      lastRevealedDiagnosticKeyRef.current = null;
      return;
    }

    if (
      !editor ||
      executionSource !== 'manual' ||
      nextDiagnosticKey === lastRevealedDiagnosticKeyRef.current
    ) {
      return;
    }

    if (!primaryDiagnostic) {
      lastRevealedDiagnosticKeyRef.current = nextDiagnosticKey;
      return;
    }

    editor.revealLineInCenter(primaryDiagnostic.line);
    editor.setPosition({
      lineNumber: primaryDiagnostic.line,
      column: primaryDiagnostic.column ?? 1,
    });
    lastRevealedDiagnosticKeyRef.current = nextDiagnosticKey;
  }, [applyDiagnostics, diagnostics, executionSource]);

  // Apply pending reveals queued by other surfaces (Project Search, Go to
  // Symbol). The request is addressed by either tabId (same-tab surfaces like
  // Go to Symbol that target the active unsaved tab) or filePath (open-file
  // flows). When both are supplied, tabId wins since it's the tighter id.
  //
  // The effect depends on `activeTab?.id` and `activeTab?.content` so a
  // reveal fires both when the target tab becomes active and when its content
  // finishes loading from disk — otherwise revealLineInCenter on a freshly
  // opened tab can run before Monaco has the content populated and land on a
  // clipped viewport.
  useEffect(() => {
    if (!pendingReveal) return;
    const editor = editorRef.current;
    if (!editor || !activeTab) return;

    const matchesActiveTab = pendingReveal.tabId
      ? pendingReveal.tabId === activeTab.id
      : pendingReveal.filePath !== undefined && activeTab.filePath === pendingReveal.filePath;
    if (!matchesActiveTab) return;

    editor.revealLineInCenter(pendingReveal.line);
    editor.setPosition({
      lineNumber: pendingReveal.line,
      column: pendingReveal.column ?? 1,
    });
    if (pendingReveal.endLine !== undefined)
      editor.setSelection({
        startLineNumber: pendingReveal.line,
        startColumn: pendingReveal.column ?? 1,
        endLineNumber: pendingReveal.endLine,
        endColumn: pendingReveal.endColumn ?? 1,
      });
    editor.focus();
    clearPendingReveal();
    // `activeTab` is the ref we branch on; eslint's exhaustive-deps rule
    // correctly flags it. The `!pendingReveal` short-circuit on line 108
    // makes re-runs cheap when no reveal is queued.
  }, [pendingReveal, activeTab, clearPendingReveal]);

  // Runs after Monaco's own effect swaps in the tab's text, so the insert lands in that tab.
  const activeTabIdForInsert = activeTab?.id;
  useEffect(() => {
    if (!pendingInsert || !editorInstance || !monacoInstance) return;
    useEditorInsertStore.setState({ request: null });
    if (pendingInsert.tabId === activeTabIdForInsert) applyEditorInsert(editorInstance, monacoInstance, pendingInsert);
  }, [pendingInsert, editorInstance, monacoInstance, activeTabIdForInsert]);

  useEffect(() => {
    return () => {
      clearMarkers(editorRef.current, monacoRef.current);
    };
  }, [clearMarkers]);

  // Wire the Vim layer when the toggle flips on, dispose when
  // it flips off (or when the editor unmounts / active tab changes).
  // The localized status-bar subclass routes through `translateRef.current`
  // so locale switches reflect immediately on the next mode-change event
  // without re-initializing the Vim adapter and dropping the user's
  // buffer position.
  // Keyed on `editorInstance`, not the ref: Monaco mounts a few renders
  // after this component, and an effect that only read the ref would have
  // already bailed out by then and never attached Vim.
  useEffect(() => {
    if (!vimMode) return;
    let cancelled = false;
    const editor = editorInstance;
    const statusNode = vimStatusBarRef.current;
    if (!editor || !statusNode) return;

    void loadMonacoVim().then(mod => {
      if (cancelled || !mod) return;
      const LocalizedStatusBar = createLocalizedStatusBarClass(mod.StatusBar, (key, options) =>
        options !== undefined ? translateRef.current(key, options) : translateRef.current(key)
      );
      vimAdapterRef.current = mod.initVimMode(editor, statusNode, LocalizedStatusBar);
    });

    return () => {
      cancelled = true;
      vimAdapterRef.current?.dispose();
      vimAdapterRef.current = null;
      // Clear any DOM the upstream class wrote into the host node so
      // toggling off leaves a clean slate. `replaceChildren()` with no
      // arguments is the standards-track equivalent of `innerHTML = ''`
      // without the linter false-positive about XSS.
      statusNode.replaceChildren();
    };
  }, [vimMode, activeTab?.id, editorInstance]);

  if (!activeTab) {
    return <EditorEmptyState />;
  }

  const editorPath = lspModelPathForTab(activeTab);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <RunRegionsHost editor={editorInstance} monaco={monacoInstance} />
      <div ref={setAnswerHeaderSlot} className="contents" />
      <div
        ref={runStateRef}
        className={cn('lingua-pulse-rail-host min-h-0 flex-1', runStale.stale && 'run-stale', runHeld && 'run-held')}
        style={RAIL_STYLE}
        data-testid="editor-run-state"
        data-stale={runStale.stale ? 'true' : undefined}
      >
        <MonacoEditor
          height="100%"
          language={monacoLanguageFor(activeTab.language)}
          path={editorPath}
          value={activeTab.content}
          theme={editorTheme}
          beforeMount={handleBeforeMount}
          onMount={handleEditorMount}
          onChange={value => {
            if (value !== undefined) {
              updateContent(activeTab.id, value);
            }
          }}
          options={editorOptions}
        />
        <InlineResultWidgetsHost
          editor={editorInstance}
          monaco={monacoInstance}
          lineResults={inlineLineResults}
          tabId={activeTabId}
          lineTimings={lineTimings}
          language={activeTab?.language}
          headerSlot={answerHeaderSlot}
        />
        <DebuggerStepHudHost editor={editorInstance} monaco={monacoInstance} tabId={activeTabId} />
        <TimelineLineHost editor={editorInstance} monaco={monacoInstance} tabId={activeTabId} />
        <PulseRailHost editor={editorInstance} monaco={monacoInstance} tabId={activeTabId} stale={runStale.stale} held={runHeld} />
        <TestLineAnswersHost editor={editorInstance} monaco={monacoInstance} headerSlot={answerHeaderSlot} />
        <ErrorLineRowHost
          editor={editorInstance}
          monaco={monacoInstance}
          tabId={activeTabId}
          language={activeTab?.language}
        />
      </div>
      <VimStatusBar ref={vimStatusBarRef} vimEnabled={vimMode} />
    </div>
  );
}
