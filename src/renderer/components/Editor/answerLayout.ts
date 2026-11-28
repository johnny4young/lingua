import type * as monacoTypes from 'monaco-editor';

type Editor = monacoTypes.editor.ICodeEditor;

/** Rows under one line stack in this order. */
const ROW_ORDER = ['hud', 'code', 'tests', 'card', 'region'] as const;
/** On a line two owners want, the earlier one keeps the space after its text. */
const LINE_END_ORDER = ['actions', 'code', 'tests'] as const;

type AnswerRowOwner = (typeof ROW_ORDER)[number];
type LineEndOwner = (typeof LINE_END_ORDER)[number];
type AnswerOwner = AnswerRowOwner | LineEndOwner;

/** A line-end reservation that runs to the answer column. */
export const WHOLE_LINE_END = Number.POSITIVE_INFINITY;

/**
 * A row reserved under `line`. The layout moves `line` with the row through
 * edits, so its owner writes it only outside content events.
 */
export interface AnswerRow {
  line: number;
  height: number;
}

interface AnswerReservations {
  readonly rows?: readonly AnswerRow[];
  /** Pixels taken after a line's text, by line. */
  readonly lineEnds?: ReadonlyMap<number, number>;
}

interface StackZone {
  id: string;
  height: number;
  delegate: monacoTypes.editor.IViewZone;
  rail: HTMLElement;
}

const NO_ROWS: readonly AnswerRow[] = [];
const NO_LINE_ENDS: ReadonlyMap<number, number> = new Map();
const layouts = new WeakMap<Editor, AnswerLayout>();

function newlineCount(text: string): number {
  return text.split('\n').length - 1;
}

/** Where Monaco's line layout moves a zone anchored after `line` for one edit. */
export function shiftZoneLine(line: number, change: monacoTypes.editor.IModelContentChange): number {
  const { startLineNumber: start, endLineNumber: end } = change.range;
  const deleting = end - start;
  const inserting = newlineCount(change.text);
  const editing = Math.min(deleting, inserting);
  const from = start + editing + 1;
  let next = line;
  if (deleting > editing) {
    if (next > end) next -= end - from + 1;
    else if (next >= from) next = from - 1;
  }
  if (inserting > editing && next >= from) next += inserting - editing;
  return next;
}

/** Line that holds the source of `line` after one edit, or null once it is deleted. */
export function shiftSourceLine(line: number, change: monacoTypes.editor.IModelContentChange): number | null {
  const { startLineNumber: start, endLineNumber: end, startColumn } = change.range;
  if (line < start || (line === start && startColumn > 1)) return line;
  if (line > end) return line + newlineCount(change.text) - (end - start);
  if (line === start && start !== end) return null;
  if (line > start && line < end) return null;
  return start + newlineCount(change.text);
}

/** An owner's row moved to `line` at `height`: the same object while it stays reserved, so edits keep moving it. */
export function placeRow(row: AnswerRow | undefined, line: number, height: number): AnswerRow | undefined {
  if (height <= 0) return undefined;
  if (!row) return { line, height };
  row.line = line;
  row.height = height;
  return row;
}

/** States the run never passed below, whose rail continues dotted. */
const DOTTED_BELOW = /\blingua-rail--(?:not-run|running|raised|paused)\b/;

/** The run-rail classes on `line`, without its mark. */
function railClasses(editor: Editor, line: number): string {
  for (const decoration of editor.getLineDecorations(line) ?? []) {
    const names = decoration.options.linesDecorationsClassName?.split(' ') ?? [];
    if (names.includes('lingua-rail')) return ['cldr', ...names, 'lingua-rail--below'].join(' ');
  }
  return '';
}

/**
 * Everything drawn in one editor's answer column reserves its space here: rows
 * under a line, stacked in one view zone per line, and the space after a
 * line's text. Owners measure and draw their own widgets.
 */
class AnswerLayout {
  private readonly rows = new Map<AnswerOwner, readonly AnswerRow[]>();
  private readonly lineEnds = new Map<AnswerOwner, ReadonlyMap<number, number>>();
  private readonly signatures = new Map<AnswerOwner, string>();
  private readonly listeners = new Set<{ owner: AnswerOwner; listener: () => void }>();
  private zones = new Map<number, StackZone>();
  /** Zones an edit moved onto a line that already has one. */
  private merged: StackZone[] = [];
  private stale = false;
  private frame = 0;
  private railFrame = 0;
  private subscriptions: monacoTypes.IDisposable[] | null = null;

  constructor(private readonly editor: Editor) {}

  /** Replaces everything `owner` reserves; other owners hear a change. */
  publish(owner: AnswerOwner, { rows = NO_ROWS, lineEnds = NO_LINE_ENDS }: AnswerReservations = {}): void {
    this.rows.set(owner, rows);
    this.lineEnds.set(owner, lineEnds);
    const signature = this.signatureOf(owner);
    const changed = signature !== (this.signatures.get(owner) ?? '');
    this.signatures.set(owner, signature);
    if (changed || this.stale) this.reconcile();
    if (!changed) return;
    for (const entry of [...this.listeners]) if (entry.owner !== owner) entry.listener();
  }

  /** Calls `listener` when an owner other than `owner` changes what it reserves. */
  onChange(owner: AnswerOwner, listener: () => void): () => void {
    const entry = { owner, listener };
    this.listeners.add(entry);
    return () => this.listeners.delete(entry);
  }

  /** Height of `owner`'s rows under `line`. */
  rowHeight(owner: AnswerRowOwner, line: number): number {
    let height = 0;
    for (const row of this.rows.get(owner) ?? NO_ROWS) if (row.line === line) height += row.height;
    return height;
  }

  /** Where `owner`'s row starts inside the stack under `line`. */
  offset(owner: AnswerRowOwner, line: number): number {
    let offset = 0;
    for (const ahead of ROW_ORDER) {
      if (ahead === owner) break;
      offset += this.rowHeight(ahead, line);
    }
    return offset;
  }

  /** Moves a widget placed at the bottom of `line` to where `owner`'s row starts in the stack. */
  placeInStack(node: HTMLElement, owner: AnswerRowOwner, line: number): void {
    node.style.marginTop = `${this.offset(owner, line)}px`;
  }

  /** Pixels after `line`'s text that `owner` leaves to the owners ahead of it. */
  lineEndReserve(owner: LineEndOwner, line: number): number {
    let reserved = 0;
    for (const ahead of LINE_END_ORDER) {
      if (ahead === owner) break;
      reserved += this.lineEnds.get(ahead)?.get(line) ?? 0;
    }
    return reserved;
  }

  /** Whether an answer of another owner takes the space after `line`'s text. */
  lineTaken(line: number, except?: LineEndOwner): boolean {
    return LINE_END_ORDER.some(owner => owner !== except && this.lineEnds.get(owner)?.get(line) === WHOLE_LINE_END);
  }

  private signatureOf(owner: AnswerOwner): string {
    const rows = (this.rows.get(owner) ?? NO_ROWS).map(row => `${row.line}:${row.height}`).sort();
    const ends = [...(this.lineEnds.get(owner) ?? NO_LINE_ENDS)].map(([line, width]) => `${line}>${width}`).sort();
    return rows.length + ends.length === 0 ? '' : `${rows.join(',')}|${ends.join(',')}`;
  }

  /** Adds, resizes or removes the zone of each line whose stack changed. */
  private reconcile(): void {
    this.stale = false;
    const wanted = new Map<number, number>();
    for (const owner of ROW_ORDER) {
      for (const row of this.rows.get(owner) ?? NO_ROWS) {
        if (row.height > 0) wanted.set(row.line, (wanted.get(row.line) ?? 0) + row.height);
      }
    }
    const merged = this.merged;
    this.merged = [];
    const changed = [...new Set([...wanted.keys(), ...this.zones.keys()])].filter(line => this.zones.get(line)?.height !== wanted.get(line));
    if (changed.length > 0 || merged.length > 0) {
      this.editor.changeViewZones(accessor => {
        for (const zone of merged) accessor.removeZone(zone.id);
        for (const line of changed) {
          const zone = this.zones.get(line);
          const height = wanted.get(line);
          if (zone && height === undefined) {
            accessor.removeZone(zone.id);
            this.zones.delete(line);
          } else if (zone && height !== undefined) {
            zone.height = height;
            zone.delegate.heightInPx = height;
            accessor.layoutZone(zone.id);
          } else if (height !== undefined) {
            this.zones.set(line, this.addZone(accessor, line, height));
          }
        }
      });
    }
    this.listen();
  }

  private addZone(accessor: monacoTypes.editor.IViewZoneChangeAccessor, line: number, height: number): StackZone {
    const domNode = document.createElement('div');
    domNode.setAttribute('aria-hidden', 'true');
    const marginDomNode = document.createElement('div');
    marginDomNode.setAttribute('aria-hidden', 'true');
    // Over the lines-decorations column, where the rail of the line above runs.
    const rail = document.createElement('div');
    rail.style.position = 'absolute';
    rail.style.top = '0';
    rail.style.bottom = '0';
    marginDomNode.append(rail);
    this.placeRail(rail);
    this.paintRail(rail, line);
    // Ordinal 0: every owner places its widget from the line's bottom, so the stack comes before any other zone there.
    const delegate = { afterLineNumber: line, ordinal: 0, heightInPx: height, domNode, marginDomNode, suppressMouseDown: true };
    return { id: accessor.addZone(delegate), height, delegate, rail };
  }

  private placeRail(rail: HTMLElement): void {
    const { decorationsLeft, decorationsWidth } = this.editor.getLayoutInfo();
    rail.style.left = `${decorationsLeft}px`;
    rail.style.width = `${decorationsWidth}px`;
  }

  private paintRail(rail: HTMLElement, line: number): void {
    let classes = railClasses(this.editor, line);
    // A dotted rule leads only into a line the rail goes on through.
    if (DOTTED_BELOW.test(classes) && railClasses(this.editor, line + 1) === '') classes = '';
    if (rail.className !== classes) rail.className = classes;
    rail.hidden = classes === '';
  }

  /** Decorations change on most keystrokes; the rails repaint once per frame at most. */
  private paintRailsSoon(): void {
    if (this.railFrame !== 0) return;
    this.railFrame = requestAnimationFrame(() => {
      this.railFrame = 0;
      this.paintRails();
    });
  }

  private paintRails(): void {
    for (const [line, zone] of this.zones) this.paintRail(zone.rail, line);
  }

  /** Rows and zones move the way Monaco moves a zone, so both stay on the line they were under. */
  private follow(event: monacoTypes.editor.IModelContentChangedEvent): void {
    // Ranges use pre-edit lines, so apply them bottom-up.
    const bottomUp = [...event.changes].sort((a, b) => b.range.startLineNumber - a.range.startLineNumber);
    const shift = (line: number) => bottomUp.reduce(shiftZoneLine, line);
    for (const rows of this.rows.values()) for (const row of rows) row.line = shift(row.line);
    // Space after a line's text follows that text; a deleted line gives it up.
    const shiftText = (line: number) => bottomUp.reduce<number | null>((at, change) => (at === null ? null : shiftSourceLine(at, change)), line);
    for (const [owner, ends] of this.lineEnds) {
      if (ends.size === 0) continue;
      const moved = new Map<number, number>();
      for (const [line, width] of ends) {
        const next = shiftText(line);
        if (next !== null) moved.set(next, width);
      }
      this.lineEnds.set(owner, moved);
    }
    for (const owner of this.signatures.keys()) this.signatures.set(owner, this.signatureOf(owner));
    const moved = new Map<number, StackZone>();
    for (const [line, zone] of this.zones) {
      const next = shift(line);
      zone.delegate.afterLineNumber = next;
      if (moved.has(next)) this.merged.push(zone);
      else moved.set(next, zone);
    }
    this.zones = moved;
    this.paintRails();
    if (this.merged.length > 0) this.settleSoon();
  }

  /** Zone changes wait for the frame after an editor event. */
  private settleSoon(): void {
    this.stale = true;
    if (this.frame !== 0) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.stale) this.reconcile();
    });
  }

  /** Editor events are heard only while something is reserved. */
  private listen(): void {
    const needed = [...this.signatures.values()].some(signature => signature !== '');
    if (needed === (this.subscriptions !== null)) return;
    if (!needed) {
      for (const subscription of this.subscriptions ?? []) subscription.dispose();
      this.subscriptions = null;
      cancelAnimationFrame(this.frame);
      cancelAnimationFrame(this.railFrame);
      this.frame = 0;
      this.railFrame = 0;
      return;
    }
    const { editor } = this;
    this.subscriptions = [
      editor.onDidChangeModelContent(event => this.follow(event)),
      editor.onDidChangeModel(() => {
        // A model swap rebuilds Monaco's view and drops every view zone.
        this.zones.clear();
        this.merged = [];
        this.settleSoon();
      }),
      editor.onDidChangeModelDecorations(() => this.paintRailsSoon()),
      editor.onDidLayoutChange(() => {
        for (const zone of this.zones.values()) this.placeRail(zone.rail);
      }),
    ];
  }
}

/** The answer layout of `editor`, created on first use. */
export function answerLayout(editor: Editor): AnswerLayout {
  let layout = layouts.get(editor);
  if (!layout) {
    layout = new AnswerLayout(editor);
    layouts.set(editor, layout);
  }
  return layout;
}
