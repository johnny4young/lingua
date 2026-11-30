import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type * as monacoTypes from 'monaco-editor';
import { useTranslation } from 'react-i18next';
import '../../i18n/debuggerCatalog';
import '../../i18n/answersCatalog';
import { useShortcutLabel } from '../../hooks/useShortcutLabel';
import { useEditorStore } from '../../stores/editorStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { ShortcutId } from '../../data/keyboardShortcuts';
import { useDebuggerControls } from './useDebuggerControls';
import { MODULE_FRAME, pauseDepth, pausedFunctionName, stackRows } from '../../utils/debuggerStack';
import { useLineWidget } from '../Editor/useLineWidget';
import { answerColumnBand } from '../Editor/answerColumnGeometry';
import { answerLayout, type AnswerRow } from '../Editor/answerLayout';
import { DEBUGGER_HUD_HEIGHT } from './debuggerHudGeometry';
import { Glyph } from '../ui/Glyph';
import type { GlyphName } from '../ui/glyphSet';
import './stepHud.css';

const HUD_ID = 'lingua.debugger.stepHud';
/** Key caps give way first, then every label but Continue's; the tooltip and accessible name keep both. */
const HUD_FIT_STEPS = ['full', 'labels', 'glyphs'] as const;
type HudFit = (typeof HUD_FIT_STEPS)[number];
// Room kept clear of the editor's right edge.
const HUD_EDGE = 12;

export interface DebuggerStepHudProps {
  editor: monacoTypes.editor.IStandaloneCodeEditor | null;
  monaco: typeof monacoTypes | null;
  tabId: string | null;
}

/**
 * The only step bar: a row reserved under the paused line so no code is
 * covered, and the toolbar in that row. Where and how deep the pause is lives
 * in the run meter.
 */
export function DebuggerStepHud({ editor, monaco, tabId }: DebuggerStepHudProps) {
  const { t, i18n } = useTranslation();
  const { pausedFrame, canStepOut, resume, step, runToEnd } = useDebuggerControls();
  const line = pausedFrame && pausedFrame.tabId === tabId ? pausedFrame.line : null;
  const callStack = pausedFrame && pausedFrame.tabId === tabId ? pausedFrame.callStack : null;
  const frameName = useMemo(() => (callStack?.length ? pausedFunctionName(stackRows(callStack)) : null), [callStack]);
  const fileName = useEditorStore(state => (frameName === '' ? state.tabs.find(tab => tab.id === tabId)?.name : undefined));
  const [node] = useState(() => document.createElement('div'));
  const toolbarRef = useRef<HTMLDivElement>(null);
  const shortcutOverrides = useSettingsStore(state => state.shortcutOverrides);

  const frameLabel = useMemo(() => {
    if (!callStack || frameName === null) return null;
    const depth = pauseDepth(callStack);
    if (frameName && depth > 0) return t('answers.header.frame', { name: frameName, depth });
    return t('answers.header.module', { name: frameName || fileName || MODULE_FRAME });
  }, [callStack, frameName, fileName, t]);

  useEffect(() => {
    if (!editor || !monaco || line === null) return;
    const layout = answerLayout(editor);
    const tracker = editor.createDecorationsCollection([{ range: new monaco.Range(line, 1, line, 1), options: {} }]);
    // First in the stack under its line, above any answer's row.
    const row: AnswerRow = { line, height: DEBUGGER_HUD_HEIGHT };
    layout.publish('hud', { rows: [row] });
    let frame = 0;
    // An edit can part the row from the paused line; it rejoins the line once the edit settles.
    const edits = editor.onDidChangeModelContent(() => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const tracked = tracker.getRange(0)?.startLineNumber ?? row.line;
        if (tracked === row.line) return;
        row.line = tracked;
        layout.publish('hud', { rows: [row] });
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      edits.dispose();
      tracker.clear();
      layout.publish('hud');
    };
  }, [editor, monaco, line]);
  // Edits move the reserved row, so the toolbar follows the line.
  useLineWidget(editor, monaco, line, node, { id: HUD_ID, placement: 'below' });
  // After useLineWidget: the toolbar only has a width once its widget is in the editor.
  const { fit, narrow, frameHidden } = useHudLayout(editor, toolbarRef, line, i18n.language, shortcutOverrides, frameLabel);
  const narrowFrameLabel = narrow ? frameLabel : null;

  if (line === null) return null;
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t('debugger.hud.label')}
      data-testid="debugger-step-hud"
      data-fit={fit}
      data-frame-hidden={frameHidden ? 'true' : undefined}
      className="debugger-hud mt-1.5 inline-flex items-center gap-0.5 whitespace-nowrap rounded-[10px] border border-border-strong bg-bg-panel p-1 shadow-e2"
    >
      <HudButton fit={fit} primary glyph="continue" label={t('debugger.actions.continue')} hint={t('debugger.actions.continueHint')} shortcut="debugger-continue" onClick={resume} testid="debugger-hud-continue" />
      <HudButton fit={fit} glyph="stepOver" label={t('debugger.actions.stepOver')} hint={t('debugger.actions.stepOverHint')} shortcut="debugger-step-over" onClick={() => step('over')} testid="debugger-hud-step-over" />
      <HudButton fit={fit} glyph="stepInto" label={t('debugger.actions.stepInto')} hint={t('debugger.actions.stepIntoHint')} shortcut="debugger-step-into" onClick={() => step('into')} testid="debugger-hud-step-into" />
      <HudButton
        fit={fit}
        glyph="stepOut"
        label={t('debugger.actions.stepOut')}
        hint={canStepOut ? t('debugger.actions.stepOutHint') : t('debugger.actions.stepOut.disabledHint')}
        shortcut="debugger-step-out"
        onClick={() => step('out')}
        disabled={!canStepOut}
        testid="debugger-hud-step-out"
      />
      <HudButton fit={fit} glyph="runToEnd" label={t('debugger.actions.detach')} hint={t('debugger.actions.detachHint')} onClick={runToEnd} testid="debugger-hud-run-to-end" />
      {narrowFrameLabel ? (
        <span
          data-testid="debugger-hud-frame"
          title={narrowFrameLabel}
          className="debugger-hud-frame ml-1 max-w-[180px] truncate rounded-md border border-border-subtle bg-bg-inset px-2 py-0.5 font-mono text-micro text-fg-muted"
        >
          {narrowFrameLabel}
        </span>
      ) : null}
    </div>,
    node
  );
}

/**
 * The first step at which the toolbar fits the editor's content width, plus
 * whether the answer column has collapsed below the line (narrow mode).
 */
function useHudLayout(
  editor: monacoTypes.editor.IStandaloneCodeEditor | null,
  toolbarRef: RefObject<HTMLDivElement | null>,
  line: number | null,
  // The locale, key bindings, and compact frame pill change the bar's width.
  language: string,
  shortcuts: unknown,
  frameLabel: string | null
): { fit: HudFit; narrow: boolean; frameHidden: boolean } {
  const [fit, setFit] = useState<HudFit>('full');
  const [narrow, setNarrow] = useState(false);
  const [frameHidden, setFrameHidden] = useState(false);
  useEffect(() => {
    const toolbar = toolbarRef.current;
    if (!editor || !toolbar || line === null) return;
    // Height-only layouts (a dock drag) skip the reflows.
    let lastWidth = -1;
    const measure = () => {
      const layoutInfo = editor.getLayoutInfo();
      const width = layoutInfo.contentWidth;
      if (width === lastWidth) return;
      lastWidth = width;
      setNarrow(answerColumnBand(layoutInfo).narrow);
      const room = width - HUD_EDGE;
      delete toolbar.dataset.frameHidden;
      const step =
        HUD_FIT_STEPS.find(candidate => {
          toolbar.dataset.fit = candidate;
          return toolbar.offsetWidth <= room;
        }) ?? 'glyphs';
      toolbar.dataset.fit = step;
      const hideFrame = step === 'glyphs' && toolbar.offsetWidth > room;
      if (hideFrame) toolbar.dataset.frameHidden = 'true';
      else delete toolbar.dataset.frameHidden;
      setFit(step);
      setFrameHidden(hideFrame);
    };
    measure();
    const layout = editor.onDidLayoutChange(measure);
    return () => layout.dispose();
  }, [editor, toolbarRef, line, language, shortcuts, frameLabel, narrow]);
  return { fit, narrow, frameHidden };
}

function HudButton({
  fit,
  glyph,
  label,
  hint,
  shortcut,
  onClick,
  disabled = false,
  primary = false,
  testid,
}: {
  fit: HudFit;
  glyph: GlyphName;
  label: string;
  hint: string;
  shortcut?: ShortcutId;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  testid: string;
}) {
  const keyLabel = useShortcutLabel(shortcut);
  // A folded button names itself, and its key, in the tooltip.
  const title = fit === 'full' ? hint : `${label}${keyLabel ? ` (${keyLabel})` : ''} · ${hint}`;
  return (
    <button
      type="button"
      title={title}
      aria-label={keyLabel ? `${label} ${keyLabel}` : label}
      onClick={onClick}
      disabled={disabled}
      data-testid={testid}
      data-primary={primary || undefined}
      className={`debugger-hud-button focus-ring inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-caption font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
        primary ? 'bg-pulse text-pulse-on hover:brightness-110' : 'text-fg-base hover:bg-bg-inset'
      }`}
    >
      <Glyph name={glyph} size={14} />
      <span className="debugger-hud-label">{label}</span>
      {keyLabel ? (
        <kbd
          className={`debugger-hud-key rounded-sm px-1 font-mono text-micro ${
            primary ? 'bg-black/15 text-pulse-on' : 'border border-border-subtle bg-bg-inset text-fg-muted'
          }`}
        >
          {keyLabel}
        </kbd>
      ) : null}
    </button>
  );
}
