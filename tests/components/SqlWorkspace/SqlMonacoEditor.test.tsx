import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeAppLanguage } from '../../../src/renderer/i18n';
import {
  SqlMonacoEditor,
  type SqlMonacoEditorProps,
} from '../../../src/renderer/components/SqlWorkspace/SqlMonacoEditor';
import { splitSqlStatements } from '../../../src/shared/sqlStatements';

// ---------------------------------------------------------------------------
// Monaco mock: the host's wiring only — onChange, the keybinding commands,
// cursor reports, the gutter Run glyphs, and provider disposal on unmount.
// ---------------------------------------------------------------------------

interface CompletionItem {
  label: string;
  kind: number;
  insertText: string;
  detail?: string;
  documentation?: { value: string };
  sortText?: string;
  range?: { startLineNumber: number; endLineNumber: number; startColumn: number; endColumn: number };
}

interface HoverResult {
  contents: Array<{ value: string }>;
}

interface Harness {
  commands: Map<number, () => void>;
  actions: Array<{ id: string; label: string; run: () => void }>;
  selectedRangeText: string | null;
  cursorOffset: number;
  scrollLeftResets: number;
  externalEdits: number;
  documentResets: number;
  viewRestores: number;
  modelSwitches: number;
  /** Keyed models by URI, as Monaco's model registry holds them. */
  models: Map<string, { getValue: () => string; disposed: boolean }>;
  render: () => void;
  glyphs: Array<{ range: { startLineNumber: number }; options: { glyphMarginClassName: string } }>;
  onCursor: ((event: unknown) => void) | null;
  onMouseDown: ((event: unknown) => void) | null;
  onKeyDown: ((event: { keyCode: number; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }) => void) | null;
  hasTextFocus: boolean;
  cursorCount: number;
  disposeCount: number;
  hoverDisposeCount: number;
  didDispose: (() => void) | null;
  completionProvider:
    | {
        triggerCharacters?: string[];
        provideCompletionItems: (m: unknown, p: unknown) => { suggestions: CompletionItem[] };
      }
    | null;
  hoverProvider:
    | {
        provideHover: (m: unknown, p: unknown) => HoverResult | null;
      }
    | null;
}

const harness: Harness = {
  commands: new Map(),
  actions: [],
  selectedRangeText: null,
  cursorOffset: 0,
  scrollLeftResets: 0,
  externalEdits: 0,
  documentResets: 0,
  viewRestores: 0,
  modelSwitches: 0,
  models: new Map(),
  render: () => {},
  glyphs: [],
  onCursor: null,
  onMouseDown: null,
  onKeyDown: null,
  hasTextFocus: true,
  cursorCount: 1,
  disposeCount: 0,
  hoverDisposeCount: 0,
  didDispose: null,
  completionProvider: null,
  hoverProvider: null,
};

const KeyMod = { CtrlCmd: 1 << 11, Shift: 1 << 10, Alt: 1 << 9 };
const KeyCode = { Enter: 3, Escape: 9, KeyF: 36, KeyS: 49, Period: 87 };
const GLYPH_MARGIN = 2;
const chord = {
  statement: KeyMod.CtrlCmd | KeyCode.Enter,
  selection: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.Enter,
  all: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Enter,
  cancel: KeyMod.CtrlCmd | KeyCode.Period,
  save: KeyMod.CtrlCmd | KeyCode.KeyS,
  saveAs: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyS,
  format: KeyMod.Shift | KeyMod.Alt | KeyCode.KeyF,
};

vi.mock('@monaco-editor/react', () => {
  type Uri = { scheme: string; toString: () => string };
  class Model {
    disposed = false;
    constructor(
      public text: string,
      public uri: Uri
    ) {}
    getValueInRange = () => harness.selectedRangeText ?? '';
    getValue = () => this.text;
    getFullModelRange = () => ({});
    setValue = (next: string) => {
      harness.documentResets += 1;
      harness.glyphs = []; // Monaco clears decorations when setValue resets a document.
      this.text = next;
      harness.render();
    };
    getOffsetAt = (position: { offset?: number }) => position.offset ?? harness.cursorOffset;
    dispose = () => {
      this.disposed = true;
      harness.models.delete(this.uri.toString());
    };
  }
  let unkeyed = 0;
  const MonacoEditor = ({
    defaultValue,
    onChange,
    onMount,
    options,
  }: {
    defaultValue?: string;
    onChange?: (value: string | undefined) => void;
    onMount?: (editor: unknown, monaco: unknown) => void;
    options?: { ariaLabel?: string; glyphMargin?: boolean };
  }) => {
    // An uncontrolled model, like Monaco's: only typing, executeEdits and setModel change it.
    const [, setTick] = useState(0);
    harness.render = () => setTick((tick) => tick + 1);
    const modelRef = useRef<Model | null>(null);
    if (modelRef.current === null) {
      const id = ++unkeyed;
      modelRef.current = new Model(defaultValue ?? '', { scheme: 'inmemory', toString: () => `inmemory://model/${id}` });
    }
    const disposable = { dispose: () => {} };
    const mounted = useRef<{ editor: unknown; monaco: unknown } | null>(null);
    if (mounted.current === null) {
      const editor = {
        executeEdits: (_source: string, edits: Array<{ text: string }>) => {
          harness.externalEdits += 1;
          modelRef.current!.text = edits[0]?.text ?? '';
          harness.render();
          return true;
        },
        pushUndoStop: () => true,
        getSelection: () =>
          harness.selectedRangeText !== null ? { __selection: true, isEmpty: () => false } : null,
        getSelections: () => Array.from({ length: harness.cursorCount }, () => ({ isEmpty: () => true })),
        hasTextFocus: () => harness.hasTextFocus,
        getPosition: () => ({ lineNumber: 1, column: 1 }),
        getModel: () => modelRef.current,
        setModel: (model: Model) => {
          harness.modelSwitches += 1;
          harness.glyphs = []; // A new model starts without this editor's decorations.
          modelRef.current = model;
          harness.render();
        },
        addCommand: (key: number, callback: () => void) => {
          harness.commands.set(key, callback);
        },
        addAction: (action: { id: string; label: string; keybindings?: number[]; run: () => void }) => {
          harness.actions.push(action);
          for (const key of action.keybindings ?? []) {
            harness.commands.set(key, action.run);
          }
          return {
            dispose: () => {
              const idx = harness.actions.indexOf(action);
              if (idx >= 0) harness.actions.splice(idx, 1);
            },
          };
        },
        setScrollLeft: () => {
          harness.scrollLeftResets += 1;
        },
        saveViewState: () => ({ __view: modelRef.current!.uri.toString() }),
        restoreViewState: () => {
          harness.viewRestores += 1;
        },
        // The first collection holds the Run glyphs; later ones (the Instant SQL range) are not recorded.
        createDecorationsCollection: (() => {
          let created = 0;
          return () => {
            const glyphs = created++ === 0;
            return {
              set: (items: Harness['glyphs']) => {
                if (glyphs) harness.glyphs = items;
              },
            };
          };
        })(),
        onKeyDown: (listener: NonNullable<Harness['onKeyDown']>) => {
          harness.onKeyDown = listener;
          return disposable;
        },
        onDidChangeCursorSelection: (listener: (event: unknown) => void) => {
          harness.onCursor = listener;
          return disposable;
        },
        onMouseDown: (listener: (event: unknown) => void) => {
          harness.onMouseDown = listener;
          return disposable;
        },
        onDidDispose: (cb: () => void) => {
          harness.didDispose = cb;
        },
        getLayoutInfo: () => ({ width: 800 }),
        onDidLayoutChange: () => disposable,
      };
      const monaco = {
        KeyMod,
        KeyCode,
        Uri: { from: ({ scheme, path }: { scheme: string; path: string }) => ({ scheme, toString: () => `${scheme}:${path}` }) },
        Range: class {
          constructor(public startLineNumber: number) {}
        },
        editor: {
          defineTheme: vi.fn(),
          MouseTargetType: { GUTTER_GLYPH_MARGIN: GLYPH_MARGIN },
          getModel: (uri: Uri) => harness.models.get(uri.toString()) ?? null,
          getModels: () => [...harness.models.values()],
          createModel: (text: string, _language: string, uri: Uri) => {
            const model = new Model(text, uri);
            harness.models.set(uri.toString(), model);
            return model;
          },
        },
        languages: {
          CompletionItemKind: { Function: 1, Struct: 5, Field: 4, Keyword: 17 },
          registerCompletionItemProvider: (_lang: string, provider: Harness['completionProvider']) => {
            harness.completionProvider = provider;
            return {
              dispose: () => {
                harness.disposeCount += 1;
              },
            };
          },
          registerHoverProvider: (_lang: string, provider: Harness['hoverProvider']) => {
            harness.hoverProvider = provider;
            return {
              dispose: () => {
                harness.hoverDisposeCount += 1;
              },
            };
          },
        },
      };
      mounted.current = { editor, monaco };
      onMount?.(editor, monaco);
    }
    const model = modelRef.current;
    return (
      <textarea
        data-testid="sql-monaco-textarea"
        data-glyph-margin={String(options?.glyphMargin)}
        aria-label={options?.ariaLabel}
        value={model.text}
        onChange={(event) => {
          model.text = event.target.value;
          harness.render();
          onChange?.(event.target.value);
        }}
      />
    );
  };
  // `monaco.ts` (pulled in via configureMonaco) calls `loader.config(...)`.
  return { default: MonacoEditor, loader: { config: () => {} } };
});

function resetHarness() {
  harness.commands = new Map();
  harness.actions = [];
  harness.selectedRangeText = null;
  harness.cursorCount = 1;
  harness.cursorOffset = 0;
  harness.scrollLeftResets = 0;
  harness.externalEdits = 0;
  harness.documentResets = 0;
  harness.viewRestores = 0;
  harness.modelSwitches = 0;
  harness.models = new Map();
  harness.glyphs = [];
  harness.onCursor = null;
  harness.onMouseDown = null;
  harness.disposeCount = 0;
  harness.hoverDisposeCount = 0;
  harness.didDispose = null;
  harness.completionProvider = null;
  harness.hoverProvider = null;
}

/** Invoke the captured completion provider with a stub model/position. */
function runCompletions() {
  const model = {
    getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 }),
  };
  const position = { lineNumber: 1, column: 1 };
  return harness.completionProvider?.provideCompletionItems(model, position).suggestions ?? [];
}

function renderHost(props: Partial<SqlMonacoEditorProps> = {}) {
  const value = props.value ?? 'SELECT 1;';
  const handlers = {
    onChange: vi.fn(),
    onRunCommand: vi.fn(),
    onCancelShortcut: vi.fn(),
    onSaveShortcut: vi.fn(),
    onCursorChange: vi.fn(),
    onFormatShortcut: vi.fn(),
  };
  const view = render(
    <SqlMonacoEditor
      value={value}
      statements={splitSqlStatements(value)}
      runGlyphLabel="Run statement"
      tables={[]}
      ariaLabel="SQL query editor"
      {...handlers}
      {...props}
    />
  );
  return { ...view, ...handlers };
}

describe('SqlMonacoEditor', () => {
  beforeEach(resetHarness);
  afterEach(() => vi.clearAllMocks());

  it('passes edits through onChange', () => {
    const { onChange } = renderHost();
    fireEvent.change(screen.getByTestId('sql-monaco-textarea'), {
      target: { value: 'SELECT 2;' },
    });
    expect(onChange).toHaveBeenCalledWith('SELECT 2;');
  });

  it('maps each run chord to its mode with the cursor and selection', () => {
    const { onRunCommand } = renderHost({ value: 'SELECT 1;\nSELECT 2;' });
    harness.cursorOffset = 12;
    act(() => harness.commands.get(chord.statement)?.());
    expect(onRunCommand).toHaveBeenLastCalledWith('statement', {
      offset: 12,
      selectedText: null,
      value: 'SELECT 1;\nSELECT 2;',
    });
    harness.selectedRangeText = 'SELECT 2;';
    act(() => harness.commands.get(chord.selection)?.());
    expect(onRunCommand).toHaveBeenLastCalledWith('selection', expect.objectContaining({ selectedText: 'SELECT 2;' }));
    act(() => harness.commands.get(chord.all)?.());
    expect(onRunCommand).toHaveBeenLastCalledWith('all', expect.objectContaining({ offset: 12 }));
  });

  it('wires Cancel, Save, Save as and Format', () => {
    const { onCancelShortcut, onSaveShortcut, onFormatShortcut } = renderHost();
    act(() => harness.commands.get(chord.cancel)?.());
    act(() => harness.commands.get(chord.save)?.());
    act(() => harness.commands.get(chord.saveAs)?.());
    act(() => harness.commands.get(chord.format)?.());
    expect(onCancelShortcut).toHaveBeenCalledOnce();
    expect(onSaveShortcut.mock.calls).toEqual([[false], [true]]);
    expect(onFormatShortcut).toHaveBeenCalledOnce();
  });

  it('reports the cursor and the selection range', () => {
    const { onCursorChange } = renderHost();
    act(() =>
      harness.onCursor?.({
        selection: {
          getPosition: () => ({ offset: 7 }),
          getStartPosition: () => ({ offset: 3 }),
          getEndPosition: () => ({ offset: 7 }),
        },
      })
    );
    expect(onCursorChange).toHaveBeenCalledWith({ offset: 7, selectionStart: 3, selectionEnd: 7 });
  });

  it('puts a Run glyph on each statement and runs the one clicked in the gutter', () => {
    const value = 'SELECT 1;\n\nSELECT 2;';
    const { onRunCommand } = renderHost({ value });
    expect(screen.getByTestId('sql-monaco-textarea').dataset.glyphMargin).toBe('true');
    expect(harness.glyphs.map((glyph) => glyph.range.startLineNumber)).toEqual([1, 3]);
    expect(harness.glyphs[0]?.options.glyphMarginClassName).toBe('lingua-sql-run-glyph');
    act(() => harness.onMouseDown?.({ target: { type: GLYPH_MARGIN, position: { lineNumber: 3 } } }));
    expect(onRunCommand).toHaveBeenCalledWith('statement', { offset: value.indexOf('SELECT 2'), selectedText: null });
    act(() => harness.onMouseDown?.({ target: { type: 1, position: { lineNumber: 3 } } }));
    expect(onRunCommand).toHaveBeenCalledOnce();
  });

  it('scrolls back to the left edge only when the text is replaced from outside', () => {
    const { rerender, onChange } = renderHost({ value: 'SELECT 1;' });
    fireEvent.change(screen.getByTestId('sql-monaco-textarea'), { target: { value: 'SELECT 12;' } });
    expect(onChange).toHaveBeenCalledWith('SELECT 12;');
    rerender(
      <SqlMonacoEditor
        value="SELECT 12;"
        statements={splitSqlStatements('SELECT 12;')}
        runGlyphLabel="Run statement"
        tables={[]}
        ariaLabel="SQL query editor"
        onChange={onChange}
        onRunCommand={vi.fn()}
        onCancelShortcut={vi.fn()}
        onSaveShortcut={vi.fn()}
        onCursorChange={vi.fn()}
        onFormatShortcut={vi.fn()}
      />
    );
    expect(harness.scrollLeftResets).toBe(0);
    rerender(
      <SqlMonacoEditor
        value={'SELECT\n  12;'}
        statements={splitSqlStatements('SELECT\n  12;')}
        runGlyphLabel="Run statement"
        tables={[]}
        ariaLabel="SQL query editor"
        onChange={onChange}
        onRunCommand={vi.fn()}
        onCancelShortcut={vi.fn()}
        onSaveShortcut={vi.fn()}
        onCursorChange={vi.fn()}
        onFormatShortcut={vi.fn()}
      />
    );
    expect(harness.scrollLeftResets).toBe(1);
  });

  it('ignores a render that lags its own typing and applies an external replacement', () => {
    const { rerender, onChange } = renderHost({ value: 'SELECT 1;' });
    const textarea = screen.getByTestId('sql-monaco-textarea') as HTMLTextAreaElement;
    const host = (value: string, documentKey?: string, statements = splitSqlStatements(value)) => (
      <SqlMonacoEditor
        value={value}
        {...(documentKey ? { documentKey } : {})}
        statements={statements}
        runGlyphLabel="Run statement"
        tables={[]}
        ariaLabel="SQL query editor"
        onChange={onChange}
        onRunCommand={vi.fn()}
        onCancelShortcut={vi.fn()}
        onSaveShortcut={vi.fn()}
        onCursorChange={vi.fn()}
        onFormatShortcut={vi.fn()}
      />
    );
    fireEvent.change(textarea, { target: { value: 'SELECT 12;' } });
    fireEvent.change(textarea, { target: { value: 'SELECT 123;' } });
    rerender(host('SELECT 12;'));
    expect(textarea.value).toBe('SELECT 123;');
    rerender(host('SELECT 123;'));
    expect(harness.externalEdits).toBe(0);
    rerender(host('SELECT 9;'));
    expect(textarea.value).toBe('SELECT 9;');
    expect(harness.externalEdits).toBe(1);
    expect(onChange).not.toHaveBeenCalledWith('SELECT 9;');

    // A new document gets its own model, even when its text matches an earlier keystroke.
    fireEvent.change(textarea, { target: { value: '' } });
    fireEvent.change(textarea, { target: { value: 'x' } });
    rerender(host('', 'q2'));
    expect(textarea.value).toBe('');
    expect(harness.modelSwitches).toBe(1);
    expect(harness.documentResets).toBe(0);
    expect(harness.externalEdits).toBe(1);

    // A copy of the current text (Save As) gets a new model and keeps the cursor and scroll.
    fireEvent.change(textarea, { target: { value: 'SELECT 8;' } });
    const sameStatements = splitSqlStatements('SELECT 8;');
    rerender(host('SELECT 8;', 'q2', sameStatements));
    const emitted = onChange.mock.calls.length;
    const scrollResets = harness.scrollLeftResets;
    rerender(host('SELECT 8;', 'q3', sameStatements));
    expect(textarea.value).toBe('SELECT 8;');
    expect(harness.modelSwitches).toBe(2);
    expect(harness.viewRestores).toBe(1);
    expect(harness.scrollLeftResets).toBe(scrollResets);
    expect(harness.externalEdits).toBe(1);
    expect(onChange).toHaveBeenCalledTimes(emitted);
    expect(harness.glyphs.map(glyph => glyph.range.startLineNumber)).toEqual([1]);
    rerender(host('SELECT 8;', 'q3', sameStatements));
    expect(harness.modelSwitches).toBe(2);

    // Going back to a document shows its own model again, with the view it was left at.
    fireEvent.change(textarea, { target: { value: 'SELECT 3;' } });
    rerender(host('SELECT 3;', 'q3'));
    rerender(host('SELECT 8;', 'q2', sameStatements));
    expect(textarea.value).toBe('SELECT 8;');
    expect(harness.modelSwitches).toBe(3);
    expect(harness.viewRestores).toBe(2);
    expect(harness.externalEdits).toBe(1);
    expect([...harness.models.keys()]).toEqual(['lingua-sql:/q2.sql', 'lingua-sql:/q3.sql']);
    expect(harness.models.get('lingua-sql:/q3.sql')?.getValue()).toBe('SELECT 3;');
  });

  it('disposes the models of documents that no longer exist', () => {
    const { rerender, onChange } = renderHost({ value: 'SELECT 1;', documentKey: 'q1', documentKeys: ['q1', 'q2'] });
    const host = (value: string, documentKey: string, documentKeys: string[]) => (
      <SqlMonacoEditor
        value={value}
        documentKey={documentKey}
        documentKeys={documentKeys}
        statements={splitSqlStatements(value)}
        runGlyphLabel="Run statement"
        tables={[]}
        ariaLabel="SQL query editor"
        onChange={onChange}
        onRunCommand={vi.fn()}
        onCancelShortcut={vi.fn()}
        onSaveShortcut={vi.fn()}
        onCursorChange={vi.fn()}
        onFormatShortcut={vi.fn()}
      />
    );
    rerender(host('SELECT 2;', 'q2', ['q1', 'q2']));
    expect([...harness.models.keys()]).toEqual(['lingua-sql:/q1.sql', 'lingua-sql:/q2.sql']);
    rerender(host('SELECT 2;', 'q2', ['q2']));
    expect([...harness.models.keys()]).toEqual(['lingua-sql:/q2.sql']);
    // The model on screen stays even before its key reaches the list.
    rerender(host('SELECT 5;', 'q5', ['q2']));
    expect([...harness.models.keys()]).toEqual(['lingua-sql:/q2.sql', 'lingua-sql:/q5.sql']);
  });

  it('offers table, column, and keyword completions', () => {
    renderHost({ value: '', tables: [
          {
            name: 'users',
            columns: [
              { name: 'id', type: 'INTEGER' },
              { name: 'user name', type: 'VARCHAR' },
            ],
          },
          { name: 'orders', columns: [{ name: 'id', type: 'BIGINT' }] },
        ] });
    const suggestions = runCompletions();
    const byLabel = (label: string) =>
      suggestions.find((s) => s.label === label);

    // Table name → quoted identifier, Struct kind.
    expect(byLabel('users')).toMatchObject({ kind: 5, insertText: '"users"' });

    // Simple column → bare insert, Field kind; the detail carries the type.
    const idCol = byLabel('id');
    expect(idCol).toMatchObject({ kind: 4, insertText: 'id' });
    // `id` lives in both tables → deduped to one entry naming both owners.
    expect(idCol?.detail).toContain('users');
    expect(idCol?.detail).toContain('orders');

    // Column with a space → quoted identifier.
    expect(byLabel('user name')?.insertText).toBe('"user name"');

    // Keywords still present.
    expect(byLabel('SELECT')).toMatchObject({ kind: 17 });
  });

  it('quotes schema and table independently in non-main table completions', () => {
    renderHost({ value: '', tables: [
          {
            name: 'lingua_ledger.runs',
            sqlName: 'runs',
            schemaName: 'lingua_ledger',
          },
        ] });

    expect(runCompletions().find((suggestion) => suggestion.label === 'lingua_ledger.runs')).toMatchObject({
      insertText: '"lingua_ledger"."runs"',
    });
  });

  it('quotes and adds keywords in the engine of the connection, with its functions', () => {
    renderHost({
      value: '',
      engine: 'mysql',
      functions: ['order_count'],
      tables: [{ name: 'orders', sqlName: 'orders', schemaName: 'billing', columns: [{ name: 'created at', type: 'datetime' }] }],
    });
    const suggestions = runCompletions();
    const byLabel = (label: string) => suggestions.find((suggestion) => suggestion.label === label);
    expect(byLabel('orders')?.insertText).toBe('`billing`.`orders`');
    expect(byLabel('created at')?.insertText).toBe('`created at`');
    expect(byLabel('order_count')).toMatchObject({ kind: 1, insertText: 'order_count' });
    expect(byLabel('ON DUPLICATE KEY UPDATE')).toMatchObject({ kind: 17 });
    expect(byLabel('SUMMARIZE')).toBeUndefined();
  });

  it('disposes the completion provider when the editor disposes', () => {
    const { unmount } = renderHost();
    expect(harness.disposeCount).toBe(0);
    // Monaco fires onDidDispose when the editor tears down; React unmount of
    // <MonacoEditor> is what triggers it in the real library. Invoke the
    // captured callback to assert the host's cleanup runs.
    unmount();
    act(() => harness.didDispose?.());
    expect(harness.disposeCount).toBe(1);
    expect(harness.hoverDisposeCount).toBe(1);
  });

  it('scopes dot-qualified completions to the matching table alias and renders function hover metadata', () => {
    const sql = 'SELECT e. FROM events e JOIN orgs o ON o.org_id = e.org_id';
    const { onFormatShortcut } = renderHost({
      value: sql,
      formatLabel: 'Format',
      functions: [
        {
          name: 'approx_quantile',
          kind: 'aggregate',
          params: 'x, pos',
          returnType: 'DECIMAL',
          description: 'Computes the approximate quantile using T-Digest.',
          overloads: 24,
        },
      ],
      tables: [
        {
          name: 'events',
          rowCount: 250_000,
          columns: [
            { name: 'event_id', type: 'BIGINT' },
            { name: 'org_id', type: 'BIGINT' },
            { name: 'gross_amount', type: 'DECIMAL(22,2)' },
          ],
        },
        {
          name: 'orgs',
          columns: [
            { name: 'org_id', type: 'BIGINT' },
            { name: 'mrr_usd', type: 'DOUBLE' },
          ],
        },
      ],
    });

    expect(harness.completionProvider?.triggerCharacters).toEqual(['.', "'"]);
    expect(harness.actions.map((a) => a.id)).toContain('lingua.sql.format');
    act(() => harness.actions.find((a) => a.id === 'lingua.sql.format')?.run());
    expect(onFormatShortcut).toHaveBeenCalledOnce();

    const dotOffset = sql.indexOf('e.') + 2;
    const dotModel = {
      getValue: () => sql,
      getLineContent: () => sql,
      getOffsetAt: () => dotOffset,
      getWordUntilPosition: () => ({ startColumn: dotOffset + 1, endColumn: dotOffset + 1 }),
    };
    const scoped =
      harness.completionProvider?.provideCompletionItems(dotModel, {
        lineNumber: 1,
        column: dotOffset + 1,
      }).suggestions ?? [];
    expect(scoped.map((item) => item.label)).toEqual(['event_id', 'org_id', 'gross_amount']);
    expect(scoped[0]?.detail).toBe('BIGINT · events');

    // Hover on DuckDB function
    const fnSql = 'SELECT approx_quantile(gross_amount, 0.95) FROM events';
    const fnModel = {
      getValue: () => fnSql,
      getLineContent: () => fnSql,
      getOffsetAt: () => 10,
      getWordAtPosition: () => ({ word: 'approx_quantile', startColumn: 8, endColumn: 23 }),
    };
    const hover = harness.hoverProvider?.provideHover(fnModel, { lineNumber: 1, column: 10 });
    expect(hover?.contents[0]?.value).toContain('approx_quantile(x, pos)');
    expect(hover?.contents[0]?.value).toContain('T-Digest');

    // Foreign Monaco model with `.uri` is ignored so workspace schema never leaks to other SQL editors
    const foreignModel = {
      uri: { scheme: 'inmemory', toString: () => 'inmemory://other' },
      getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 }),
      getWordAtPosition: () => ({ word: 'approx_quantile', startColumn: 1, endColumn: 16 }),
    };
    expect(
      harness.completionProvider?.provideCompletionItems(foreignModel, { lineNumber: 1, column: 1 })
        .suggestions
    ).toEqual([]);
    expect(harness.hoverProvider?.provideHover(foreignModel, { lineNumber: 1, column: 1 })).toBeNull();

    // Multi-word keyword (`GROUP BY ALL`) replaces preceding `GROUP BY ` prefix cleanly
    const groupSql = 'SELECT country FROM events GROUP BY A';
    const groupModel = {
      getValue: () => groupSql,
      getLineContent: () => groupSql,
      getOffsetAt: () => groupSql.length,
      getWordUntilPosition: () => ({ startColumn: groupSql.length, endColumn: groupSql.length + 1 }),
    };
    const groupSuggestions =
      harness.completionProvider?.provideCompletionItems(groupModel, {
        lineNumber: 1,
        column: groupSql.length + 1,
      }).suggestions ?? [];
    const groupByAll = groupSuggestions.find((item) => item.label === 'GROUP BY ALL');
    expect(groupByAll?.range?.startColumn).toBe(groupSql.indexOf('GROUP BY ') + 1);
  });

  it('refreshes the Format action label when locale changes', () => {
    const { rerender } = renderHost({ formatLabel: 'Format' });
    expect(harness.actions.find((a) => a.id === 'lingua.sql.format')?.label).toBe('Format');
    rerender(
      <SqlMonacoEditor
        value="SELECT 1;"
        statements={splitSqlStatements('SELECT 1;')}
        runGlyphLabel="Ejecutar sentencia"
        formatLabel="Formatear"
        tables={[]}
        ariaLabel="Editor de consulta SQL"
        onChange={vi.fn()}
        onRunCommand={vi.fn()}
        onCancelShortcut={vi.fn()}
        onSaveShortcut={vi.fn()}
        onCursorChange={vi.fn()}
        onFormatShortcut={vi.fn()}
      />
    );
    expect(harness.actions.filter((a) => a.id === 'lingua.sql.format')).toHaveLength(1);
    expect(harness.actions.find((a) => a.id === 'lingua.sql.format')?.label).toBe('Formatear');
  });

  it('escapes focus to the host container on bare Escape unless text is selected or several cursors are active', () => {
    renderHost();
    const host = screen.getByTestId('sql-query-editor-monaco');
    harness.hasTextFocus = true;
    harness.selectedRangeText = 'SELECT 1';
    act(() => harness.onKeyDown?.({ keyCode: KeyCode.Escape }));
    expect(document.activeElement).not.toBe(host);

    harness.selectedRangeText = null;
    harness.cursorCount = 2;
    act(() => harness.onKeyDown?.({ keyCode: KeyCode.Escape }));
    expect(document.activeElement).not.toBe(host);

    harness.cursorCount = 1;
    act(() => harness.onKeyDown?.({ keyCode: KeyCode.Escape }));
    expect(document.activeElement).toBe(host);
  });

  it('quotes reserved SQL keywords and mixed-case column or schema-table completions per dialect', () => {
    renderHost({
      value: 'SELECT analytics.',
      engine: 'postgres',
      tables: [
        {
          name: 'analytics.OrderSummary',
          sqlName: 'OrderSummary',
          schemaName: 'analytics',
          columns: [
            { name: 'id', type: 'BIGINT' },
            { name: 'order', type: 'VARCHAR' },
            { name: 'select', type: 'BOOLEAN' },
            { name: 'UserId', type: 'UUID' },
          ],
        },
        {
          name: 'analytics.user',
          sqlName: 'user',
          schemaName: 'analytics',
          columns: [{ name: 'event_id', type: 'BIGINT' }],
        },
      ],
    });

    const topSuggestions = runCompletions();
    const byLabel = (label: string) => topSuggestions.find((s) => s.label === label);
    expect(byLabel('id')?.insertText).toBe('id');
    expect(byLabel('event_id')?.insertText).toBe('event_id');
    expect(byLabel('order')?.insertText).toBe('"order"');
    expect(byLabel('select')?.insertText).toBe('"select"');
    expect(byLabel('UserId')?.insertText).toBe('"UserId"');

    const schemaSql = 'SELECT * FROM analytics.';
    const schemaModel = {
      getValue: () => schemaSql,
      getLineContent: () => schemaSql,
      getOffsetAt: () => schemaSql.length,
      getWordUntilPosition: () => ({
        startColumn: schemaSql.length + 1,
        endColumn: schemaSql.length + 1,
      }),
    };
    const schemaSuggestions =
      harness.completionProvider?.provideCompletionItems(schemaModel, {
        lineNumber: 1,
        column: schemaSql.length + 1,
      }).suggestions ?? [];
    expect(schemaSuggestions.find((s) => s.label === 'OrderSummary')?.insertText).toBe(
      '"OrderSummary"'
    );
    expect(schemaSuggestions.find((s) => s.label === 'user')?.insertText).toBe('"user"');

    // Unquoted CTE names and AS aliases stay unquoted on Postgres so case folding matches
    const cteSql = 'WITH Totals AS (SELECT id AS Net FROM analytics."OrderSummary") SELECT  FROM Totals';
    const cteCursor = cteSql.indexOf('SELECT  FROM') + 7;
    const cteModel = {
      getValue: () => cteSql,
      getLineContent: () => cteSql,
      getOffsetAt: () => cteCursor,
      getWordUntilPosition: () => ({ startColumn: cteCursor + 1, endColumn: cteCursor + 1 }),
    };
    const cteSuggestions =
      harness.completionProvider?.provideCompletionItems(cteModel, {
        lineNumber: 1,
        column: cteCursor + 1,
      }).suggestions ?? [];
    expect(cteSuggestions.find((s) => s.label === 'Totals')?.insertText).toBe('Totals');
    expect(cteSuggestions.find((s) => s.label === 'Net')?.insertText).toBe('Net');

    // Hover works on quoted column references (`e."UserId"`) and quoted schema.table (`"analytics"."OrderSummary"`)
    const quotedColSql = 'SELECT o."UserId" FROM "analytics"."OrderSummary" o';
    const colStart = quotedColSql.indexOf('UserId') + 1;
    const colHover = harness.hoverProvider?.provideHover(
      {
        getValue: () => quotedColSql,
        getLineContent: () => quotedColSql,
        getOffsetAt: () => colStart + 1,
        getWordAtPosition: () => ({ word: 'UserId', startColumn: colStart, endColumn: colStart + 6 }),
      },
      { lineNumber: 1, column: colStart + 1 }
    );
    expect(colHover?.contents[0]?.value).toContain('OrderSummary.UserId');

    const tblStart = quotedColSql.indexOf('OrderSummary') + 1;
    const tblHover = harness.hoverProvider?.provideHover(
      {
        getValue: () => quotedColSql,
        getLineContent: () => quotedColSql,
        getOffsetAt: () => tblStart + 1,
        getWordAtPosition: () => ({
          word: 'OrderSummary',
          startColumn: tblStart,
          endColumn: tblStart + 12,
        }),
      },
      { lineNumber: 1, column: tblStart + 1 }
    );
    expect(tblHover?.contents[0]?.value).toContain('`analytics.OrderSummary`');
  });

  it('supports schema-qualified table hover and localizes completion and hover metadata in Spanish', async () => {
    const sql = 'SELECT * FROM lingua_ledger.runs';
    renderHost({
      value: sql,
      functions: [
        {
          name: 'approx_quantile',
          kind: 'aggregate',
          params: 'x, pos',
          returnType: 'DECIMAL',
          overloads: 4,
        },
      ],
      tables: [
        {
          name: 'lingua_ledger.runs',
          sqlName: 'runs',
          schemaName: 'lingua_ledger',
          rowCount: 1_250,
          columns: Array.from({ length: 10 }, (_, idx) => ({
            name: `col_${idx + 1}`,
            type: 'VARCHAR',
          })),
        },
      ],
    });

    const tableWordStart = sql.indexOf('runs') + 1;
    const hoverModel = {
      getValue: () => sql,
      getLineContent: () => sql,
      getOffsetAt: () => sql.indexOf('runs') + 2,
      getWordAtPosition: () => ({
        word: 'runs',
        startColumn: tableWordStart,
        endColumn: tableWordStart + 4,
      }),
    };

    const enHover = harness.hoverProvider?.provideHover(hoverModel, {
      lineNumber: 1,
      column: tableWordStart + 1,
    });
    expect(enHover?.contents[0]?.value).toContain('`lingua_ledger.runs`');
    expect(enHover?.contents[0]?.value).toContain('table · 1,250 rows');
    expect(enHover?.contents[0]?.value).toContain('+2 more');

    try {
      await act(async () => {
        await changeAppLanguage('es', async () => ['es']);
      });

      const esHover = harness.hoverProvider?.provideHover(hoverModel, {
        lineNumber: 1,
        column: tableWordStart + 1,
      });
      expect(esHover?.contents[0]?.value).toContain('tabla ·');
      expect(esHover?.contents[0]?.value).toContain('filas');
      expect(esHover?.contents[0]?.value).toContain('+2 más');

      const esSuggestions = runCompletions();
      expect(esSuggestions.find((s) => s.label === 'lingua_ledger.runs')?.detail).toBe('tabla');
      expect(esSuggestions.find((s) => s.label === 'remote')?.detail).toContain(
        'tabla entre orígenes'
      );

      const fnSql = 'SELECT approx_quantile(1, 0.5)';
      const fnHover = harness.hoverProvider?.provideHover(
        {
          getValue: () => fnSql,
          getLineContent: () => fnSql,
          getOffsetAt: () => 10,
          getWordAtPosition: () => ({ word: 'approx_quantile', startColumn: 8, endColumn: 23 }),
        },
        { lineNumber: 1, column: 10 }
      );
      expect(fnHover?.contents[0]?.value).toContain('agregación · 4 sobrecargas');
    } finally {
      await act(async () => {
        await changeAppLanguage('en', async () => ['en']);
      });
    }
  });
});
