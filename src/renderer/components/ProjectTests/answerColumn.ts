import { useEffect, useRef, useState } from 'react';
import type * as monacoTypes from 'monaco-editor';
import { answerColumnBand, belowAnswerWidth, lineEnd, lineIndent } from '../Editor/answerColumnGeometry';
import { WHOLE_LINE_END, answerLayout, placeRow, type AnswerRow } from '../Editor/answerLayout';
import { createLineWidget, type LineWidget } from '../Editor/useLineWidget';

type Editor = monacoTypes.editor.IStandaloneCodeEditor;

const WIDGET_PREFIX = 'lingua.testAnswer';
const LEADER_MARGIN = 26;
const MIN_LEADER = 26;
const MIN_ANSWER = 140;
const NO_KEYS: ReadonlySet<string> = new Set();

interface Placed extends LineWidget {
  key: string;
  node: HTMLElement;
  applied: string;
  measured: boolean;
  /** On a row of its own under the line instead of beside it. */
  below: boolean;
  /** The row reserved under its line while it sits below. */
  row: AnswerRow | undefined;
}

/** The answer column in content coordinates: its start, its right edge and its width. */
export function answerColumn(editor: Editor): { start: number; right: number; width: number } {
  const band = answerColumnBand(editor.getLayoutInfo());
  const start = editor.getScrollLeft() + band.start;
  return { start, right: start + band.width, width: band.width };
}

/**
 * One content widget after each line's text whose dotted leader runs to the
 * answer column, so answers line up whatever the line length. Each widget
 * follows its line through edits. In a narrow editor, on a line with no room
 * for the answer, or on a line a code answer takes, the answer moves to a row
 * of its own under the line, as code answers do. Returns the nodes to portal
 * each answer into, by key, and the keys whose line runs into the column or
 * whose answer sits under it.
 */
export function useAnswerColumnWidgets(
  editor: Editor | null,
  monaco: typeof monacoTypes | null,
  rows: readonly { key: string; line: number }[]
): { nodes: ReadonlyMap<string, HTMLElement>; crowded: ReadonlySet<string> } {
  const nodesRef = useRef(new Map<string, HTMLElement>());
  const [nodes, setNodes] = useState<ReadonlyMap<string, HTMLElement>>(new Map());
  const [crowded, setCrowded] = useState<ReadonlySet<string>>(NO_KEYS);
  const signature = rows.map(row => `${row.key}@${row.line}`).join('|');

  useEffect(() => {
    if (!editor || !monaco) {
      setNodes(new Map());
      setCrowded(NO_KEYS);
      return;
    }
    const model = editor.getModel();
    const placed: Placed[] = rows
      .filter(row => model && row.line <= model.getLineCount())
      .map(row => {
        let node = nodesRef.current.get(row.key);
        if (!node) {
          node = document.createElement('div');
          node.className = 'test-answer-widget';
          nodesRef.current.set(row.key, node);
        }
        const entry: Omit<Placed, keyof LineWidget> = { key: row.key, node, applied: '', measured: false, below: false, row: undefined };
        const placement = (): 'below' | 'line-end' => (entry.below ? 'below' : 'line-end');
        return Object.assign(entry, createLineWidget(editor, monaco, row.line, node, { id: `${WIDGET_PREFIX}.${row.key}`, placement }));
      });
    for (const key of [...nodesRef.current.keys()]) {
      if (!placed.some(entry => entry.key === key)) nodesRef.current.delete(key);
    }

    // Measure every line first, then write: each measurement can flush Monaco's render.
    const root = editor.getDomNode();
    let columnStart = '';
    // The failing line's tint ends at the column, past its tag (projectTests.css).
    const markColumn = (start: number) => {
      if (`${start}px` === columnStart) return;
      columnStart = `${start}px`;
      root?.style.setProperty('--answer-column-start', columnStart);
    };
    // Set now so a re-run of this effect never leaves a frame without it.
    markColumn(answerColumn(editor).start);
    const reservations = answerLayout(editor);
    const layout = () => {
      const info = editor.getLayoutInfo();
      const narrow = answerColumnBand(info).narrow;
      const column = answerColumn(editor);
      markColumn(column.start);
      const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight);
      const scrollLeft = editor.getScrollLeft();
      const lines = placed.map(entry => entry.currentLine());
      const ends = lines.map(line => lineEnd(editor, line));
      const indents = lines.map(line => lineIndent(editor, line));
      const into = new Set<string>();
      placed.forEach((entry, index) => {
        const end = ends[index];
        const line = lines[index]!;
        if (end === null || end === undefined) return;
        entry.measured = true;
        if (end + LEADER_MARGIN + MIN_LEADER > column.start) into.add(entry.key);
        // What the owners ahead take after the text: the failing-line actions' width, or all of it under a code answer.
        const reserved = reservations.lineEndReserve('tests', line);
        const leader = Math.max(MIN_LEADER, column.start - end - reserved - LEADER_MARGIN);
        const answer = Math.min(column.width, column.right - end - reserved - LEADER_MARGIN - leader);
        entry.below = narrow || answer < MIN_ANSWER;
        if (entry.below) into.add(entry.key);
        const indent = indents[index] ?? 0;
        const offset = reservations.offset('tests', line);
        const belowWidth = belowAnswerWidth(info, Math.max(0, indent - scrollLeft));
        // Monaco keeps a widget's model position until it is laid out again, so a moved line counts as a change.
        const applied = entry.below ? `below:${line}:${indent}:${offset}:${belowWidth}` : `${line}:${leader}:${answer}:${reserved}`;
        if (applied === entry.applied) return;
        entry.applied = applied;
        entry.node.toggleAttribute('data-below', entry.below);
        entry.node.style.setProperty('--test-answer-line', `${lineHeight}px`);
        if (entry.below) {
          // Rows ahead in the stack under the same line, such as a code answer's, come first.
          entry.node.style.marginTop = `${offset}px`;
          entry.node.style.marginLeft = `${indent}px`;
          entry.node.style.width = `${belowWidth}px`;
        } else {
          entry.node.style.marginTop = '';
          entry.node.style.marginLeft = reserved > 0 ? `${reserved}px` : '';
          entry.node.style.setProperty('--test-answer-leader', `${leader}px`);
          entry.node.style.width = `${LEADER_MARGIN + leader + answer}px`;
        }
        editor.layoutContentWidget(entry.widget);
      });
      // Each answer under its line reserves a row as tall as it is.
      const zones = placed.map((entry, index) => ({
        entry,
        line: lines[index]!,
        height: entry.below ? Math.ceil(Math.max(lineHeight, entry.node.getBoundingClientRect().height + 4)) : 0,
      }));
      for (const { entry, line, height } of zones) {
        entry.row = placeRow(entry.row, line, height);
      }
      reservations.publish('tests', {
        rows: placed.flatMap(entry => (entry.row ? [entry.row] : [])),
        lineEnds: new Map(zones.filter(({ entry }) => entry.measured && !entry.below).map(({ line }) => [line, WHOLE_LINE_END])),
      });
      setCrowded(current => (current.size === into.size && [...into].every(key => current.has(key)) ? current : into));
    };
    let frame = 0;
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(() => {
        frame = 0;
        layout();
      });
    };
    schedule();
    const listeners = [
      editor.onDidLayoutChange(schedule),
      editor.onDidChangeModelContent(schedule),
      editor.onDidChangeConfiguration(schedule),
      // Vertical scrolling moves widgets by itself; only a sideways scroll or a line seen for the first time needs layout.
      editor.onDidScrollChange(event => {
        if (event.scrollLeftChanged || placed.some(entry => !entry.measured)) schedule();
      }),
    ];
    const stopListening = reservations.onChange('tests', schedule);
    // A new result under the same key can change an answer's height, and the row under its line follows it.
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    for (const entry of placed) resized?.observe(entry.node);
    setNodes(new Map(placed.map(entry => [entry.key, entry.node])));
    return () => {
      cancelAnimationFrame(frame);
      stopListening();
      resized?.disconnect();
      for (const listener of listeners) listener.dispose();
      for (const entry of placed) entry.dispose();
      reservations.publish('tests');
      root?.style.removeProperty('--answer-column-start');
    };
    // `signature` stands for `rows`, which callers rebuild on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, monaco, signature]);

  return { nodes, crowded };
}
