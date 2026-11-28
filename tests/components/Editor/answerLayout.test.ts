import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as monacoTypes from 'monaco-editor';
import { WHOLE_LINE_END, answerLayout, shiftZoneLine, type AnswerRow } from '@/components/Editor/answerLayout';

type Change = { range: { startLineNumber: number; endLineNumber: number }; text: string };
type Zone = { afterLineNumber: number; heightInPx: number; marginDomNode: HTMLElement };

function fakeEditor() {
  const zones = new Map<string, Zone>();
  const calls = { added: 0, removed: 0, resized: 0 };
  const rails = new Map<number, string>();
  const handlers = new Map<string, Set<(event: never) => void>>();
  let decorationsLeft = 34;
  const on = (name: string) => (handler: (event: never) => void) => {
    const set = handlers.get(name) ?? new Set();
    handlers.set(name, set.add(handler));
    return { dispose: () => set.delete(handler) };
  };
  const emit = (name: string, event?: unknown) => [...(handlers.get(name) ?? [])].forEach(handler => handler(event as never));
  const editor = {
    changeViewZones: (change: (accessor: { addZone: (zone: Zone) => string; removeZone: (id: string) => void; layoutZone: (id: string) => void }) => void) =>
      change({
        addZone: zone => {
          calls.added += 1;
          zones.set(String(calls.added), zone);
          return String(calls.added);
        },
        removeZone: id => {
          calls.removed += 1;
          zones.delete(id);
        },
        layoutZone: () => {
          calls.resized += 1;
        },
      }),
    getLayoutInfo: () => ({ decorationsLeft, decorationsWidth: 26 }),
    getLineDecorations: (line: number) => (rails.has(line) ? [{ options: {} }, { options: { linesDecorationsClassName: rails.get(line) } }] : [{ options: {} }]),
    onDidChangeModelContent: on('content'),
    onDidChangeModel: on('model'),
    onDidChangeModelDecorations: on('decorations'),
    onDidLayoutChange: on('layout'),
  };
  return {
    editor: editor as unknown as monacoTypes.editor.ICodeEditor,
    zones,
    calls,
    stack: () => [...zones.values()].map(zone => [zone.afterLineNumber, zone.heightInPx]),
    railOf: (line: number) => [...zones.values()].find(zone => zone.afterLineNumber === line)!.marginDomNode.firstElementChild as HTMLElement,
    listening: () => [...handlers.values()].reduce((count, set) => count + set.size, 0),
    edit: (...changes: Change[]) => {
      // Monaco moves its own zones before the content event.
      for (const zone of zones.values()) zone.afterLineNumber = changes.reduce((line, change) => shiftZoneLine(line, change as never), zone.afterLineNumber);
      emit('content', { changes });
    },
    setRail: (line: number, classes: string | null) => {
      if (classes === null) rails.delete(line);
      else rails.set(line, classes);
      emit('decorations');
    },
    resizeMargin: (left: number) => {
      decorationsLeft = left;
      emit('layout');
    },
    swapModel: () => {
      zones.clear();
      emit('model');
    },
  };
}

const frames: FrameRequestCallback[] = [];
const flushFrames = () => frames.splice(0).forEach(frame => frame(0));

beforeEach(() => {
  frames.length = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('rows under a line', () => {
  it('stacks every owner under one line in one zone: HUD, code, tests, card', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    // Published out of order; the stack order is fixed.
    layout.publish('card', { rows: [{ line: 4, height: 120 }] });
    layout.publish('tests', { rows: [{ line: 4, height: 24 }] });
    layout.publish('code', { rows: [{ line: 4, height: 30 }, { line: 7, height: 50 }] });
    layout.publish('hud', { rows: [{ line: 4, height: 46 }] });
    expect(fake.stack()).toEqual([[4, 220], [7, 50]]);
    expect((['hud', 'code', 'tests', 'card'] as const).map(owner => layout.offset(owner, 4))).toEqual([0, 46, 76, 100]);
    expect(layout.offset('tests', 7)).toBe(50);
    expect(layout.offset('code', 9)).toBe(0);
  });

  it('touches only the lines whose stack changed', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    const rows: AnswerRow[] = [{ line: 2, height: 30 }, { line: 5, height: 30 }];
    layout.publish('code', { rows });
    expect(fake.calls).toEqual({ added: 2, removed: 0, resized: 0 });
    // The same rows again, as every frame publishes them.
    layout.publish('code', { rows });
    layout.publish('code', { rows: rows.map(row => ({ ...row })) });
    expect(fake.calls).toEqual({ added: 2, removed: 0, resized: 0 });
    // Another owner joins line 5: its zone grows in place and line 2 is left alone.
    layout.publish('tests', { rows: [{ line: 5, height: 24 }] });
    expect(fake.calls).toEqual({ added: 2, removed: 0, resized: 1 });
    expect(fake.stack()).toEqual([[2, 30], [5, 54]]);
    layout.publish('code');
    expect(fake.calls).toEqual({ added: 2, removed: 1, resized: 2 });
    expect(fake.stack()).toEqual([[5, 24]]);
  });

  it('tells the other owners, and only on a change', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    const heard = { code: 0, tests: 0 };
    const stop = layout.onChange('code', () => (heard.code += 1));
    layout.onChange('tests', () => (heard.tests += 1));
    layout.publish('code', { rows: [{ line: 1, height: 30 }] });
    layout.publish('code', { rows: [{ line: 1, height: 30 }] });
    expect(heard).toEqual({ code: 0, tests: 1 });
    layout.publish('actions', { lineEnds: new Map([[1, 200]]) });
    expect(heard).toEqual({ code: 1, tests: 2 });
    stop();
    layout.publish('hud', { rows: [{ line: 1, height: 46 }] });
    expect(heard).toEqual({ code: 1, tests: 3 });
  });

  it('follows its rows and zones through edits', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    const code: AnswerRow = { line: 3, height: 30 };
    const tests: AnswerRow = { line: 6, height: 24 };
    layout.publish('code', { rows: [code] });
    layout.publish('tests', { rows: [tests] });
    // Enter at the end of line 1 moves both rows down with their lines.
    fake.edit({ range: { startLineNumber: 1, endLineNumber: 1 }, text: '\n' });
    expect([code.line, tests.line]).toEqual([4, 7]);
    expect(layout.rowHeight('code', 4)).toBe(30);
    // Lines 5 and 6 are deleted: the row under 7 lands under 5.
    fake.edit({ range: { startLineNumber: 5, endLineNumber: 7 }, text: '' });
    expect([code.line, tests.line]).toEqual([4, 5]);
    expect(fake.stack()).toEqual([[4, 30], [5, 24]]);
    // The owners publish the moved rows unchanged: no zone is touched.
    layout.publish('code', { rows: [code] });
    layout.publish('tests', { rows: [tests] });
    expect(fake.calls).toEqual({ added: 2, removed: 0, resized: 0 });
  });

  it('moves the space after a line with its text, and drops it with a deleted line', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    layout.publish('actions', { lineEnds: new Map([[3, 200]]) });
    layout.publish('code', { lineEnds: new Map([[5, WHOLE_LINE_END]]) });
    fake.edit({ range: { startLineNumber: 1, endLineNumber: 1 }, text: '\n' });
    expect([layout.lineEndReserve('code', 3), layout.lineEndReserve('code', 4)]).toEqual([0, 200]);
    expect([layout.lineTaken(5), layout.lineTaken(6)]).toEqual([false, true]);
    fake.edit({ range: { startLineNumber: 3, endLineNumber: 5 }, text: '' });
    expect(layout.lineEndReserve('code', 3)).toBe(0);
  });

  it('puts a run region card last in the stack under its line', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    layout.publish('region', { rows: [{ line: 4, height: 90 }] });
    layout.publish('code', { rows: [{ line: 4, height: 30 }] });
    expect(fake.stack()).toEqual([[4, 120]]);
    expect(layout.offset('region', 4)).toBe(30);
  });

  it('joins two zones an edit moves under one line', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    layout.publish('code', { rows: [{ line: 3, height: 30 }] });
    layout.publish('tests', { rows: [{ line: 4, height: 24 }] });
    fake.edit({ range: { startLineNumber: 3, endLineNumber: 4 }, text: '' });
    expect(fake.zones.size).toBe(2);
    flushFrames();
    expect(fake.stack()).toEqual([[3, 54]]);
    expect(layout.offset('tests', 3)).toBe(30);
  });

  it('reserves its rows again after a model swap drops every zone', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    layout.publish('tests', { rows: [{ line: 2, height: 24 }] });
    fake.swapModel();
    flushFrames();
    expect(fake.stack()).toEqual([[2, 24]]);
  });

  it('hears editor events only while something is reserved', () => {
    const fake = fakeEditor();
    const layout = answerLayout(fake.editor);
    layout.publish('code', { rows: [{ line: 1, height: 30 }] });
    expect(fake.listening()).toBe(4);
    layout.publish('code');
    expect(fake.listening()).toBe(0);
    // Space after a line's text follows edits too.
    layout.publish('actions', { lineEnds: new Map([[1, 200]]) });
    expect(fake.listening()).toBe(4);
    layout.publish('actions');
    expect(fake.listening()).toBe(0);
  });
});

describe('the rail in a reserved row', () => {
  it('continues the line above: lit where the run passed, dotted where it did not, never the mark', () => {
    const fake = fakeEditor();
    fake.setRail(2, 'lingua-rail lingua-rail--answered lingua-rail--trail lingua-rail--slot-3');
    answerLayout(fake.editor).publish('code', { rows: [{ line: 2, height: 30 }, { line: 5, height: 30 }] });
    const rail = fake.railOf(2);
    expect(rail.className).toBe('cldr lingua-rail lingua-rail--answered lingua-rail--trail lingua-rail--slot-3 lingua-rail--below');
    expect([rail.style.left, rail.style.width, rail.hidden]).toEqual(['34px', '26px', false]);
    // No rail on the line, nothing drawn under it.
    expect([fake.railOf(5).className, fake.railOf(5).hidden]).toEqual(['', true]);
    fake.setRail(5, 'lingua-rail lingua-rail--raised');
    flushFrames();
    // A dotted rule leads only into a line the rail goes on through.
    expect(fake.railOf(5).hidden).toBe(true);
    fake.setRail(6, 'lingua-rail lingua-rail--not-run');
    flushFrames();
    expect(fake.railOf(5).className).toBe('cldr lingua-rail lingua-rail--raised lingua-rail--below');
    fake.setRail(2, null);
    flushFrames();
    expect(fake.railOf(2).hidden).toBe(true);
    fake.resizeMargin(40);
    expect(fake.railOf(5).style.left).toBe('40px');
  });

  it('keeps the rail of its line when an edit moves the row', () => {
    const fake = fakeEditor();
    fake.setRail(3, 'lingua-rail lingua-rail--reached');
    answerLayout(fake.editor).publish('code', { rows: [{ line: 2, height: 30 }] });
    expect(fake.railOf(2).hidden).toBe(true);
    fake.edit({ range: { startLineNumber: 1, endLineNumber: 1 }, text: '\n' });
    flushFrames();
    expect(fake.railOf(3).className).toBe('cldr lingua-rail lingua-rail--reached lingua-rail--below');
  });
});

describe('the space after a line', () => {
  it('yields to the owners ahead: the actions, then code, then tests', () => {
    const layout = answerLayout(fakeEditor().editor);
    layout.publish('actions', { lineEnds: new Map([[1, 200]]) });
    layout.publish('code', { lineEnds: new Map([[2, WHOLE_LINE_END]]) });
    layout.publish('tests', { lineEnds: new Map([[3, WHOLE_LINE_END]]) });
    expect([1, 2, 3].map(line => layout.lineEndReserve('code', line))).toEqual([200, 0, 0]);
    expect([1, 2, 3].map(line => layout.lineEndReserve('tests', line))).toEqual([200, WHOLE_LINE_END, 0]);
    // A code answer spreading over more lines stops at a line a test answer takes.
    expect([1, 2, 3].map(line => layout.lineTaken(line, 'code'))).toEqual([false, false, true]);
    expect([1, 2, 3].map(line => layout.lineTaken(line))).toEqual([false, true, true]);
  });
});
