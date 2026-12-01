import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { InlineAnswerLine } from '@/components/Editor/InlineAnswerLine';
import type { LineResult } from '@/stores/resultStore';

describe('InlineAnswerLine', () => {
  it('badges only watch results, not arrow magic results', () => {
    const { container } = render(
      <InlineAnswerLine
        items={[
          { line: 1, value: 'arrow value', type: 'magic' },
          { line: 1, value: 'pinned value', type: 'watch' },
        ]}
      />
    );
    expect(container.querySelectorAll('.lingua-inline-result-watch')).toHaveLength(1);
    const parts = [...container.querySelectorAll('.lingua-inline-result-part')];
    expect(parts.map(part => part.getAttribute('data-result-kind'))).toEqual(['magic', 'watch']);
  });

  it('draws a single answer with its picture and reads its source for a threshold', () => {
    render(<InlineAnswerLine items={[{ line: 1, value: '-31.4', type: 'autoLog' }]} language="python" source="budget = 120 - p95" />);
    expect(screen.getByTestId('answer-picture-gauge')).toBeTruthy();
  });

  it('shares the row as values only when a line has several answers', () => {
    render(
      <InlineAnswerLine
        items={[
          { line: 2, value: '[1, 2, 3]', type: 'log', name: 'a' },
          { line: 2, value: '[4, 5, 6]', type: 'log', name: 'b' },
        ]}
      />
    );
    expect(screen.queryByTestId('answer-picture-bars')).toBeNull();
    expect(screen.getAllByTestId('answer-object-value').map(value => value.textContent)).toEqual(['1 – 3', '4 – 6']);
  });

  it('shows the latest of a line answered on every pass, with the count', () => {
    const items = Array.from({ length: 12 }, (_, index) => ({ line: 3, value: `tick ${index}`, type: 'log' as const }));
    const { container } = render(<InlineAnswerLine items={items} />);
    expect(screen.getAllByTestId('answer-object-value').map(value => value.textContent)).toEqual(['tick 11']);
    expect(screen.getByTestId('lingua-inline-result-repeat').textContent).toBe('last of 12');
    expect(container.querySelector('[data-testid="lingua-inline-result-overflow"]')).toBeNull();
  });

  it('reads the true pass total from an entry the per-run cap coalesced', () => {
    const capped: LineResult[] = Array.from({ length: 2000 }, (_, index) => ({ line: 1, value: String(index * 2), type: 'magic' }));
    capped[1999] = { line: 1, value: '9998', type: 'magic', passes: 5000 };
    const { unmount } = render(<InlineAnswerLine items={capped} />);
    expect(screen.getByTestId('lingua-inline-result-repeat').textContent).toBe('last of 5000');
    unmount();

    // A line first reached past the cap has one entry, still with its total.
    render(<InlineAnswerLine items={[{ line: 4, value: '7', type: 'magic', pass: 3, passes: 4 }]} />);
    expect(screen.getByTestId('lingua-inline-result-repeat').textContent).toBe('last of 4');
  });

  it('keeps two calls of one pass apart and counts passes, not answers', () => {
    const calls = [
      { line: 2, value: '1', type: 'log' as const, pass: 0 },
      { line: 2, value: '2', type: 'log' as const, pass: 0 },
    ];
    const { unmount } = render(<InlineAnswerLine items={calls} />);
    expect(screen.getAllByTestId('answer-object-value').map(value => value.textContent)).toEqual(['1', '2']);
    expect(screen.queryByTestId('lingua-inline-result-repeat')).toBeNull();
    // One STDOUT tag for the line, not one per call.
    expect(screen.getAllByText('stdout', { exact: false, ignore: 'script' }).length).toBe(1);
    unmount();

    const passes = [3, 30, 4, 40, 5, 50].map((value, index) => ({ line: 5, value: String(value), type: 'log' as const, pass: 7 + Math.floor(index / 2) }));
    render(<InlineAnswerLine items={passes} />);
    expect(screen.getAllByTestId('answer-object-value').map(value => value.textContent)).toEqual(['5', '50']);
    expect(screen.getByTestId('lingua-inline-result-repeat').textContent).toBe('last of 3');
  });

  it('names the variable of a paused value and shows control characters as spaces', () => {
    const { container } = render(<InlineAnswerLine items={[{ line: 2, name: 'a‮b', value: '1', type: 'log' }]} />);
    expect(container.querySelector('.lingua-inline-result-name')?.textContent).toBe('a b:');
    expect(container.querySelector('[data-testid="answer-object-value"]')?.textContent).toBe('1');
    // The variable name labels a paused value, so its type tag steps aside.
    expect(screen.queryByText('number')).toBeNull();
  });

  it('prints console output as stdout and errors with their kind', () => {
    const { container } = render(
      <InlineAnswerLine
        items={[
          { line: 4, value: 'Error: invalid device id', type: 'error' },
          { line: 4, value: 'hello', type: 'log' },
        ]}
      />
    );
    expect(container.querySelector('[data-result-kind="error"] [data-kind="error"]')).not.toBeNull();
    expect(container.querySelector('[data-result-kind="log"] [data-kind="stdout"]')).not.toBeNull();
  });

  it('counts mixed answers past the third', () => {
    const items = [1, 2, 3, 4, 5].map(n => ({ line: 1, value: String(n), type: n % 2 ? ('log' as const) : ('autoLog' as const) }));
    render(<InlineAnswerLine items={items} />);
    expect(screen.getByTestId('lingua-inline-result-overflow').textContent).toContain('+2');
  });

  it('renders the timing chip after the answers and marks the slowest', () => {
    render(<InlineAnswerLine items={[{ line: 1, value: '42', type: 'autoLog' }]} timing={{ durationMs: 320.4, slowest: false }} />);
    expect(screen.getByTestId('lingua-inline-timing').textContent).toContain('▸ 320 ms');
    expect(screen.getByTestId('lingua-inline-timing').hasAttribute('data-slowest')).toBe(false);
  });

  it('draws a leader only for a line that has answers', () => {
    const { container, rerender } = render(<InlineAnswerLine items={[{ line: 1, value: '1', type: 'autoLog' }]} />);
    expect(container.querySelectorAll('.lingua-inline-result-leader')).toHaveLength(1);
    rerender(<InlineAnswerLine items={[]} timing={{ durationMs: 3, slowest: false }} />);
    expect(container.querySelectorAll('.lingua-inline-result-leader')).toHaveLength(0);
  });

  it('renders a timing-only line with sub-100 ms precision', () => {
    const { container } = render(<InlineAnswerLine items={[]} timing={{ durationMs: 1.26, slowest: true }} />);
    expect(screen.getByTestId('lingua-inline-timing').textContent).toContain('▸ 1.3 ms');
    expect(screen.getByTestId('lingua-inline-timing').getAttribute('data-slowest')).toBe('true');
    expect(container.querySelectorAll('.lingua-inline-result-part')).toHaveLength(0);
  });

  it('adds the change since the previous run after the answer', () => {
    render(
      <InlineAnswerLine
        items={[{ line: 1, value: '-31.4', type: 'autoLog' }]}
        change={{ delta: { change: { kind: 'number', before: '-10.6', up: false, by: '20.8' }, edited: true }, since: 6 }}
      />
    );
    const chip = screen.getByTestId('answer-delta');
    expect(chip.querySelector('s')?.textContent).toContain('-10.6');
    expect(chip.textContent).toContain('▼');
    expect(chip.textContent).toContain('20.8');
    expect(chip.textContent).toContain('· edited');
  });

  it('holds paused values with the value each replaced, and dims values read at another depth', () => {
    const { container, rerender } = render(
      <InlineAnswerLine
        items={[
          { line: 4, value: '1', type: 'log', name: 'pivot', held: true, previous: '10' },
          { line: 4, value: '6', type: 'log', name: 'size', held: true },
        ]}
      />
    );
    expect(screen.getAllByTestId('lingua-inline-result-held')).toHaveLength(1);
    expect(screen.getByTestId('answer-was').textContent).toBe('was 10');
    rerender(
      <InlineAnswerLine
        items={[
          { line: 6, value: '10', type: 'log', name: 'pivot', depth: 1 },
          { line: 6, value: '[]', type: 'log', name: 'right', depth: 1 },
        ]}
      />
    );
    expect(screen.queryByTestId('lingua-inline-result-held')).toBeNull();
    expect(screen.getAllByTestId('lingua-inline-result-depth').map(chip => chip.textContent)).toEqual(['depth 1']);
    expect(container.querySelectorAll('[data-depth="1"]')).toHaveLength(2);
  });

  it('reads a calling frame as another frame: what it waits on, and the calls the top level has not returned', () => {
    const { rerender } = render(
      <InlineAnswerLine items={[{ line: 7, value: 'quickSort(left)', type: 'log', depth: 1, frameCall: { kind: 'waiting', thisCall: true } }]} />
    );
    const waiting = screen.getByTestId('lingua-inline-result-frame');
    expect(waiting.dataset.frameCall).toBe('waiting');
    expect(waiting.textContent).toBe('depth 1waiting on quickSort(left)↰ this call');
    expect(screen.queryByTestId('lingua-inline-result-depth')).toBeNull();
    rerender(
      <InlineAnswerLine
        items={[{ line: 11, value: 'quickSort → quickSort', type: 'log', frameCall: { kind: 'calling', depth: 2 } }]}
      />
    );
    expect(screen.getByTestId('lingua-inline-result-frame').textContent).toBe('callingquickSort → quickSortdepth 2 · not returned');
    expect(screen.getByTestId('lingua-inline-result-depth').textContent).toBe('depth 2 · not returned');
  });

  it('counts passes against the open loop while the run is live', () => {
    const values = [1, 2].map(pass => ({ line: 3, value: String(pass * 10), type: 'result' as const, pass }));
    const { rerender } = render(<InlineAnswerLine items={values} loop={{ total: 3, pass: 2 }} />);
    expect(screen.getByTestId('lingua-inline-result-repeat').textContent).toBe('2 of 3');
    // More passes than one loop makes means an outer loop runs it again: the plain count is honest.
    rerender(<InlineAnswerLine items={values} loop={{ total: 1, pass: 1 }} />);
    expect(screen.getByTestId('lingua-inline-result-repeat').textContent).toBe('last of 2');
    // A second run of an inner loop, on its first pass, has answers from the earlier run: they are not this run's passes.
    rerender(<InlineAnswerLine items={[1, 2, 3].map(pass => ({ ...values[0]!, pass }))} loop={{ total: 5, pass: 1 }} />);
    expect(screen.getByTestId('lingua-inline-result-repeat').textContent).toBe('last of 3');
    // The first pass of a live loop counts as one; a line with no pass tag says nothing.
    rerender(<InlineAnswerLine items={[{ line: 4, value: 'api', type: 'log', pass: 1 }]} loop={{ total: 3, pass: 2 }} />);
    expect(screen.getByTestId('lingua-inline-result-repeat').textContent).toBe('1 of 3 printed');
    rerender(<InlineAnswerLine items={[{ line: 4, value: 'api', type: 'log' }]} loop={{ total: 3, pass: 2 }} />);
    expect(screen.queryByTestId('lingua-inline-result-repeat')).toBeNull();
  });
});

