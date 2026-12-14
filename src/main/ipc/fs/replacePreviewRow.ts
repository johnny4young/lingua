import type { RegexWholeMatch } from './regexWorker';

const PREVIEW_BUDGET = 240;

// Multiline matches render on their first line, with newlines shown as ↵.
export function toReplacePreviewMatch(
  m: RegexWholeMatch,
  lines: readonly string[],
  content: string
): FsReplaceMatch {
  const rawLine = lines[m.lineIndex] ?? '';
  const previewStart = Math.max(0, m.index - 80);
  const isMultiline = m.text.includes('\n') || m.text.includes('\r');
  let sourceLine: string;
  let matchedDisplayLength: number;
  let replacedLine: string;
  if (isMultiline) {
    const endOffset = m.offset + m.text.length;
    const tailEnd = content.indexOf('\n', endOffset);
    const tail = content
      .slice(endOffset, tailEnd === -1 ? content.length : tailEnd)
      .replace(/\r$/, '');
    const normalizedMatch = m.text.replace(/\r?\n/g, '↵').replace(/\r/g, '↵');
    const normalizedReplacement = m.replacement
      .replace(/\r?\n/g, '↵')
      .replace(/\r/g, '↵');
    sourceLine = rawLine.slice(0, m.index) + normalizedMatch + tail;
    matchedDisplayLength = normalizedMatch.length;
    replacedLine = rawLine.slice(0, m.index) + normalizedReplacement + tail;
  } else {
    sourceLine = rawLine;
    matchedDisplayLength = m.text.length;
    replacedLine =
      rawLine.slice(0, m.index) +
      m.replacement.replace(/\r?\n/g, '↵').replace(/\r/g, '↵') +
      rawLine.slice(m.index + m.text.length);
  }
  const previewEnd = Math.min(
    sourceLine.length,
    previewStart + PREVIEW_BUDGET
  );
  const preview = sourceLine.slice(previewStart, previewEnd);
  const replacedPreviewEnd = Math.min(
    replacedLine.length,
    previewStart + PREVIEW_BUDGET
  );
  return {
    line: m.lineIndex + 1,
    column: m.index + 1,
    preview,
    matchStart: m.index - previewStart,
    matchEnd: Math.min(
      preview.length,
      m.index - previewStart + matchedDisplayLength
    ),
    replacedPreview: replacedLine.slice(previewStart, replacedPreviewEnd),
    replacement: m.replacement,
  };
}
