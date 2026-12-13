import type { DiffSegment } from '../../utils/diff';

/** One line of a unified text diff. `testIdPrefix` keeps each comparison surface's test ids apart. */
export function DiffLine({ segment, testIdPrefix }: { segment: DiffSegment; testIdPrefix: string }) {
  const isAdd = segment.kind === 'add';
  const isRemove = segment.kind === 'remove';
  const tone = isAdd ? 'bg-success/10 text-success' : isRemove ? 'bg-error/10 text-error' : 'text-muted';
  const sigil = isAdd ? '+' : isRemove ? '−' : ' ';
  return (
    <div
      className={`flex gap-2 whitespace-pre-wrap px-3 py-0.5 font-mono text-body-sm leading-5 ${tone}`}
      data-testid={`${testIdPrefix}-diff-line-${segment.kind}`}
    >
      <span aria-hidden="true" className="select-none opacity-60">
        {sigil}
      </span>
      <span>{segment.text === '' ? ' ' : segment.text}</span>
    </div>
  );
}
